import { ItemView, Notice, MarkdownRenderer, Component, setIcon, TFile } from 'obsidian';
import type { WorkspaceLeaf } from 'obsidian';
import { spawn } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { ConversationManager } from '../chat/manager';
import { BuddyBridgeAPI, isStartupBanner, usagePercent, usageLevel, classifyCliPath, getConfigDirEnvWarning, findNodeExecutable, type UsageInfo } from '../api';
import { getErrorMessage, DEFAULT_SETTINGS, type Conversation, ChatMessage, MessagePart, BuddyBridgeSettings } from '../types';
import { buildPromptContext, buildDedupedPrompt, encodeLineSeparators, type PromptContextState, type AttachedFile } from '../context';
import { buildSkillInjection } from '../skills';
import { buildLlmWikiInjection } from '../llm-wiki';
import { t, tF } from '../i18n';
import { getModelCatalog, normalizeModelCatalog, modelDisplayName, type ModelInfo } from '../models';
import { SendQueue, type QueueItem } from '../chat/queue';
import { isGatewayEmptyStream, isTimeoutFailureMessage } from '../chat/failure';
import { isAuthFailureMessage, isAuthFailureText } from '../chat/auth';
import { isDiscontinuedTransport } from '../lifecycle';
import { isSubscriptionFailureMessage, safeSubscriptionUrl } from '../chat/service-errors';
import { isModelSwitchRecommendedMessage, isThirdPartyModelConfigMessage, isModelBusyMessage } from '../chat/model-errors';
import { getBuiltinInitPrompt, shouldShowInitBanner } from '../init-prompt';
import { hasCliLoginTraces, readCliSettings, isVaultAuthorized, applyVaultAuth, findLatestLoginEventSince } from '../auth-assist';
import { LoginGuideModal } from './login-guide';
import {
    buildCliLaunchCommand,
    buildWindowsInvocation,
    buildWindowsLoginLauncherFile,
    detectWindowsTerminal,
    buildCommandFileContent,
    buildAppleScript,
    buildPosixCommand,
    stripLoginEnv,
    findLoginEnvOverrides,
    isBundledCli,
    fallbackLaunchDisplay,
    type CliLaunchCommand,
} from '../login-assist';

export const VIEW_TYPE_CHAT = "buddybridge-panel";

const COMMANDS: Record<string, string> = {
    '/init': t('cmd.init'),
    '/summarize': t('cmd.summarize'),
    '/rules': t('cmd.rules'),
    '/explain': t('cmd.explain'),
    '/fix': t('cmd.fix'),
    '/tests': t('cmd.tests'),
    '/cr': t('cmd.cr'),
    '/wiki-init': t('cmd.wikiInit'),
    '/wiki-ingest': t('cmd.wikiIngest'),
    '/wiki-query': t('cmd.wikiQuery'),
    '/wiki-lint': t('cmd.wikiLint'),
};

/** P2.4 附加 md 读全文的体积上限（超出只注入路径，避免撑爆上下文）。 */
const ATTACH_MAX_READ_BYTES = 512 * 1024;
/** P2.4 单文件注入内容字符上限：cmd.exe 命令行 8191 字符硬限制（实测），防长文撑爆传输。 */
const ATTACH_MAX_FILE_CHARS = 4000;
/** 整条 prompt（含附加内容与用户原文）最终兜底上限：低于 cmd.exe 8191 硬限，留转义余量。 */
const MAX_CMD_PROMPT_CHARS = 7500;

export class BuddyBridgeChatView extends ItemView {
    private manager: ConversationManager;
    private api: BuddyBridgeAPI;
    private messageContainer!: HTMLElement;
    private inputEl!: HTMLTextAreaElement;
    private sendBtn!: HTMLButtonElement;
    /** 最近一轮的 token 用量（P2.5 上下文用量显示）；由流式 assistant 信封的 message.usage 实时更新。 */
    private currentUsage: UsageInfo | null = null;
    private usageBar!: HTMLElement;
    private usageLabel!: HTMLElement;
    private tabBar!: HTMLElement;
    private currentFileBar!: HTMLElement;
    /** 顶部「当前模型」指示器（v2.6.0）：从设置 defaultModel 读，不靠模型自报。 */
    private modelBar!: HTMLElement;
    /** 模型目录缓存（懒加载一次；面板重开时重置刷新）。 */
    private modelCatalog: ModelInfo[] | null = null;
    /** P2.4 当前会话附加文件 chip 条 */
    private attachBar!: HTMLElement;
    /** 2.9.3 终止维护：一次性提示（点「知道了」后写入 settings，vault 内不再显示） */
    private deprecationBanner!: HTMLElement;
    /** 档 1 无感初始化：未就绪引导条（被动触发，见 showInitBanner）。 */
    private initBanner!: HTMLElement;
    /** 引导条模式：setup=未配置（安装/登录引导）；relogin=登录过期（只引导重新登录）。 */
    private initBannerMode: 'setup' | 'relogin' = 'setup';
    private initBannerTitle!: HTMLElement;
    private initBannerDesc!: HTMLElement;
    /** relogin 模式下内联展示的「启动 CLI」命令（复制按钮的等价文本，方便直接看到）。 */
    private initBannerCommand!: HTMLElement;
    /** relogin 横幅首次显示的本地时间：只找这之后写入的 `userId changed` 登录日志。 */
    private loginBannerShownAt: number | null = null;
    private initSetupBtn!: HTMLButtonElement;
    private initReloginBtn!: HTMLButtonElement;
    /** 登录向导入口（relogin 模式主按钮）。 */
    private initLoginGuideBtn!: HTMLButtonElement;
    private initRetestBtn!: HTMLButtonElement;
    /** 登录向导首次打开的本地时间：用于日志检测起点（不早于横幅时间）。 */
    private loginGuideShownAt: number | null = null;
    /** 当前打开的登录向导（聊天成功/检测成功时一并关闭，避免“窗口还在”）。 */
    private loginGuideModal: LoginGuideModal | null = null;
    /** 登录真实探测缓存：按“最新登录标记时间戳”去重，避免轮询重复发免费模型请求。 */
    private loginProbeCache: { marker: number; result: 'ok' | 'auth' | 'unknown' } | null = null;
    /** 引导条可见期间的自动就绪轮询定时器（id）；环境就绪即收起引导条，避免用户手动「重新检测」。 */
    private initPollTimer: number | null = null;
    private commandDropdown!: HTMLElement | null;
    /** 各会话当前流式中的 assistant 消息 id（convId → msgId）；多会话各自一条流，互不串窗。 */
    private streamingMsgIds = new Map<string, string>();
    /** 各会话的停止请求（convId）：只影响该会话当前这条流，队列保留继续。 */
    private stopRequests = new Set<string>();
    /** 发送队列：流式期间可继续输入，FIFO 串行发送（纯视图层，不持久化）。 */
    private sendQueue: SendQueue = new SendQueue();
    /** 正在被队列泵 drain 的会话集合（convId）；各会话可并发 drain（独立进程流）。 */
    private draining = new Set<string>();
    private queueBar!: HTMLElement;
    /** 分支注入转写：fork 会话 id → 截至分叉点的对话转写，首条发送时一次性注入新 session（内存态）。 */
    private forkTranscripts = new Map<string, string>();
    private markdownComponent: Component;
    private fileIndex: { paths: Map<string, string>; basenames: Map<string, string[]> } | null = null;
    private fileIndexBuiltAt = 0;
    private loadDataCallback: () => Promise<Conversation[]>;
    /** 2.9.3：由 main.ts 注入的「已知晓弃用提示」回调（设置标记 + saveSettings），避免视图直接改插件内部状态 */
    private dismissDeprecationNotice?: () => Promise<void>;
    /** 会话内已注入的上下文签名（去重用，内存态；面板重开时重置为重新注入一次） */
    private contextStates = new Map<string, PromptContextState>();
    /**
     * 当前活动笔记路径（last active file）。由 active-leaf-change 事件维护；
     * 不直接调 getActiveFile()——焦点在聊天面板（ItemView 无文件）时它返回不可靠。
     */
    private currentFilePath: string | null = null;

    /**
     * 解析「当前文章」路径，三级兜底：
     * 1. 实时活跃文件（getActiveFile）；
     * 2. 粘性值 currentFilePath（焦点在聊天面板时保留最后查看的笔记）；
     * 3. 最近打开的文件（getLastOpenFiles 首项）——面板刚打开、用户尚未点击任何文件时，
     *    也能拿到打开面板前在看的那篇笔记（否则分支/新增会话首条消息丢失「当前文章」）。
     */
    private getCurrentFilePath(): string | null {
        const active = this.app.workspace.getActiveFile();
        if (active) return active.path;
        if (this.currentFilePath) return this.currentFilePath;
        const last = this.app.workspace.getLastOpenFiles();
        return last.length > 0 ? last[0] : null;
    }

    private get vaultPath(): string | undefined {
        const adapter = this.app.vault.adapter as { basePath?: string };
        return adapter.basePath;
    }

    /** 读取插件设置（用于上下文注入开关等）；加载失败时返回 undefined。 */
    private get pluginSettings(): Partial<BuddyBridgeSettings> | undefined {
        try {
            return (this.app as any).plugins?.plugins?.['buddybridge']?.settings as Partial<BuddyBridgeSettings> | undefined;
        } catch {
            return undefined;
        }
    }

    /**
     * 构建发送给 CLI 的上下文文本：会话内去重 + P2.4 附加文件（每轮注入）。
     * 笔记 / Vault 上下文「没变化」就不再重复注入，只在变化时注入，
     * 避免 CLI 历史里堆叠 N 行 `[系统注入·当前笔记: ...]` 导致 agent 误判。
     * 附加文件是用户显式附加的会话级上下文，不受去重影响、每轮都注入。
     * @param notePath 入队时的笔记快照（可选）；未提供时回退当前文件。
     */
    private async buildContextText(convId: string, text: string, notePath?: string | null): Promise<string> {
        const settings = this.pluginSettings;
        const noteLink = settings?.noteLinkInjection !== false;
        const vaultCtx = !!settings?.vaultContextInjection;
        const current: PromptContextState = {
            // 快照优先：非空快照在排队期间切笔记 / 焦点变化时保持不变；
            // 空快照（入队时无当前文章）回退到解析时的实时当前文章，尽力注入而非直接丢弃
            notePath: noteLink ? (notePath ?? this.getCurrentFilePath()) : null,
            vaultPath: vaultCtx ? (this.vaultPath ?? null) : null,
        };
        const prev = this.contextStates.get(convId) ?? null;
        const conv = this.manager.getConversation(convId);
        // P2.4 附加文件：读取该会话已附加文件的注入内容（md 读全文、非 md 只给路径）
        const attached = conv ? await this.resolveAttachedFiles(conv.attachedFiles) : [];
        // P2.8 已启用技能：全局设置，每轮注入引导模型优先使用（CLI 原生可调 Skill 工具）
        const skillHint = buildSkillInjection(settings?.enabledSkills ?? []);
        // P3 LLM Wiki：开启后每轮注入规则全文（内置技能，非官方市场技能，全文由插件持有）
        const llmWikiHint = buildLlmWikiInjection(settings?.llmWikiEnabled === true, this.vaultPath);
        const combinedHint = [skillHint, llmWikiHint].filter(Boolean).join('\n\n');
        const { text: out, state } = buildDedupedPrompt(prev, current, text, {
            noteLinkInjection: noteLink,
            vaultContextInjection: vaultCtx,
        }, attached, combinedHint);
        this.contextStates.set(convId, state);
        // cmd.exe 命令行 8191 字符硬限制：整条 prompt 超限时裁掉注入内容（前缀），保住用户原文
        let final = out;
        if (final.length > MAX_CMD_PROMPT_CHARS) {
            final = `${tF('attach.truncated')}\n${final.slice(final.length - MAX_CMD_PROMPT_CHARS)}`;
            new Notice(t('attach.truncatedNotice'));
        }
        return final;
    }

    constructor(
        leaf: WorkspaceLeaf,
        api: BuddyBridgeAPI,
        loadDataCallback: () => Promise<Conversation[]>,
        dismissDeprecationNotice?: () => Promise<void>,
    ) {
        super(leaf);
        this.api = api;
        this.loadDataCallback = loadDataCallback;
        this.dismissDeprecationNotice = dismissDeprecationNotice;
        this.manager = new ConversationManager();
        this.markdownComponent = new Component();
        this.markdownComponent.load();
    }

    getViewType(): string { return VIEW_TYPE_CHAT; }
    getDisplayText(): string { return t('view.title'); }
    getIcon(): string { return "bot"; }

    getManager(): ConversationManager { return this.manager; }

    async onOpen() {
        // 单实例守卫：BuddyBridge 传输层是单流（所有视图共享同一个 api 单例），
        // 同时打开多个聊天窗口会互相踩掉流式状态（pendingResolve / currentProc / chunkQueue）
        // 导致输出串窗、队列永久卡死（"消息出现在所有窗口 / AI 无法响应"）。
        // 新窗口打开时：取消在途流 + 关闭其他聊天 leaf，只保留当前这一个。
        this.api.cancel();
        // P1.4：ACP 权限请求（session/request_permission）由传输层自动回 cancelled 防卡死，
        // 这里提示用户该操作被拒绝；交互式审批卡留到 P3。
        this.api.onPermissionCancelled = (toolName: string) => {
            new Notice(tF('notice.permissionDenied', { name: toolName }));
        };
        const leaves = this.app.workspace.getLeavesOfType(VIEW_TYPE_CHAT);
        for (const leaf of leaves) {
            if (leaf !== this.leaf) {
                await leaf.detach();
            }
        }

        const container = this.contentEl;
        container.empty();
        container.addClass('buddybridge-chat-container');

        // 应用自定义主色调 / 字体大小（安全访问，失败不影响面板）
        try {
            const plugin = (this.app as any).plugins?.plugins?.['buddybridge'];
            if (plugin?.applyPrimaryColor) {
                plugin.applyPrimaryColor();
            }
            if (plugin?.applyFontSize) {
                plugin.applyFontSize();
            }
        } catch (e) {
            console.error('[BB] 应用外观设置失败:', e);
        }

        // 顶部标签栏
        this.tabBar = container.createDiv({ cls: 'buddybridge-tab-bar' });
        const newBtn = this.tabBar.createEl('button', {
            text: '',
            cls: 'buddybridge-new-chat-btn',
            attr: { title: t('conv.new'), 'aria-label': t('conv.new') }
        });
        setIcon(newBtn, 'plus');
        newBtn.onclick = () => this.createNewChat();

        // 2.9.3：终止维护一次性提示（已点过「知道了」则不再创建）
        if (!this.pluginSettings?.deprecationNoticeDismissed) {
            this.renderDeprecationBanner(container);
        }

        // P2.4 附加文件 chip 条（当前会话；renderAttachBar 按需显示/隐藏）
        this.attachBar = container.createDiv({ cls: 'buddybridge-attach-bar buddybridge-hidden' });

        // 当前模型指示器（v2.6.0）：从 --model 参数读，不靠模型自报。
        // 点击 = 打开插件设置里的「默认模型」（前端不做切换，只提供入口）。
        this.modelCatalog = null;
        this.modelBar = container.createDiv({
            cls: 'buddybridge-model-bar buddybridge-model-bar-clickable',
            attr: {
                title: t('settings.modelOpen'),
                'aria-label': t('settings.modelOpen'),
                role: 'button',
                tabindex: '0',
            },
        });
        this.modelBar.onclick = () => this.openPluginSettings();
        this.modelBar.onkeydown = (e: KeyboardEvent) => {
            if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                this.openPluginSettings();
            }
        };
        this.updateModelBar();

        // 当前文件指示器
        this.currentFileBar = container.createDiv({ cls: 'buddybridge-current-file' });
        // 用三级兜底解析：面板打开时活跃视图已是聊天 leaf（getActiveFile() 为 null），
        // 直接赋值会把它清空导致「当前文章」丢失——改用 getCurrentFilePath() 保留最近笔记
        this.currentFilePath = this.getCurrentFilePath();
        this.updateCurrentFileBar();
        this.registerEvent(
            this.app.workspace.on('active-leaf-change', () => {
                const file = this.app.workspace.getActiveFile();
                // 焦点移到非文件视图（聊天面板等）时保留最后查看的笔记，不置空——
                // 否则点一下聊天面板，当前文章感知就丢了（buildContextText 也读这里）
                if (file) {
                    this.currentFilePath = file.path;
                }
                this.updateCurrentFileBar();
            })
        );

        // 档 1 无感初始化：未就绪引导条（默认隐藏，被动触发显示）
        // 同一元素承载两种模式：setup（未配置）与 relogin（登录过期），文案/主按钮随模式切换。
        this.initBanner = container.createDiv({ cls: 'buddybridge-init-banner buddybridge-hidden' });
        this.initBannerTitle = this.initBanner.createDiv({ cls: 'buddybridge-init-banner-title', text: t('init.bannerTitle') });
        this.initBannerDesc = this.initBanner.createDiv({ cls: 'buddybridge-init-banner-desc', text: t('init.bannerDesc') });
        this.initBannerCommand = this.initBanner.createEl('code', {
            cls: 'buddybridge-init-banner-command buddybridge-hidden',
        });
        const initActions = this.initBanner.createDiv({ cls: 'buddybridge-init-banner-actions' });

        // relogin 模式主按钮：登录向导（普通用户不需要懂终端/斜杠命令）
        this.initLoginGuideBtn = initActions.createEl('button', {
            text: t('init.reloginGuideBtn'),
            cls: 'mod-cta buddybridge-init-login-guide-btn buddybridge-hidden',
        });
        this.initLoginGuideBtn.onclick = (e: MouseEvent) => {
            e.preventDefault();
            e.stopPropagation();
            void this.openLoginGuide();
        };

        this.initSetupBtn = initActions.createEl('button', {
            text: t('init.copyBtn'),
            cls: 'mod-cta buddybridge-init-copy-btn',
        });
        this.initSetupBtn.onclick = async (e: MouseEvent) => {
            e.preventDefault();
            e.stopPropagation();
            await this.copyInitPrompt();
        };

        // 登录过期模式的专用按钮（「复制重新登录命令」）：setup 模式下隐藏，避免与初始化提示词混淆
        this.initReloginBtn = initActions.createEl('button', {
            text: t('init.reloginCopyBtn'),
            cls: 'mod-cta buddybridge-init-relogin-btn buddybridge-hidden',
        });
        this.initReloginBtn.onclick = async (e: MouseEvent) => {
            e.preventDefault();
            e.stopPropagation();
            await this.copyLoginCommand();
        };

        const openBtn = initActions.createEl('button', {
            text: t('init.openWorkbuddy'),
            cls: 'buddybridge-init-open-btn',
        });
        openBtn.onclick = (e: MouseEvent) => {
            e.preventDefault();
            e.stopPropagation();
            void this.openWorkbuddy();
        };

        this.initRetestBtn = initActions.createEl('button', {
            text: t('init.retestBtn'),
            cls: 'buddybridge-init-retest-btn',
        });
        this.initRetestBtn.onclick = async (e: MouseEvent) => {
            e.preventDefault();
            e.stopPropagation();
            await this.retestInit();
        };

        // P3 授权按钮：把 Vault 写入 ~/.codebuddy/settings.json（trustedDirectories + Bash 权限），
        // 解决「登录检测通过但一输内容就报错：Vault 未授权」的常见卡点。授权后自动再检测收起引导条。
        const authBtn = initActions.createEl('button', {
            text: t('init.authBtn'),
            cls: 'buddybridge-init-auth-btn',
        });
        authBtn.onclick = async (e: MouseEvent) => {
            e.preventDefault();
            e.stopPropagation();
            await this.authorizeVault();
        };

        // 消息区域
        this.messageContainer = container.createDiv({ cls: 'buddybridge-messages' });

        // P2.4 拖拽附加：把文件拖到消息区 → 附加到当前会话（输入区保留原生拖放行为）
        this.registerDomEvent(this.messageContainer, 'dragover', (e: DragEvent) => {
            e.preventDefault();
            this.messageContainer.addClass('buddybridge-dragover');
        });
        this.registerDomEvent(this.messageContainer, 'dragleave', () => {
            this.messageContainer.removeClass('buddybridge-dragover');
        });
        this.registerDomEvent(this.messageContainer, 'drop', (e: DragEvent) => {
            e.preventDefault();
            this.messageContainer.removeClass('buddybridge-dragover');
            const paths = this.extractDropPaths(e.dataTransfer);
            if (paths.length > 0) {
                this.attachFiles(paths);
            }
        });

        // 发送队列条（排队中消息，可删除/内联编辑）
        this.queueBar = container.createDiv({ cls: 'buddybridge-queue-bar buddybridge-hidden' });

        // 底部输入区
        const inputArea = container.createDiv({ cls: 'buddybridge-input-area' });
        this.inputEl = inputArea.createEl('textarea', {
            cls: 'buddybridge-input',
            attr: { placeholder: t('input.placeholder'), rows: '2' }
        });
        this.inputEl.onkeydown = (e) => this.handleKeydown(e);
        this.inputEl.oninput = () => {
            this.adjustTextareaHeight();
            this.updateCommandDropdown();
        };

        this.sendBtn = inputArea.createEl('button', {
            text: t('input.send'),
            cls: 'buddybridge-send-btn',
            attr: { 'aria-label': t('input.send') }
        });
        // 2.9.3：终止维护硬断开——输入/发送直接禁用，避免用户忽略说明继续连接
        if (isDiscontinuedTransport()) {
            this.inputEl.disabled = true;
            this.inputEl.placeholder = t('deprecation.inputDisabled');
            this.sendBtn.disabled = true;
            this.sendBtn.setAttr('aria-label', t('deprecation.inputDisabled'));
        }
        this.sendBtn.onclick = () => {
            // 当前活动会话正在流式 → 停止该会话的流（队列保留继续）；否则发送
            const activeId = this.manager.getActive()?.id ?? null;
            if (activeId !== null && this.draining.has(activeId)) {
                this.stopStreaming();
            } else {
                void this.sendMessage();
            }
        };

        // 上下文用量条（P2.5）：显示最近一轮占上下文窗口的比例，≥80% 预警。
        // 静态样式走 CSS 类（Obsidian 规则禁 el.style 直赋）；填充宽度由 CSS 变量
        // --bb-usage-pct 驱动，经 setCssProps 更新。常驻显示（未收到用量数据时按 0%），
        // 打开面板即可看到指示器；收到带 usage 的 chunk 后实时刷新。
        this.usageBar = inputArea.createDiv({ cls: 'buddybridge-usage-bar' });
        this.usageBar.createDiv({ cls: 'buddybridge-usage-fill' });
        this.usageLabel = this.usageBar.createEl('span', { cls: 'buddybridge-usage-label' });
        this.renderUsageBar();

        // 从插件设置同步最大对话数（P0.4 会话裁剪）
        try {
            const plugin = (this.app as any).plugins?.plugins?.['buddybridge'];
            if (plugin?.settings?.maxConversations) {
                this.manager.setMaxConversations(plugin.settings.maxConversations);
            }
        } catch (e) {
            console.error('[BB] 同步最大对话数失败:', e);
        }

        // DOM 构建完成后加载历史对话
        try {
            const conversations = await this.loadDataCallback();
            await this.loadConversations(conversations);
        } catch (e) {
            console.error('[BB] 加载历史对话失败:', e);
        }

        // P4：实时模型目录为空或过期（>24h）时后台拉一次（只握手 + session/new，不耗模型额度）。
        // 失败静默记录日志，不打扰用户；成功会经 main.applyModelCatalog 持久化并刷新模型条。
        const settings = this.pluginSettings;
        const catalogAge = Date.now() - (settings?.modelCatalogUpdatedAt ?? 0);
        if ((settings?.modelCatalog?.length ?? 0) === 0 || catalogAge > 24 * 60 * 60 * 1000) {
            void this.api.refreshModelCatalog(this.vaultPath)
                .then((models) => {
                    if (models && models.length > 0) this.updateModelBar();
                })
                .catch((e) => console.log('[BB] 刷新模型目录失败:', getErrorMessage(e)));
        }
    }

    /** 2.9.3：终止维护横幅（聊天面板顶部，点「知道了」后写入 settings）。 */
    private renderDeprecationBanner(container: HTMLElement): void {
        this.deprecationBanner = container.createDiv({ cls: 'buddybridge-deprecation-banner' });
        const head = this.deprecationBanner.createDiv({ cls: 'buddybridge-deprecation-banner-head' });
        head.createDiv({ cls: 'buddybridge-deprecation-banner-title', text: t('deprecation.bannerTitle') });
        const dismiss = head.createEl('button', {
            cls: 'buddybridge-deprecation-banner-dismiss',
            text: t('deprecation.dismiss'),
        });
        dismiss.onclick = (e: MouseEvent) => {
            e.preventDefault();
            e.stopPropagation();
            void this.dismissDeprecationBanner();
        };
        this.deprecationBanner.createDiv({
            cls: 'buddybridge-deprecation-banner-body',
            text: t('deprecation.bannerBody'),
        });
    }

    private async dismissDeprecationBanner(): Promise<void> {
        this.deprecationBanner?.addClass('buddybridge-hidden');
        try {
            await this.dismissDeprecationNotice?.();
        } catch (e) {
            console.error('[BB] 保存弃用提示状态失败:', e);
        }
    }

    async onClose() {
        if (this.loginGuideModal) {
            this.loginGuideModal.close();
            this.loginGuideModal = null;
        }
        this.api.onPermissionCancelled = null;
        // P3a：审批通道由 UI 持有；关闭面板时一并注销（P3b 会在这里清理卡片状态）
        this.api.onPermissionRequest = null;
        this.stopInitPolling();
        this.markdownComponent.unload();
    }

    async loadConversations(conversations: Conversation[]) {
        this.manager.load(conversations);
        this.renderTabs();
        await this.renderMessages();
    }

    /** 会话上限守卫：达到上限时提示并返回 true（调用方应中止新建）。 */
    private atConversationLimit(): boolean {
        const max = this.manager.getMaxConversations();
        if (this.manager.atMaxConversations()) {
            new Notice(tF('notice.convFull', { max }));
            return true;
        }
        return false;
    }

    private async createNewChat() {
        if (this.atConversationLimit()) return;
        this.manager.createConversation();
        this.renderTabs();
        await this.renderMessages();
        this.updateSendButton();
    }

    private async switchToChat(id: string) {
        this.manager.switchTo(id);
        this.renderTabs();
        await this.renderMessages();
        // 输入框始终可用（队列模型：流式期间也可继续输入），仅更新按钮状态
        this.updateSendButton();
        // 立即按新会话重渲染队列条（各会话队列独立，只显示当前会话的等待项）
        this.renderQueueBar();
        // 切回有排队项的会话时立即恢复处理
        void this.pumpQueue();
    }

    private async deleteChat(id: string, e: UIEvent) {
        e.stopPropagation();
        this.manager.deleteConversation(id);
        // 清理该会话残留的排队项（孤儿项不会发送，留在内存里浪费）
        this.clearQueuedFor(id);
        this.renderTabs();
        await this.renderMessages();
    }

    /** 清空指定会话的全部排队项（删除会话时调用）。 */
    private clearQueuedFor(convId: string): void {
        for (const item of this.sendQueue.listFor(convId)) {
            this.sendQueue.remove(item.id);
        }
        this.renderQueueBar();
    }

    /** 渲染标签栏 */
    renderTabs() {
        // 保留新建按钮
        const newBtn = this.tabBar.querySelector('.buddybridge-new-chat-btn');
        // 清除旧标签
        const oldTabs = this.tabBar.querySelectorAll('.buddybridge-tab');
        oldTabs.forEach(t => t.remove());

        const conversations = this.manager.getAll();
        const activeId = this.manager.getActive()?.id;

        for (const conv of conversations) {
            const tab = this.tabBar.createDiv({ cls: 'buddybridge-tab' });
            if (conv.id === activeId) {
                tab.addClass('buddybridge-tab-active');
            }
            tab.createSpan({ text: conv.title, cls: 'buddybridge-tab-title' });
            const closeBtn = tab.createSpan({
                cls: 'buddybridge-tab-close',
                attr: { title: t('tab.close'), 'aria-label': t('tab.close'), role: 'button', tabindex: '0' }
            });
            setIcon(closeBtn, 'x');
            closeBtn.onclick = (e: MouseEvent) => this.deleteChat(conv.id, e);
            closeBtn.onkeydown = (e: KeyboardEvent) => {
                if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault();
                    void this.deleteChat(conv.id, e);
                }
            };
            tab.onclick = () => this.switchToChat(conv.id);

            // 把新建按钮放在最后
            if (newBtn) {
                tab.after(newBtn);
            }
        }
    }

    async renderMessages() {
        // 兜底刷新模型指示器（覆盖切换会话 / 加载 / 导入等渲染路径；改设置由 main.ts 立即触发）
        this.updateModelBar();
        this.messageContainer.empty();
        // P2.4 随消息渲染刷新附加文件 chip 条（覆盖加载 / 新建 / 切换 / 删除会话各入口）
        this.renderAttachBar();
        const conv = this.manager.getActive();
        if (!conv) {
            const empty = this.messageContainer.createDiv({ cls: 'buddybridge-empty-chat' });
            const icon = empty.createDiv({ cls: 'buddybridge-empty-chat-icon' });
            setIcon(icon, 'message-square');
            empty.createDiv({ cls: 'buddybridge-empty-chat-title', text: t('empty.title') });
            empty.createDiv({ cls: 'buddybridge-empty-chat-subtitle', text: t('empty.subtitle') });

            // 快捷提示
            const tips = empty.createDiv({ cls: 'buddybridge-empty-chat-tips' });
            tips.createDiv({ text: t('empty.tips') });
            const tipList = tips.createEl('ul');
            const tipItems = [
                t('tip.enter'),
                t('tip.commands'),
                t('tip.context'),
            ];
            for (const tip of tipItems) {
                tipList.createEl('li', { text: tip });
            }
            return;
        }

        for (const msg of conv.messages) {
            await this.renderMessage(conv.id, msg, () => this.retryLastExchange());
        }

        this.scrollToBottom();
    }

    private async renderMessage(convId: string, msg: ChatMessage, onRetry?: () => void) {
        const row = this.messageContainer.createDiv({
            cls: `buddybridge-message-row buddybridge-message-${msg.role}`
        });
        // 分支入口（Phase 1）：悬浮按钮 → 从这里继续新对话
        const forkBtn = row.createDiv({
            cls: 'buddybridge-fork-btn',
            attr: { title: t('tab.branch'), 'aria-label': t('tab.branch'), role: 'button', tabindex: '0' }
        });
        setIcon(forkBtn, 'git-branch');
        forkBtn.onclick = (e: MouseEvent) => {
            e.stopPropagation();
            this.forkFrom(msg);
        };
        forkBtn.onkeydown = (e: KeyboardEvent) => {
            if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                e.stopPropagation();
                this.forkFrom(msg);
            }
        };
        const bubble = row.createDiv({ cls: 'buddybridge-bubble' });

        // 仅当前会话正在等待回复的消息显示思考指示器（按会话判定，多会话并发不串窗）
        const isWaiting = msg.role === 'assistant' && msg.content === '' && msg.id === this.streamingMsgIds.get(convId);
        if (isWaiting) {
            this.renderThinkingIndicator(bubble);
        } else if (msg.role === 'assistant') {
            // 检测是否为错误消息
            if (msg.content.startsWith('错误:') || msg.content.startsWith('Error:')) {
                this.renderErrorCard(bubble, msg.content, onRetry);
            } else {
                // 先重建持久化的结构化 parts（可折叠思考块 / 工具卡）
                if (msg.parts && msg.parts.length > 0) {
                    this.renderMessageParts(bubble, msg.parts);
                }
                await this.renderMarkdownContent(bubble, msg.content);
            }
        } else {
            bubble.createSpan({ text: msg.content });
        }
        return row;
    }

    /** 从持久化的 parts 重建思考块与工具卡（流式结束后、切标签、重启后仍保留）。 */
    private renderMessageParts(bubble: HTMLElement, parts: MessagePart[]): void {
        let toolsBlock: HTMLElement | null = null;
        for (const part of parts) {
            if (part.kind === 'thinking') {
                this.renderThinkingBlock(bubble, part.content || '', t('thinking.done'));
            } else if (part.kind === 'tool') {
                if (!toolsBlock) {
                    toolsBlock = this.renderToolsBlock(bubble);
                }
                this.appendToolRow(toolsBlock, part.name || '', part.detail || '');
            }
        }
    }

    /** 创建/复用可折叠思考块，并更新标题与正文。 */
    private renderThinkingBlock(bubble: HTMLElement, content: string, label: string): HTMLElement {
        let block = bubble.querySelector('.buddybridge-thinking-block') as HTMLElement | null;
        if (!block) {
            block = bubble.createDiv({ cls: 'buddybridge-thinking-block' });
            const header = block.createDiv({ cls: 'buddybridge-thinking-header' });
            const icon = header.createSpan({ cls: 'buddybridge-thinking-header-icon' });
            setIcon(icon, 'sparkles');
            header.createSpan({ cls: 'buddybridge-thinking-header-text', text: label });
            const chevron = header.createSpan({ cls: 'buddybridge-thinking-header-chevron', text: '▾' });
            const bodyDiv = block.createDiv({ cls: 'buddybridge-thinking-body buddybridge-hidden' });
            header.addEventListener('click', () => {
                const hidden = bodyDiv.hasClass('buddybridge-hidden');
                bodyDiv.toggleClass('buddybridge-hidden', !hidden);
                chevron.textContent = hidden ? '▾' : '▸';
            });
        }
        const headerText = block.querySelector('.buddybridge-thinking-header-text');
        if (headerText instanceof HTMLElement) {
            headerText.setText(label);
        }
        const body = block.querySelector('.buddybridge-thinking-body');
        if (body instanceof HTMLElement) {
            body.setText(content);
        }
        return block;
    }

    /** 创建/复用工具卡容器。 */
    private renderToolsBlock(bubble: HTMLElement): HTMLElement {
        let toolsBlock = bubble.querySelector('.buddybridge-tools-block') as HTMLElement | null;
        if (!toolsBlock) {
            toolsBlock = bubble.createDiv({ cls: 'buddybridge-tools-block' });
            const hdr = toolsBlock.createDiv({ cls: 'buddybridge-tools-header' });
            const icon = hdr.createSpan({ cls: 'buddybridge-tools-header-icon' });
            setIcon(icon, 'wrench');
            hdr.createSpan({ cls: 'buddybridge-tools-header-text', text: t('tool.title') });
            const chevron = hdr.createSpan({ cls: 'buddybridge-tools-header-chevron', text: '▾' });
            hdr.addEventListener('click', () => {
                const list = toolsBlock.querySelector('.buddybridge-tools-list');
                if (list instanceof HTMLElement) {
                    const hidden = list.hasClass('buddybridge-hidden');
                    list.toggleClass('buddybridge-hidden', !hidden);
                    chevron.textContent = hidden ? '▾' : '▸';
                }
            });
            toolsBlock.createDiv({ cls: 'buddybridge-tools-list buddybridge-hidden' });
        }
        return toolsBlock;
    }

    /** 向工具卡容器追加一行工具调用。 */
    private appendToolRow(
        toolsBlock: HTMLElement,
        toolName: string,
        toolDetail: string,
    ): void {
        const list = toolsBlock.querySelector('.buddybridge-tools-list');
        if (!(list instanceof HTMLElement)) return;
        let iconName = 'wrench';
        if (toolName.includes('read') || toolName.includes('查看') || toolName.includes('读取')) {
            iconName = 'file-text';
        } else if (toolName.includes('write') || toolName.includes('编辑') || toolName.includes('写入')) {
            iconName = 'pencil';
        } else if (toolName.includes('search') || toolName.includes('搜索') || toolName.includes('查找')) {
            iconName = 'search';
        }
        const row = list.createDiv({ cls: 'buddybridge-tool-call' });
        const icon = row.createSpan({ cls: 'buddybridge-tool-call-icon' });
        setIcon(icon, iconName);
        row.createSpan({
            cls: 'buddybridge-tool-call-text',
            text: `${toolName} ${toolDetail}`.trim()
        });
    }

    /**
     * 错误卡「重试」（P0.3）：删除最近一对 user+assistant 消息（失败的那对），
     * 将 user 消息放回输入框并自动重发。超时/致命错误均可触发。
     */
    private retryLastExchange(): void {
        const conv = this.manager.getActive();
        if (!conv || conv.messages.length === 0) return;

        let lastUserIdx = -1;
        for (let i = conv.messages.length - 1; i >= 0; i--) {
            if (conv.messages[i].role === 'user') {
                lastUserIdx = i;
                break;
            }
        }
        if (lastUserIdx < 0) return;

        const userMsg = conv.messages[lastUserIdx];
        // 移除该用户消息及其之后的所有 assistant 消息（通常为紧邻的错误回复）
        const idsToRemove = conv.messages.slice(lastUserIdx).map(m => m.id);
        this.manager.removeMessages(conv.id, idsToRemove);

        this.inputEl.value = userMsg.content;
        this.adjustTextareaHeight();
        void this.renderMessages();
        void this.sendMessage();
    }

    private renderErrorCard(bubble: HTMLElement, content: string, onRetry?: () => void) {
        const card = bubble.createDiv({ cls: 'buddybridge-error-card' });
        const icon = card.createDiv({ cls: 'buddybridge-error-card-icon' });
        setIcon(icon, 'alert-triangle');

        const errorMsg = content.replace(/^错误:\s*/, '').replace(/^Error:\s*/, '');
        // 订阅类错误（CodingPlan 过期等）不是登录问题：给续订入口 + 换模型指引
        const subscriptionIssue = isSubscriptionFailureMessage(errorMsg);
        const thirdPartyConfig = isThirdPartyModelConfigMessage(errorMsg);
        const modelSwitch = isModelSwitchRecommendedMessage(errorMsg);
        const suggestModelSettings = subscriptionIssue || modelSwitch || thirdPartyConfig;
        // 路径类错误（找不到 codebuddy / ENOENT）：错误卡给「路径设置」按钮
        const pathIssue = /找不到 codebuddy|ENOENT|Cannot find module[^\n]*codebuddy/i.test(errorMsg);
        card.createDiv({ cls: 'buddybridge-error-card-title', text: t('error.title') });
        card.createDiv({ cls: 'buddybridge-error-card-body', text: errorMsg });

        const hint = this.getErrorHint(errorMsg);
        if (hint) {
            card.createDiv({ cls: 'buddybridge-error-card-hint', text: hint });
        }

        const actions = (onRetry || subscriptionIssue || suggestModelSettings || pathIssue)
            ? card.createDiv({ cls: 'buddybridge-error-card-actions' })
            : null;
        if (subscriptionIssue && actions) {
            const openBtn = actions.createEl('button', {
                text: t('error.openSubscription'),
                cls: 'mod-cta',
            });
            openBtn.onclick = (e: MouseEvent) => {
                e.preventDefault();
                e.stopPropagation();
                this.openExternalUrl(safeSubscriptionUrl(errorMsg));
            };
        }
        if (suggestModelSettings && actions) {
            const settingsBtn = actions.createEl('button', {
                text: t('error.openModelSettings'),
                cls: subscriptionIssue ? '' : 'mod-cta',
            });
            settingsBtn.onclick = (e: MouseEvent) => {
                e.preventDefault();
                e.stopPropagation();
                this.openPluginSettings();
            };
        }
        if (pathIssue && actions) {
            const pathBtn = actions.createEl('button', {
                text: t('error.openPathSettings'),
                cls: 'mod-cta',
            });
            pathBtn.onclick = (e: MouseEvent) => {
                e.preventDefault();
                e.stopPropagation();
                this.openPluginSettings();
            };
        }
        // P0.3：错误卡提供「重试」操作，超时/致命错误不再是无头提示
        if (onRetry && actions) {
            const retryBtn = actions.createEl('button', {
                text: t('error.retry'),
                cls: 'mod-cta buddybridge-error-retry-btn',
                attr: { 'aria-label': t('error.retryAria') }
            });
            retryBtn.onclick = (e: MouseEvent) => {
                e.preventDefault();
                e.stopPropagation();
                onRetry();
            };
        }
    }

    private getErrorHint(errorMsg: string): string | null {
        // 内置 lite CLI 优先处理：它通常无法独立运行/登录，重新登录也没用 → 引导安装官方 CLI
        const cliKind = classifyCliPath(this.api.getCodebuddyPath());
        if (cliKind === 'bundled' && (isAuthFailureMessage(errorMsg) || shouldShowInitBanner(errorMsg))) {
            this.showInitBanner();
            return t('error.hintBundledCli');
        }
        // 登录过期优先：CLI 登录失效时常只回 "Authentication required / 登录已失效"，或干脆无输出。
        // 必须先判「重新登录」，否则会落进 shouldShowInitBanner 的「重新配置 CLI」引导（误导用户重装/重跑提示词）。
        if (isAuthFailureMessage(errorMsg)) {
            this.showReloginBanner();
            // P1.3：若继承了 WorkBuddy 的配置目录环境变量，「未登录」很可能是假阴性，要单独解释
            const pollutedDir = getConfigDirEnvWarning();
            return pollutedDir
                ? tF('error.hintEnvPolluted', { dir: pollutedDir })
                : t('error.hintRelogin');
        }
        // 模型服务订阅失效（CodingPlan 过期等）：登录向导无效，给续订/换模型指引
        if (isSubscriptionFailureMessage(errorMsg)) {
            return t('error.hintSubscription');
        }
        // 第三方模型配置缺失：models.json / 缺 URL / 缺 API Key
        if (isThirdPartyModelConfigMessage(errorMsg)) {
            return t('error.hintThirdPartyModel');
        }
        // 当前账号无法使用所选模型（无权限/积分不足/不存在）：引导去模型设置切换
        if (isModelSwitchRecommendedMessage(errorMsg)) {
            return t('error.hintModelSwitch');
        }
        // 限流/过载：先重试，仍失败再换模型
        if (isModelBusyMessage(errorMsg)) {
            return t('error.hintModelBusy');
        }
        if (errorMsg.trim() === t('msg.noResponse').trim()) {
            return t('error.hintNoOutput');
        }
        // 档 1 无感初始化：未就绪类错误（未登录 / lite 构建缺变量 / .cmd shim 找不到 node）优先指向初始化引导
        if (shouldShowInitBanner(errorMsg)) {
            this.showInitBanner();
            return t('error.hintInit');
        }
        if (errorMsg.includes('找不到 codebuddy') || errorMsg.includes('ENOENT') || errorMsg.includes('codebuddy')) {
            return t('error.hintPath');
        }
        if (errorMsg.includes('Node.js') || errorMsg.includes('node')) {
            return t('error.hintNode');
        }
        if (errorMsg.includes('timeout') || errorMsg.includes('超时') || errorMsg.includes('TIMEOUT')) {
            return t('error.hintTimeout');
        }
        return null;
    }

    /** 显示「未配置 CLI」引导条（幂等：以 DOM 的 hidden 类为唯一真源，不靠布尔状态，避免漂移后按钮失效）。 */
    private showInitBanner(): void {
        this.showBanner('setup');
    }

    /** 显示「登录已失效」引导条：文案与主按钮切到「重新登录」，不启动就绪轮询。 */
    private showReloginBanner(): void {
        this.showBanner('relogin');
    }

    private showBanner(mode: 'setup' | 'relogin'): void {
        const wasVisible = this.isInitBannerVisible;
        this.applyBannerMode(mode);
        if (this.initBanner && !wasVisible) {
            this.initBanner.removeClass('buddybridge-hidden');
        }
        if (mode === 'relogin') {
            // 只在横幅「由隐藏变可见」时重置计时：重复报错不应把检测起点后移，
            // 否则刚完成的登录会被误判成「发生在横幅出现之前」。
            if (!wasVisible) this.loginBannerShownAt = Date.now();
        } else {
            this.loginBannerShownAt = null;
        }
        // 两种模式都轮询：setup 判「环境就绪」，relogin 判「新的登录成功日志」
        this.startInitPolling();
    }

    /** 切换引导条文案与主按钮（setup ↔ relogin）。 */
    private applyBannerMode(mode: 'setup' | 'relogin'): void {
        this.initBannerMode = mode;
        const relogin = mode === 'relogin';
        this.initBannerTitle?.setText(t(relogin ? 'init.reloginTitle' : 'init.bannerTitle'));
        this.initBannerDesc?.setText(t(relogin ? 'init.reloginDesc' : 'init.bannerDesc'));
        this.initRetestBtn?.setText(t(relogin ? 'init.reloginRetestBtn' : 'init.retestBtn'));
        if (this.initBannerCommand) {
            if (relogin) {
                this.initBannerCommand.setText(this.buildLoginCommand());
                this.initBannerCommand.removeClass('buddybridge-hidden');
            } else {
                this.initBannerCommand.addClass('buddybridge-hidden');
            }
        }
        if (this.initSetupBtn) {
            if (relogin) this.initSetupBtn.addClass('buddybridge-hidden');
            else this.initSetupBtn.removeClass('buddybridge-hidden');
        }
        if (this.initReloginBtn) {
            if (relogin) this.initReloginBtn.removeClass('buddybridge-hidden');
            else this.initReloginBtn.addClass('buddybridge-hidden');
        }
        if (this.initLoginGuideBtn) {
            if (relogin) this.initLoginGuideBtn.removeClass('buddybridge-hidden');
            else this.initLoginGuideBtn.addClass('buddybridge-hidden');
        }
    }

    /** 收起引导条（幂等）。CLI 真正就绪（收到真实文本回复）时自动触发。 */
    private hideInitBanner(): void {
        this.stopInitPolling();
        // 登录向导同时关闭：用户能正常聊天/检测成功时，不能再留一个“重新登录”窗口
        if (this.loginGuideModal) {
            this.loginGuideModal.close();
            this.loginGuideModal = null;
        }
        // 只以 DOM 状态为准：即使布尔/引用漂移，只要元素还在，就把它真正隐藏。
        if (this.initBanner && this.isInitBannerVisible) {
            this.initBanner.addClass('buddybridge-hidden');
        }
        this.initBannerMode = 'setup';
        this.loginBannerShownAt = null;
    }

    /** 引导条当前是否可见（以元素实际 hidden 类为准，不用成员变量，杜绝「按钮点了没反应」）。 */
    private get isInitBannerVisible(): boolean {
        return !!this.initBanner && !this.initBanner.hasClass('buddybridge-hidden');
    }

    /**
     * 启动「自动收起」轮询：每 5s 轻量检测一次（只读文件、不 spawn）。
     * - setup：环境是否就绪（登录痕迹 + Vault 授权）；
     * - relogin：是否出现横幅显示之后的 `userId changed` 登录成功日志。
     */
    private startInitPolling(): void {
        if (this.initPollTimer !== null) return; // 已在轮询
        this.initPollTimer = window.setInterval(async () => {
            if (!this.isInitBannerVisible) {
                this.stopInitPolling();
                return;
            }
            if (this.initBannerMode === 'relogin') {
                const since = this.loginBannerShownAt ?? Date.now();
                // 只认「since 之后真实聊天成功」或「真实探测 ok」；
                // 日志事件仅用于触发探测（auth_success 等启动事件不算成功）。
                const status = this.chatVerifiedSince(since)
                    ? 'ok'
                    : await this.verifyLogin(since, { allowProbe: true, notify: false });
                if (status === 'ok') {
                    this.stopInitPolling();
                    // 已存活的 ACP 常驻进程仍持有旧登录态：销毁，让下一条消息用新凭据重连
                    // （print 模式每条消息新起进程，无需处理）。
                    this.api.disposeAcp();
                    this.hideInitBanner();
                    new Notice(t('init.reloginDetected'));
                }
                return;
            }
            if (await this.isInitReady()) {
                this.stopInitPolling();
                this.hideInitBanner();
                new Notice(t('init.autoReady'));
            }
        }, 5000);
    }

    /** 停止「就绪自动收起」轮询。 */
    private stopInitPolling(): void {
        if (this.initPollTimer !== null) {
            window.clearInterval(this.initPollTimer);
            this.initPollTimer = null;
        }
    }

    /** 复制文本到剪贴板（安全上下文用 Clipboard API，否则 textarea + execCommand fallback）。 */
    private async copyToClipboard(text: string): Promise<void> {
        if (navigator.clipboard && window.isSecureContext) {
            await navigator.clipboard.writeText(text);
            return;
        }
        // 非安全上下文 fallback：textarea + execCommand（Obsidian 桌面大概率走这条据 Obsidian 规格）
        const ta = document.createElement('textarea');
        ta.value = text;
        ta.addClass('buddybridge-clipboard-helper');
        document.body.appendChild(ta);
        ta.select();
        const ok = document.execCommand('copy');
        document.body.removeChild(ta);
        if (!ok) throw new Error('execCommand copy failed');
    }

    /** 复制内置初始化提示词到剪贴板（用户点按钮触发）。按平台取版：Windows=GUI 场景，macOS/Linux=系统 node。 */
    private async copyInitPrompt(): Promise<void> {
        try {
            await this.copyToClipboard(getBuiltinInitPrompt());
            new Notice(t('init.copied'));
        } catch (e) {
            console.error('[BB] 复制初始化提示词失败:', e);
            new Notice(t('init.copyFail'));
        }
    }

    /**
     * 生成「启动 CLI 以重新登录」命令。
     * ⚠️ CLI 2.187 实测：`codebuddy /login` 会把 `/login` 当普通提问发给模型，不会触发登录；
     * `/login` 是 CLI **界面内**的斜杠命令。所以这里只复制「启动命令」，由用户在界面里输入 /login。
     * 独立终端很关键：WorkBuddy 内置终端会注入 CODEBUDDY_CONFIG_DIR，导致登录写到错误目录。
     */
    private buildLoginCommand(): string {
        // 第 1 条：GUI 终端不继承 shell PATH → 必须用 api 解析出的完整路径；
        // 裸脚本用完整 node 路径执行（buildCliLaunchCommand 复刻 spawn 三分支）。
        const cli = this.api.getCodebuddyPath();
        const nodePath = (this.pluginSettings?.nodePath || findNodeExecutable() || '').trim();
        const launch = buildCliLaunchCommand(cli, nodePath);
        return launch?.display ?? fallbackLaunchDisplay(cli);
    }

    private async copyLoginCommand(): Promise<void> {
        const cmd = this.buildLoginCommand();
        try {
            await this.copyToClipboard(cmd);
            new Notice(tF('init.reloginCopied', { cmd }));
        } catch (e) {
            console.error('[BB] 复制登录命令失败:', e);
            new Notice(t('init.copyFail'));
        }
    }

    private currentEnv(): Record<string, string | undefined> {
        try {
            return ((globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env ?? {});
        } catch {
            return {};
        }
    }

    /**
     * 打开登录向导（普通用户入口）：
     * - 内置 lite CLI 不显示向导（没有可用登录入口），走「安装官方 CLI」引导；
     * - 有 CODEBUDDY_API_KEY/AUTH_TOKEN 时在向导里警告（会覆盖交互登录）；
     * - 检测成功时销毁旧 ACP 进程（长连接仍持旧凭据）。
     */
    private async openLoginGuide(): Promise<void> {
        // 2.9.3：终止维护硬断开——不再打开登录终端/运行 CLI
        if (isDiscontinuedTransport()) {
            new Notice(t('deprecation.blocked'));
            return;
        }
        const cli = this.api.getCodebuddyPath();
        if (isBundledCli(cli)) {
            this.showInitBanner();
            new Notice(t('error.hintBundledCli'));
            return;
        }
        const nodePath = (this.pluginSettings?.nodePath || findNodeExecutable() || '').trim();
        const launch = buildCliLaunchCommand(cli, nodePath);

        // 已经能正常聊天 → 登录有效，不需要再向导（修复「已登录但点向导仍提示未检测到」）
        const currentSince = this.loginBannerShownAt ?? Date.now();
        this.loginProbeCache = null;
        if (this.chatVerifiedSince(currentSince)) {
            this.api.disposeAcp();
            this.hideInitBanner();
            new Notice(t('init.reloginDetected'));
            return;
        }

        let overrides: string[] = [];
        try {
            overrides = findLoginEnvOverrides(this.currentEnv(), await readCliSettings());
        } catch { /* 读配置失败不阻塞向导 */ }

        this.loginGuideShownAt = Date.now();
        const modal = new LoginGuideModal(this.app, {
            commandDisplay: launch?.display ?? fallbackLaunchDisplay(cli),
            authEnvOverrides: overrides,
            onLaunch: () => this.launchLoginTerminal(launch, overrides.length > 0),
            onDetect: async (auto: boolean) => {
                const since = this.loginBannerShownAt ?? this.loginGuideShownAt ?? Date.now();
                // 自动轮询：只在出现新登录标记时探测一次（缓存去重）；手动检测每次都强制真实探测
                const status = await this.verifyLogin(since, {
                    allowProbe: true,
                    forceProbe: !auto,
                    notify: !auto,
                });
                if (status === 'ok') {
                    // 第 6 条：旧 ACP 进程可能仍持旧凭据，销毁后下一条消息用新凭据重连
                    this.api.disposeAcp();
                    this.hideInitBanner();
                    return true;
                }
                return false;
            },
            onCopy: (text) => this.copyToClipboard(text),
        });
        this.loginGuideModal = modal;
        modal.open();
    }

    /**
     * 登录检测（2.9.2 单一真源）：
     * - 只认「since 之后真实聊天成功」（lastSuccessfulTurnAt >= since），不再用“60 秒内成功”；
     * - 日志里的 userId changed 仅作为触发信号 → 跑一次真实探测（免费模型极短 prompt）；
     * - 探测结果 ok 才算成功；auth（401）/unknown 保持向导打开并提示。
     */
    private chatVerifiedSince(since: number): boolean {
        const last = this.api.lastSuccessfulTurnAt;
        return last > 0 && last >= since;
    }

    private async verifyLogin(
        since: number,
        opts: { allowProbe?: boolean; forceProbe?: boolean; notify?: boolean } = {},
    ): Promise<'ok' | 'auth' | 'unknown' | 'not-yet'> {
        if (this.chatVerifiedSince(since)) return 'ok';
        if (!opts.allowProbe) return 'not-yet';

        const marker = await findLatestLoginEventSince(since);
        if (marker === null && !opts.forceProbe) return 'not-yet';
        if (!opts.forceProbe && marker !== null && this.loginProbeCache?.marker === marker) {
            return this.loginProbeCache.result;
        }

        const result = await this.api.probeLogin(this.vaultPath);
        if (marker !== null) {
            this.loginProbeCache = { marker, result };
        }
        if (opts.notify) {
            if (result === 'auth') new Notice(t('loginGuide.probeAuthFail'));
            else if (result === 'unknown') new Notice(t('loginGuide.probeUnknown'));
        }
        return result;
    }

    /**
     * 用系统终端打开 CLI（第 3/4 条）：
     * - Windows：优先 wt.exe，失败回退 cmd /c start "" cmd /k <完整 argv>；
     * - macOS：优先临时 .command + open（不触发 TCC），AppleScript 备选；
     * - Linux：best-effort 常见终端，全部失败则回退复制命令。
     */
    private async launchLoginTerminal(launch: CliLaunchCommand | null, preferCmd = false): Promise<{ ok: boolean; message?: string }> {
        if (!launch) {
            return { ok: false, message: t('loginGuide.noLaunch') };
        }
        const env = stripLoginEnv(this.currentEnv()) as NodeJS.ProcessEnv;
        try {
            if (process.platform === 'win32') {
                // 自动登录优先：临时 .cmd 里带中文提示，并在约 4–5 秒后自动发送 /login + 回车。
                // 用批处理承载复杂引号，外层只引用临时文件路径，避免 start 的多层引号问题。
                try {
                    const launcher = path.join(os.tmpdir(), `buddybridge-login-${Date.now()}.cmd`);
                    // 唯一窗口标题：降低 AppActivate 撞名概率（SendKeys 守护失败就不打字）
                    const windowTitle = `BuddyBridge Login ${Date.now().toString(36)}`;
                    fs.writeFileSync(launcher, buildWindowsLoginLauncherFile(launch.argv, windowTitle), 'utf-8');
                    if (await this.runCommand('cmd.exe', ['/c', 'start', '', 'cmd.exe', '/k', launcher], env)) {
                        setTimeout(() => {
                            try { fs.unlinkSync(launcher); } catch { /* ignore */ }
                        }, 5 * 60_000).unref?.();
                        return { ok: true };
                    }
                } catch (e) {
                    console.error('[BB] 写入 Windows 登录启动器失败:', e);
                }
                // 回退：无法自动输入时的直接启动（仍带剥离后的环境）
                // 中风险 1：已运行的 Windows Terminal 不继承我们 spawn 的 env，有覆盖变量时走 cmd。
                const hasWt = !preferCmd && detectWindowsTerminal(this.currentEnv(), fs.existsSync);
                if (hasWt) {
                    const wt = buildWindowsInvocation(launch, true);
                    if (await this.spawnDetached(wt.file, wt.args, env)) return { ok: true };
                }
                const cmd = buildWindowsInvocation(launch, false);
                if (await this.spawnDetached(cmd.file, cmd.args, env)) return { ok: true };
                return { ok: false, message: t('loginGuide.openFailWin') };
            }

            if (process.platform === 'darwin') {
                let commandFile = '';
                try {
                    commandFile = path.join(os.tmpdir(), `buddybridge-login-${Date.now()}.command`);
                    fs.writeFileSync(commandFile, buildCommandFileContent(launch.argv), { mode: 0o755 });
                } catch (e) {
                    console.error('[BB] 写入 .command 失败:', e);
                }
                if (commandFile && await this.runCommand('open', [commandFile])) {
                    // open 只负责交给 Terminal；文件保留 60s 供其读取后清理
                    setTimeout(() => {
                        try { fs.unlinkSync(commandFile); } catch { /* ignore */ }
                    }, 60_000).unref?.();
                    return { ok: true };
                }
                // 备选：AppleScript（会触发「Obsidian 想控制 Terminal」的自动化授权）
                if (await this.runCommand('osascript', ['-e', buildAppleScript(launch.argv)])) {
                    return { ok: true };
                }
                return { ok: false, message: t('loginGuide.openFailMac') };
            }

            const command = buildPosixCommand(launch.argv);
            const attempts: Array<[string, string[]]> = [
                ['x-terminal-emulator', ['-e', command]],
                ['gnome-terminal', ['--', ...launch.argv]],
                ['konsole', ['-e', ...launch.argv]],
                ['xterm', ['-e', ...launch.argv]],
            ];
            for (const [file, args] of attempts) {
                if (await this.spawnDetached(file, args, env)) return { ok: true };
            }
            return { ok: false, message: t('loginGuide.openFailLinux') };
        } catch (e) {
            return { ok: false, message: getErrorMessage(e) };
        }
    }

    /** spawn 一个 detached 进程；只在真正 spawn 成功时返回 true（ENOENT 等 → false）。 */
    private spawnDetached(file: string, args: string[], env?: NodeJS.ProcessEnv): Promise<boolean> {
        return new Promise((resolve) => {
            try {
                const child = spawn(file, args, {
                    detached: true,
                    stdio: 'ignore',
                    env,
                    windowsHide: false,
                });
                child.once('error', () => resolve(false));
                child.once('spawn', () => {
                    child.unref();
                    resolve(true);
                });
            } catch {
                resolve(false);
            }
        });
    }

    /** 运行短命令并等待退出码（macOS open/osascript 需要看真实结果，不能只看 spawn 成功）。 */
    private runCommand(file: string, args: string[], env?: NodeJS.ProcessEnv): Promise<boolean> {
        return new Promise((resolve) => {
            try {
                const child = spawn(file, args, { stdio: 'ignore', windowsHide: true, env });
                child.once('error', () => resolve(false));
                child.once('close', (code) => resolve(code === 0));
            } catch {
                resolve(false);
            }
        });
    }

    /** 打开 WorkBuddy：优先用 Electron shell.openPath 打开安装 exe（常见路径），找不到再 fallback 到可辨识的 URL。 */
    /** 打开插件设置页（模型切换入口）；Obsidian 内部 API 不可用时给出手动路径。 */
    private openPluginSettings(): void {
        try {
            const setting = (this.app as {
                setting?: { open?: () => void; openTabById?: (id: string) => void };
            }).setting;
            if (setting?.open && setting.openTabById) {
                setting.open();
                setting.openTabById('buddybridge');
                return;
            }
        } catch (e) {
            console.error('[BB] 打开插件设置失败:', e);
        }
        new Notice(t('error.openSettingsFail'));
    }

    /** 用系统浏览器打开外部链接（Electron shell 优先，失败回退 window.open）。 */
    private openExternalUrl(url: string): void {
        try {
            const w = window as unknown as { require?: (m: string) => any };
            const electron = typeof w.require === 'function' ? w.require('electron') : null;
            const shell = electron?.shell;
            if (shell?.openExternal) {
                void shell.openExternal(url);
                return;
            }
        } catch { /* fallback */ }
        window.open(url, '_blank');
    }

    private async openWorkbuddy(): Promise<void> {
        try {
            const w = window as unknown as { require?: (m: string) => any };
            const appData = (globalThis as any).process?.env?.LOCALAPPDATA || '';
            const candidates = [
                appData && `${appData}\\Programs\\WorkBuddy\\WorkBuddy.exe`,
                'C:\\Program Files\\WorkBuddy\\WorkBuddy.exe',
                'D:\\Program Files\\WorkBuddy\\WorkBuddy.exe',
            ].filter(Boolean);
            const electron = (typeof w.require === 'function') ? w.require('electron') : null;
            const shell = electron?.shell;
            if (shell?.openPath) {
                for (const p of candidates) {
                    const err = await shell.openPath(p);
                    if (!err) return; // 成功打开即返回
                }
                // 找不到 exe → 打开安装目录所在盘符根目录，至少给用户一个可操作窗口
                const base = appData || 'C:\\Users';
                await shell.openPath(base);
                return;
            }
            // 无 Electron shell（极端）：fallback 到外部链接
            await (this.app as any).openExternal?.('https://github.com/ben4202121/buddybridge');
        } catch (e) {
            console.error('[BB] 打开 WorkBuddy 失败:', e);
        }
    }

    /** 「一键授权」：把 Vault 写入 ~/.codebuddy/settings.json（幂等），授权后自动重检。 */
    private async authorizeVault(): Promise<void> {
        const vaultPath = (this.app.vault.adapter as { basePath?: string }).basePath;
        if (!vaultPath) {
            new Notice(t('init.authVaultMissing'));
            return;
        }
        try {
            const res = await applyVaultAuth(vaultPath);
            new Notice(
                res.status === 'already'
                    ? t('init.authAlready')
                    : tF('init.authDone', { path: res.path })
            );
        } catch (e) {
            new Notice(tF('init.authFail', { msg: getErrorMessage(e) }));
            return;
        }
        // 授权成功后再「重新检测」一次：若登录也已就绪则收起引导条
        await this.retestInit();
    }

    /**
     * 纯检测：环境是否真正就绪 = ① CLI 已登录（存在登录迹象）② Vault 已授权（写入了权限）。
     * 只探测存在性/读配置，不 spawn、不读账号内容，守安全边界。
     * 登录态在 ~/.codebuddy 的 local_storage/sessions/user-state.json；授权在 ~/.codebuddy/settings.json。
     * 无副作用（不弹提示、不操作 DOM），供「重新检测」与「自动收起轮询」共用。
     */
    private async isInitReady(): Promise<boolean> {
        if (!hasCliLoginTraces()) return false;
        const vaultPath = (this.app.vault.adapter as { basePath?: string }).basePath;
        if (!vaultPath) return false;
        return isVaultAuthorized(await readCliSettings(), vaultPath);
    }

    /**
     * 「重新检测」（用户点按钮触发）：就绪则收引导条并报「已就绪」；否则保留引导条并给出对应提示，
     * 避免「检测通过但一输入就报错」的误导。
     */
    private async retestInit(): Promise<void> {
        if (this.initBannerMode === 'relogin') {
            // 手动检测：强制真实探测一次（免费模型极短 prompt）；auth/unknown 会各自提示
            const since = this.loginBannerShownAt ?? Date.now();
            const status = await this.verifyLogin(since, {
                allowProbe: true,
                forceProbe: true,
                notify: true,
            });
            if (status === 'ok') {
                // 旧 ACP 进程的凭据不会自动刷新：销毁后下一条消息重连
                this.api.disposeAcp();
                this.hideInitBanner();
                new Notice(t('init.reloginDetected'));
            } else if (status === 'not-yet') {
                new Notice(t('init.reloginNotFound'));
            }
            return;
        }
        if (await this.isInitReady()) {
            this.hideInitBanner();
            new Notice(t('init.retestOk'));
        } else if (!hasCliLoginTraces()) {
            this.showInitBanner();
            new Notice(t('init.retestFail'));
        } else {
            this.showInitBanner();
            new Notice(t('init.retestAuthMissing'));
        }
        // 重新检测后重排当前会话消息（空态/历史），让用户就地重试
        if (this.messageContainer) this.messageContainer.empty();
        await this.renderMessages();
    }

    private renderThinkingIndicator(bubble: HTMLElement) {
        const thinking = bubble.createDiv({ cls: 'buddybridge-thinking' });
        thinking.createSpan({ cls: 'buddybridge-thinking-text', text: t('thinking.label') });
        const dots = thinking.createDiv({ cls: 'buddybridge-thinking-dots' });
        for (let i = 0; i < 3; i++) {
            dots.createSpan({ cls: 'buddybridge-dot' });
        }
    }

    private async renderMarkdownContent(bubble: HTMLElement, content: string): Promise<void> {
        if (!content) return;

        // 保留已有的思考块和工具块
        const thinkingBlock = bubble.querySelector('.buddybridge-thinking-block');
        const toolsBlock = bubble.querySelector('.buddybridge-tools-block');

        // 查找或创建 Markdown 容器（复用已有容器避免频繁 DOM 创建）
        let markdownContainer = bubble.querySelector('.buddybridge-markdown-content');
        if (!(markdownContainer instanceof HTMLElement)) {
            markdownContainer = bubble.createDiv({ cls: 'buddybridge-markdown-content' });

            // 如果有思考块/工具块，将 Markdown 内容插入到它们之前
            if (thinkingBlock instanceof HTMLElement) {
                bubble.insertBefore(markdownContainer, thinkingBlock);
            } else if (toolsBlock instanceof HTMLElement) {
                bubble.insertBefore(markdownContainer, toolsBlock);
            }
        }

        if (!(markdownContainer instanceof HTMLElement)) return;

        // 清空之前渲染的内容
        markdownContainer.empty();

        await MarkdownRenderer.render(
            this.app,
            content,
            markdownContainer,
            '',
            this.markdownComponent
        );

        // 把回复中提到的、vault 里真实存在的文件名转为可点击链接
        this.linkFileReferences(markdownContainer);
    }

    /** 构建/复用 vault 文件索引（带过期时间，避免每次渲染都重建） */
    private getFileIndex(): { paths: Map<string, string>; basenames: Map<string, string[]> } {
        const now = Date.now();
        if (this.fileIndex && now - this.fileIndexBuiltAt < 10000) {
            return this.fileIndex;
        }
        const paths = new Map<string, string>();
        const basenames = new Map<string, string[]>();
        for (const file of this.app.vault.getFiles()) {
            const normalized = file.path.toLowerCase().replace(/\\/g, '/');
            paths.set(normalized, file.path);
            const key = (file.basename + '.' + file.extension).toLowerCase();
            const list = basenames.get(key);
            if (list) {
                list.push(file.path);
            } else {
                basenames.set(key, [file.path]);
            }
        }
        this.fileIndex = { paths, basenames };
        this.fileIndexBuiltAt = now;
        return this.fileIndex;
    }

    /** 遍历 markdown 容器，把文件名文本节点替换为可点击链接 */
    private linkFileReferences(container: HTMLElement): void {
        const index = this.getFileIndex();
        const walker = document.createTreeWalker(
            container,
            NodeFilter.SHOW_TEXT,
            {
                acceptNode: (node: Node) => {
                    const parent = node.parentElement;
                    if (!parent) return NodeFilter.FILTER_REJECT;
                    // 跳过已有链接和代码块，避免破坏
                    if (parent.closest('a')) return NodeFilter.FILTER_REJECT;
                    if (parent.closest('pre')) return NodeFilter.FILTER_REJECT;
                    return NodeFilter.FILTER_ACCEPT;
                },
            }
        );
        const textNodes: Text[] = [];
        while (walker.nextNode()) {
            textNodes.push(walker.currentNode as Text);
        }
        for (const node of textNodes) {
            this.linkTextNode(node, index);
        }
    }

    /** 解析候选词：优先全路径匹配，其次唯一文件名匹配 */
    private resolveFilePath(token: string, index: { paths: Map<string, string>; basenames: Map<string, string[]> }): string | null {
        const normalized = token.toLowerCase().replace(/\\/g, '/');
        const full = index.paths.get(normalized);
        if (full) return full;
        const sep = Math.max(normalized.lastIndexOf('/'), normalized.lastIndexOf('\\'));
        const base = sep >= 0 ? normalized.slice(sep + 1) : normalized;
        const list = index.basenames.get(base);
        if (list && list.length === 1) return list[0];
        return null;
    }

    /** 把单个文本节点中匹配到的文件名替换为可点击链接 */
    private linkTextNode(node: Text, index: { paths: Map<string, string>; basenames: Map<string, string[]> }): void {
        const raw = node.nodeValue || '';
        if (!raw) return;

        // 候选词：ASCII 单词/数字 + 中文 + 路径分隔符 + 扩展名
        const re = /[\u4e00-\u9fff\u3400-\u4dbf\w./\\-]+/g;
        const matches: { start: number; end: number; path: string }[] = [];
        let m: RegExpExecArray | null;
        while ((m = re.exec(raw)) !== null) {
            const token = m[0].replace(/[.,;:!?)\]}>'"。，；：！？）】》’"」》]+$/, '');
            if (!token) continue;
            const resolved = this.resolveFilePath(token, index);
            if (resolved) {
                matches.push({ start: m.index, end: m.index + token.length, path: resolved });
            }
        }
        if (matches.length === 0) return;

        const frag = document.createDocumentFragment();
        let cursor = 0;
        for (const match of matches) {
            if (match.start > cursor) {
                frag.append(document.createTextNode(raw.slice(cursor, match.start)));
            }
            const link = document.createElement('a');
            link.addClass('internal-link');
            link.setAttribute('data-href', match.path);
            link.setAttribute('href', match.path);
            link.textContent = raw.slice(match.start, match.end);
            link.addEventListener('click', (e: MouseEvent) => {
                e.preventDefault();
                e.stopPropagation();
                void this.app.workspace.openLinkText(match.path, '');
            });
            frag.append(link);
            cursor = match.end;
        }
        if (cursor < raw.length) {
            frag.append(document.createTextNode(raw.slice(cursor)));
        }
        node.parentNode?.replaceChild(frag, node);
    }

    private adjustTextareaHeight() {
        this.inputEl.style.setProperty('--buddybridge-input-height', `${this.inputEl.scrollHeight}px`);
    }

    /** 更新发送按钮状态：当前活动会话流式中显示「停止」（只中断该会话的流，队列保留），否则「发送」。 */
    private updateSendButton() {
        this.inputEl.disabled = false; // 流式期间输入框保持可用（排队核心）
        const activeId = this.manager.getActive()?.id ?? null;
        const busy = activeId !== null && this.draining.has(activeId);
        this.sendBtn.setText(busy ? t('input.stop') : t('input.send'));
        this.sendBtn.toggleClass('buddybridge-send-btn-stop', busy);
    }

    private stopStreaming() {
        const conv = this.manager.getActive();
        if (!conv) return;
        // 只停止当前活动会话的流（按 sessionId 定向取消），其他会话的并发流不受影响
        this.stopRequests.add(conv.id);
        this.api.cancel(conv.sessionId);
    }

    private updateCommandDropdown() {
        const val = this.inputEl.value;
        if (val === '/') {
            if (!this.commandDropdown) {
                const parent = this.inputEl.parentElement;
                if (!parent) return;
                this.commandDropdown = parent.createDiv({ cls: 'buddybridge-command-dropdown' });
                // /wiki-* 是插件自定义命令，须 LLM Wiki 开关开启才有效；关了就不列出，
                // 避免用户点到「规则未注入」的死命令（模型会自由发挥）
                const wikiEnabled = this.pluginSettings?.llmWikiEnabled === true;
                for (const [cmd, desc] of Object.entries(COMMANDS)) {
                    if (cmd.startsWith('/wiki-') && !wikiEnabled) continue;
                    const item = this.commandDropdown.createDiv({ cls: 'buddybridge-command-item' });
                    item.createSpan({ cls: 'buddybridge-command-name', text: cmd });
                    item.createSpan({ cls: 'buddybridge-command-desc', text: desc });
                    item.onclick = () => {
                        this.inputEl.value = cmd + ' ';
                        this.inputEl.focus();
                        this.removeCommandDropdown();
                    };
                }
            }
        } else {
            this.removeCommandDropdown();
        }
    }

    private removeCommandDropdown() {
        if (this.commandDropdown) {
            this.commandDropdown.remove();
            this.commandDropdown = null;
        }
    }

    private async handleKeydown(e: KeyboardEvent) {
        if (e.key === 'Enter' && !e.shiftKey) {
            e.preventDefault();
            await this.sendMessage();
        }
        if (e.key === 'Escape') {
            this.removeCommandDropdown();
        }
    }

    /**
     * 发送：统一入队（回复流式期间也可继续输入），由队列泵 FIFO 串行发出。
     * 会话上限守卫不变 —— 无活动会话且达上限时提示中止，队列原有项不受影响（不丢消息）。
     */
    private async sendMessage() {
        // 2.9.3：终止维护硬断开——即使输入框/快捷键被绕过，也绝不连接 CLI
        if (isDiscontinuedTransport()) {
            new Notice(t('deprecation.blocked'));
            return;
        }
        const text = this.inputEl.value.trim();
        if (!text) return;

        // 处理斜杠命令
        if (text.startsWith('/')) {
            const cmd = text.split(' ')[0].toLowerCase();
            if (cmd === '/clear') {
                // /clear 语义：清除当前对话（保留对话本身，不新建标签）；
                // 无活动对话时才按新建处理（带会话上限守卫）
                const active = this.manager.getActive();
                if (active) {
                    this.manager.clearConversation(active.id);
                    // 去重 state 也清掉：新 session 首条消息强制重新注入当前上下文
                    this.contextStates.delete(active.id);
                    this.renderTabs();
                    await this.renderMessages();
                } else {
                    await this.createNewChat();
                }
                return;
            }
            // 其他命令透传给 CLI
        }

        // 确保有活跃对话（无活跃会话时新建；达到上限则提示中止）
        let conv = this.manager.getActive();
        if (!conv) {
            if (this.atConversationLimit()) return;
            conv = this.manager.createConversation();
            this.renderTabs();
        }

        // 入队并清空输入；记录入队时的笔记快照（三级兜底解析「当前文章」）——排队期间切换笔记 /
        // 焦点变化不影响本条消息实际携带的「当前文章」上下文
        this.sendQueue.enqueue(conv.id, text, this.getCurrentFilePath());
        this.inputEl.value = '';
        this.adjustTextareaHeight();
        this.renderQueueBar();
        void this.pumpQueue();
    }

    /**
     * 队列泵：并发 drain 所有有排队项的会话（各会话一条独立流，互不阻塞——
     * 会话 A 流式期间，在会话 B 发送的问题立即并行回答）。
     */
    private async pumpQueue(): Promise<void> {
        for (const conv of this.manager.getAll()) {
            if (this.sendQueue.peekFor(conv.id)) {
                void this.drainConversation(conv.id);
            }
        }
    }

    /**
     * 单会话 drain：FIFO 串行处理该会话的排队项（先出队再处理，正在发送的不显示在队列条）。
     * draining 集合防重入；停止请求只影响当前条（processItem 内部检查并清除），队列保留继续。
     */
    private async drainConversation(convId: string): Promise<void> {
        if (this.draining.has(convId)) return;
        this.draining.add(convId);
        this.updateSendButton();
        try {
            while (true) {
                const item = this.sendQueue.peekFor(convId);
                if (!item) break;
                this.sendQueue.dequeue(convId);
                this.renderQueueBar();
                await this.processItem(item);
            }
        } finally {
            this.draining.delete(convId);
            this.updateSendButton();
            this.renderQueueBar();
        }
    }

    /**
     * 处理一条队列项：真正发送时写入历史并流式。
     * 会话已被删除 → 丢弃该项（不产生消息）。
     * 仅当该项属于当前活动会话时内联渲染流式；否则静默累积（切回该会话时可见完整回复）。
     */
    private async processItem(item: QueueItem): Promise<void> {
        const convId = item.convId;
        const conv = this.manager.getConversation(convId);
        if (!conv) return;

        // 首次对话自动生成 sessionId，后续多轮对话保持上下文连贯
        if (!conv.sessionId) {
            conv.sessionId = this.api.generateId();
        }

        // 真正发送时添加用户消息（进入历史 / 自动生成标题）
        this.manager.addMessage(convId, 'user', item.text);

        // 创建 AI 消息占位，标记为等待回复中
        const aiMsg = this.manager.addMessage(convId, 'assistant', '');
        if (!aiMsg) return;

        this.streamingMsgIds.set(convId, aiMsg.id);

        const isActive = this.manager.getActive()?.id === convId;
        let bubble: HTMLElement | null = null;

        // 流式发送
        let firstChunk = true;
        let thinkingContent = '';
        let textContent = '';
        let parts: MessagePart[] = [];
        let streamingError: string | null = null;
        try {
            // 仅当该项属于当前活动会话时内联渲染（气泡查找在 try 内：失败按错误消息处理，队列继续）
            if (isActive) {
                await this.renderMessages();
                const streamingBubble = this.messageContainer.querySelector(
                    `.buddybridge-message-assistant:last-child .buddybridge-bubble`
                );
                if (!(streamingBubble instanceof HTMLElement)) {
                    throw new Error('找不到 Assistant 消息气泡');
                }
                bubble = streamingBubble;
            }

            // 上下文在入队时已随项快照（当时的笔记 + 会话内去重）；CodeBuddy 内置斜杠命令
            // 原样透传、不注入上下文（CLI 自处理）；/wiki-* 是插件自定义命令，须走
            // buildContextText 注入 LLM Wiki 规则，模型才知道语义。注入文本不进对话历史，聊天仍显示原文。
            const isWikiCmd = /^\/wiki-(init|ingest|query|lint)\b/.test(item.text.trim());
            const base = item.text.startsWith('/') && !isWikiCmd
                ? item.text
                : await this.buildContextText(convId, item.text, item.notePath);
            // 分支会话：首条发送时前置注入截至分叉点的对话转写（一次性），让新 session 了解此前对话
            const transcript = this.forkTranscripts.get(convId);
            if (transcript) {
                this.forkTranscripts.delete(convId);
            }
            // Windows cmd 传输层在第一个换行处截断命令行参数：多行注入文本（分支转写 /
            // 当前笔记 / 问题正文）发送前须把换行编码为 U+2028 行分隔符（见
            // context.ts encodeLineSeparators），否则 CLI 只收到第一行，内容确实传不过去。
            const contextText = encodeLineSeparators(transcript ? `${transcript}\n\n${base}` : base);

            for await (const chunk of this.api.sendMessage(conv.sessionId, contextText, this.vaultPath)) {
                // 停止即时生效：点停止后不再渲染后续缓冲 chunk（仅当前会话，队列保留，下一条继续）
                if (this.stopRequests.has(convId)) break;

                // 仅在尚未产出任何真实内容时，过滤 CLI 启动横幅；
                // 整行开头匹配 + 已产出正文后不再过滤，避免误吞回复正文中的关键词
                const hasRealContent = textContent.length > 0 || thinkingContent.length > 0 || parts.length > 0;
                if (chunk.type === 'text' && !hasRealContent && isStartupBanner(chunk.content)) {
                    continue;
                }

                // P2.5 上下文用量：assistant 信封携带本轮 message.usage（input/output tokens），
                // 实时刷新用量条（仅有 usage 的占位 chunk 也触发，见 parseStreamLine）
                if (chunk.usage) {
                    this.currentUsage = chunk.usage;
                    this.renderUsageBar();
                }

                if (firstChunk) {
                    firstChunk = false;
                    // 移除思考指示器（仅内联渲染时）
                    if (isActive && bubble) {
                        const thinking = bubble.querySelector('.buddybridge-thinking');
                        if (thinking instanceof HTMLElement) {
                            thinking.addClass('buddybridge-thinking-fadeout');
                            await new Promise(r => window.setTimeout(r, 200));
                            thinking.remove();
                        }
                    }
                }

                if (chunk.type === 'thinking') {
                    thinkingContent += chunk.content;
                    // 更新持久化 parts（思考合并为单个部分，内容流式追加）
                    const lastPart = parts[parts.length - 1];
                    if (lastPart && lastPart.kind === 'thinking') {
                        lastPart.content = thinkingContent;
                    } else {
                        parts.push({ kind: 'thinking', content: thinkingContent });
                    }
                    this.manager.updateMessageParts(convId, aiMsg.id, parts, true);
                    if (isActive && bubble) {
                        this.renderThinkingBlock(bubble, thinkingContent, t('thinking.inline'));
                    }
                } else if (chunk.type === 'tool') {
                    parts.push({ kind: 'tool', name: chunk.toolName || '', detail: chunk.toolDetail || '' });
                    this.manager.updateMessageParts(convId, aiMsg.id, parts, true);
                    if (isActive && bubble) {
                        const toolsBlock = this.renderToolsBlock(bubble);
                        this.appendToolRow(toolsBlock, chunk.toolName || '', chunk.toolDetail || '');
                    }
                } else if (chunk.type === 'done' && chunk.acpSessionId) {
                    // P1 ACP 写回：session/new 返回的真实 UUID → Conversation.sessionId（持久化），
                    // 后续轮次以该 UUID 为 key 续接同一 ACP 会话（--print 模式无 acpSessionId）。
                    if (conv.sessionId !== chunk.acpSessionId) {
                        this.manager.setSessionId(convId, chunk.acpSessionId);
                    }
                } else if (chunk.type === 'text') {
                    // 收到真实文本回复 = CLI 已就绪/登录有效的强信号 → 收起引导条/登录向导
                    if (chunk.content.trim()) {
                        this.api.markSuccessfulTurn();
                        this.hideInitBanner();
                    }
                    textContent += chunk.content;
                    this.manager.updateMessage(convId, aiMsg.id, textContent, true);
                    if (isActive && bubble) {
                        await this.renderMarkdownContent(bubble, textContent);
                    }
                } else if (chunk.type === 'error') {
                    streamingError = chunk.content;
                    this.manager.updateMessage(convId, aiMsg.id, `${t('msg.errorPrefix')}${chunk.content}`, true);
                    new Notice(tF('notice.requestFail', { msg: chunk.content }));
                }
            }

            if (streamingError) {
                // 整轮零输出 + 超时：大概率是旧会话 sessionId 来自其他知识库/已失效
                // （新对话正常、旧对话一直卡 60 秒）。滚动到新 session 并保留近期上下文，
                // 让“重试”不再继续卡死在同一个失效会话上。
                const noOutput = !textContent && !thinkingContent && parts.length === 0;
                if (noOutput && isTimeoutFailureMessage(streamingError)) {
                    this.manager.setSessionId(convId, this.api.generateId());
                    this.preserveRecentContext(convId);
                    new Notice(t('notice.sessionResetTimeout'));
                }
                // P0.3/P0.5：错误卡直接写入内容，并清空可能残留的 parts
                this.manager.updateMessage(convId, aiMsg.id, `${t('msg.errorPrefix')}${streamingError}`);
                this.manager.updateMessageParts(convId, aiMsg.id, undefined, true);
            } else {
                const hasContent = Boolean(textContent || thinkingContent || parts.length > 0);
                const stopped = this.stopRequests.has(convId);
                if (!hasContent) {
                    // 正文只存文本；思考/工具调用已通过 parts 持久化（流式结束后由 parts 重建可折叠块）。
                    // 零输出不是正常回复：写成错误卡（带重试）而不是一句纯文本「无响应」——
                    // 登录过期时 CLI 常「有退出码但无内容」或直接挂起，用户需要知道该重新登录。
                    this.manager.updateMessage(
                        convId,
                        aiMsg.id,
                        stopped ? t('msg.stopped') : `${t('msg.errorPrefix')}${t('msg.noResponse')}`
                    );
                } else if (stopped && textContent) {
                    this.manager.updateMessage(convId, aiMsg.id, textContent + '\n\n' + t('msg.stopped'));
                } else if (isGatewayEmptyStream(textContent, thinkingContent.length, parts.length)) {
                    // 上游网关只回占位 chunk（Empty stream）：整条回复是网关失败而非模型输出，
                    // 该 session 已无法正常产出（反复失败 = 会话在 CLI 侧卡死）。
                    // 显示错误卡 + 滚动会话自愈：下一条（含错误卡「重试」）用新 sessionId 重开，
                    // 并把近期对话作为背景转写注入新会话，避免丢失多轮上下文。
                    this.manager.updateMessage(convId, aiMsg.id, `${t('msg.errorPrefix')}${textContent}`);
                    this.manager.updateMessageParts(convId, aiMsg.id, undefined, true);
                    this.manager.setSessionId(convId, this.api.generateId());
                    this.preserveRecentContext(convId);
                    new Notice(t('notice.gatewayEmpty'));
                } else if (parts.length === 0 && !thinkingContent && isAuthFailureText(textContent)) {
                    // 兜底：CLI 把登录失败当正文吐出（实测 "401 Unauthorized"），而该版本没带
                    // result.is_error 时，不能留成正常回答 → 转错误卡（hint 会引导重新登录）。
                    this.manager.updateMessage(convId, aiMsg.id, `${t('msg.errorPrefix')}${textContent.trim()}`);
                    this.manager.updateMessageParts(convId, aiMsg.id, undefined, true);
                } else {
                    this.manager.updateMessage(convId, aiMsg.id, textContent);
                }
            }

            // 流式结束后从 parts 重建（思考块标签变「已思考」、工具卡保留可折叠）
            if (isActive) {
                await this.renderMessages();
            }
            await this.manager.flush();
        } catch (error: unknown) {
            const message = getErrorMessage(error);
            this.manager.updateMessage(convId, aiMsg.id, `${t('msg.errorPrefix')}${message}`);
            new Notice(tF('notice.requestFail', { msg: message }));
            if (isActive) {
                await this.renderMessages();
            }
        } finally {
            this.streamingMsgIds.delete(convId);
            this.stopRequests.delete(convId);
        }
    }

    /** 渲染队列条：只显示「当前活跃会话」真正等待中的排队项（chip 可 ✕ 删除 / 点击内联编辑）。
     * 正在发送的项已先出队，不在此显示；其他会话的排队项也不在此展示（各会话队列独立）。 */
    private renderQueueBar(): void {
        if (!this.queueBar) return;
        const activeId = this.manager.getActive()?.id ?? null;
        const items = activeId ? this.sendQueue.listFor(activeId) : [];
        if (items.length === 0) {
            this.queueBar.empty();
            this.queueBar.addClass('buddybridge-hidden');
            return;
        }
        this.queueBar.empty();
        this.queueBar.removeClass('buddybridge-hidden');
        for (const item of items) {
            const chip = this.queueBar.createDiv({ cls: 'buddybridge-queue-chip' });
            const body = chip.createSpan({ cls: 'buddybridge-queue-chip-text', text: item.text });
            body.onclick = () => this.editQueueItem(item.id, chip, body);

            const del = chip.createSpan({
                cls: 'buddybridge-queue-chip-del',
                attr: { title: t('queue.delete'), 'aria-label': t('queue.delete'), role: 'button', tabindex: '0' }
            });
            setIcon(del, 'x');
            del.onclick = (e: MouseEvent) => {
                e.stopPropagation();
                this.removeQueueItem(item.id);
            };
            del.onkeydown = (e: KeyboardEvent) => {
                if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault();
                    e.stopPropagation();
                    this.removeQueueItem(item.id);
                }
            };
        }
    }

    private removeQueueItem(id: string): void {
        this.sendQueue.remove(id);
        this.renderQueueBar();
    }

    /** 内联编辑：点击 chip 文本 → 变为输入框；Enter 保存 / Esc 取消 / 失焦保存。 */
    private editQueueItem(id: string, chip: HTMLElement, body: HTMLElement): void {
        let cancelled = false;
        const edit = document.createElement('input');
        edit.addClass('buddybridge-queue-chip-input');
        edit.type = 'text';
        edit.value = body.textContent ?? '';
        edit.addEventListener('keydown', (e: KeyboardEvent) => {
            e.stopPropagation();
            if (e.key === 'Enter') {
                e.preventDefault();
                this.commitQueueEdit(id, edit.value);
            } else if (e.key === 'Escape') {
                cancelled = true;
                this.renderQueueBar();
            }
        });
        edit.addEventListener('blur', () => {
            if (!cancelled) this.commitQueueEdit(id, edit.value);
        });
        chip.replaceChild(edit, body);
        edit.focus();
        edit.select();
    }

    /** 提交队列项编辑：空内容视为删除该条。 */
    private commitQueueEdit(id: string, text: string): void {
        const trimmed = text.trim();
        if (!trimmed) {
            this.sendQueue.remove(id);
        } else {
            this.sendQueue.update(id, trimmed);
        }
        this.renderQueueBar();
    }

    /**
     * 分支 Phase 1：从指定消息「从这里继续新对话」。
     * 新会话复制截至该消息的历史（可见上下文）+ 新 sessionId，受会话上限守卫（决策 5）。
     * 分叉后首条发送时注入对话转写，供新 session 了解此前对话。
     */
    private forkFrom(msg: ChatMessage): void {
        const conv = this.manager.getActive();
        if (!conv) return;
        const idx = conv.messages.findIndex(m => m.id === msg.id);
        if (idx < 0) return;
        // 分叉即新建窗口：达上限时被拦截并提示（守卫内部提示「对话已满」）
        if (this.atConversationLimit()) return;

        const history = conv.messages.slice(0, idx + 1);
        const newConv = this.manager.createConversation(`${conv.title}${t('conv.branchSuffix')}`);
        this.manager.replaceMessages(newConv.id, history);
        this.forkTranscripts.set(newConv.id, this.buildForkTranscript(history));

        this.renderTabs();
        void this.renderMessages();
        this.updateSendButton();
    }

    /** 构建分支注入转写：截至分叉点的对话（角色标注），供新 session 作为背景参考。 */
    private buildForkTranscript(messages: ChatMessage[], label = t('marker.forkTranscript')): string {
        const lines: string[] = [label];
        for (const m of messages) {
            const content = m.content.trim();
            if (!content) continue;
            lines.push(`${m.role === 'user' ? t('role.user') : t('role.assistant')}: ${content}`);
        }
        return lines.join('\n');
    }

    /**
     * 会话滚动后保留近期上下文：把最近若干条用户/助手消息（排除错误卡）作为背景转写注入
     * 新会话首条发送（复用 forkTranscripts 机制，一次性消费，上限 12 条避免再度撑爆上下文）。
     */
    private preserveRecentContext(convId: string): void {
        const conv = this.manager.getConversation(convId);
        if (!conv) return;
        const history = conv.messages.filter(m =>
            m.role === 'user' || (m.role === 'assistant' && !m.content.startsWith('错误:'))
        );
        if (history.length === 0) return;
        this.forkTranscripts.set(
            convId,
            this.buildForkTranscript(
                history.slice(-12),
                t('marker.sessionReset')
            )
        );
    }

    // ==================== P2.4 附加文件（上下文注入扩展） ====================

    /**
     * 附加文件到当前会话（P2.4，public 供 main.ts 右键菜单 / 命令调用）。
     * 校验文件真实存在（TFile）后交给 manager 去重合并；返回实际新增数。
     */
    attachFiles(paths: string[]): number {
        const conv = this.manager.getActive();
        if (!conv) return 0;
        const valid: string[] = [];
        for (const p of paths) {
            const file = this.app.vault.getAbstractFileByPath(p);
            if (file instanceof TFile) {
                valid.push(p);
            } else {
                new Notice(tF('attach.invalid', { path: p }));
            }
        }
        const added = this.manager.attachFiles(conv.id, valid);
        if (added > 0) {
            new Notice(tF('attach.notice', { n: added }));
            this.renderAttachBar();
        }
        return added;
    }

    /** 从当前会话移除一个附加文件（P2.4）。 */
    private detachAttachedFile(path: string): void {
        const conv = this.manager.getActive();
        if (!conv) return;
        if (this.manager.detachFile(conv.id, path)) {
            this.renderAttachBar();
        }
    }

    /**
     * P2.4 渲染当前会话的附加文件 chip 条（顶部，随 renderMessages 刷新）。
     * 无附加文件时隐藏整条；chip 可点击 ✕ 移除。
     */
    private renderAttachBar(): void {
        this.attachBar.empty();
        const conv = this.manager.getActive();
        const files = conv?.attachedFiles ?? [];
        if (files.length === 0) {
            this.attachBar.addClass('buddybridge-hidden');
            return;
        }
        this.attachBar.removeClass('buddybridge-hidden');
        this.attachBar.createSpan({ cls: 'buddybridge-attach-label', text: t('attach.title') });
        for (const p of files) {
            const chip = this.attachBar.createDiv({ cls: 'buddybridge-attach-chip', attr: { title: p } });
            const icon = chip.createSpan({ cls: 'buddybridge-attach-chip-icon' });
            setIcon(icon, 'file-text');
            chip.createSpan({ cls: 'buddybridge-attach-chip-name', text: p.split('/').pop() || p });
            const close = chip.createSpan({
                cls: 'buddybridge-attach-chip-remove',
                attr: { title: t('attach.remove'), 'aria-label': t('attach.remove'), role: 'button', tabindex: '0' }
            });
            setIcon(close, 'x');
            close.onclick = (e: MouseEvent) => {
                e.stopPropagation();
                this.detachAttachedFile(p);
            };
            close.onkeydown = (e: KeyboardEvent) => {
                if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault();
                    this.detachAttachedFile(p);
                }
            };
        }
    }

    /**
     * 把附加文件路径解析为注入块所需数据（P2.4）：
     * - 附加 1 个文件：.md 读全文（≤512KB 上限，超出只给路径避免撑爆上下文）；
     * - 附加多个文件：**只给路径清单，不读全文**——cmd.exe 8191 上限下多篇全文不可扩展，
     *   由模型用 Read 自行读取（路径即范围，buildAttachedFilesText 附逐一阅读指令）；
     * - 非 md / 读取失败 / 文件缺失：同样只给路径（由 CLI 自行读取，缺失时 CLI 侧会明确报错）。
     */
    private async resolveAttachedFiles(paths: string[]): Promise<AttachedFile[]> {
        // 多文件：只注入路径（全文不塞进命令行，交给模型自读）
        if (paths.length > 1) {
            return paths.map((p) => ({ path: p }));
        }
        const p = paths[0];
        if (!p) return [];
        try {
            const isMd = p.toLowerCase().endsWith('.md');
            const stat = await this.app.vault.adapter.stat(p);
            if (isMd && stat && stat.size <= ATTACH_MAX_READ_BYTES) {
                let content = await this.app.vault.adapter.read(p);
                // P2.4 命令行长度保护：整条消息经 cmd.exe 传输，实测 8191 字符硬截断。
                // 单文件全文也按预算截断（保留用户原文），超限追加截断标记让模型去读原文件。
                if (content.length > ATTACH_MAX_FILE_CHARS) {
                    content = content.slice(0, ATTACH_MAX_FILE_CHARS) + tF('attach.truncated');
                    new Notice(t('attach.truncatedNotice'));
                }
                return [{ path: p, content }];
            }
            return [{ path: p }];
        } catch {
            // 文件可能已删除：仍注入路径，让 CLI 侧给出明确报错而非静默
            return [{ path: p }];
        }
    }

    /**
     * 从拖放 DataTransfer 提取 vault 内文件路径（P2.4，best-effort）。
     * 兼容两种来源：Obsidian 文件管理器拖出的 `obsidian://open?file=` URI，
     * 以及系统文件拖入（Electron File.path → 裁剪 vault 根前缀为相对路径）。
     */
    private extractDropPaths(dt: DataTransfer | null): string[] {
        const paths: string[] = [];
        if (!dt) return paths;
        try {
            const uriList = dt.getData('text/uri-list');
            if (uriList) {
                for (const line of uriList.split(/\r?\n/)) {
                    const m = line.trim().match(/^obsidian:\/\/open\?(.*)$/i);
                    if (m) {
                        const file = new URLSearchParams(m[1]).get('file');
                        if (file) paths.push(file);
                    }
                }
            }
        } catch { /* ignore */ }
        if (paths.length === 0) {
            const base = this.vaultPath?.replace(/\\/g, '/');
            if (base) {
                for (const f of Array.from(dt.files ?? [])) {
                    const raw = (f as { path?: string }).path;
                    if (typeof raw === 'string') {
                        const norm = raw.replace(/\\/g, '/');
                        if (norm.startsWith(base)) {
                            paths.push(norm.slice(base.length).replace(/^\//, ''));
                        }
                    }
                }
            }
        }
        return Array.from(new Set(paths));
    }

    /**
     * P2.5 渲染上下文用量条：以最近一轮 inputTokens 为当前上下文占用、contextWindowSize 为分母，
     * 计算百分比并经 --bb-usage-pct 驱动填充宽度；≥80% 预警（橙），≥100% 溢出（红）。
     */
    private renderUsageBar() {
        const windowSize = this.pluginSettings?.contextWindowSize ?? DEFAULT_SETTINGS.contextWindowSize;
        if (windowSize <= 0) {
            this.usageBar.addClass('buddybridge-hidden');
            return;
        }
        const tokens = Math.max(this.currentUsage?.inputTokens ?? 0, 0);
        const pct = usagePercent(tokens, windowSize);
        const level = usageLevel(pct);
        this.usageBar.setCssProps({ '--bb-usage-pct': `${pct}%` });
        this.usageBar.removeClass('buddybridge-usage-warn');
        this.usageBar.removeClass('buddybridge-usage-critical');
        if (level === 'critical') {
            this.usageBar.addClass('buddybridge-usage-critical');
        } else if (level === 'warn') {
            this.usageBar.addClass('buddybridge-usage-warn');
        }
        this.usageLabel.setText(tF('usage.label', {
            tokens: tokens.toLocaleString(),
            window: windowSize.toLocaleString(),
            pct: pct.toFixed(0)
        }));
        this.usageBar.removeClass('buddybridge-hidden');
    }

    private updateCurrentFileBar() {
        if (this.currentFilePath) {
            this.currentFileBar.setText(`📄 ${this.currentFilePath}`);
        } else {
            this.currentFileBar.setText('');
        }
    }

    /** 刷新「当前模型」指示器（v2.6.0，public 供 main.ts 设置保存后调用）。 */
    updateModelBar(): void {
        if (!this.modelBar) return;
        const model = this.pluginSettings?.defaultModel || 'auto';
        void this.renderModelBar(model);
    }

    /** 渲染模型名：auto → 跟随 CLI 默认；具体 id → 目录名 + 免费标注。 */
    private async renderModelBar(model: string): Promise<void> {
        if (model === 'auto') {
            this.modelBar.setText(`🤖 ${t('settings.modelAuto')}`);
            this.modelBar.setAttr('aria-label', t('settings.modelAuto'));
            return;
        }
        if (!this.modelCatalog) {
            const live = normalizeModelCatalog(this.pluginSettings?.modelCatalog ?? []);
            this.modelCatalog = live.length > 0 ? live : await getModelCatalog();
        } else {
            const live = normalizeModelCatalog(this.pluginSettings?.modelCatalog ?? []);
            if (live.length > 0) this.modelCatalog = live;
        }
        const { name, free } = modelDisplayName(model, this.modelCatalog);
        const label = free ? `🤖 ${name} · ${t('settings.modelFree')}` : `🤖 ${name}`;
        this.modelBar.setText(label);
        this.modelBar.setAttr('aria-label', free ? `${name}（${t('settings.modelFree')}）` : name);
    }

    private scrollToBottom() {
        this.messageContainer.scrollTop = this.messageContainer.scrollHeight;
    }
}
