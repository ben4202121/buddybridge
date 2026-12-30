import { Menu, Notice, Plugin, TFile } from 'obsidian';
import { BuddyBridgeAPI } from './api';
import { BuddyBridgeChatView, VIEW_TYPE_CHAT } from './views/chat';
import { migrateSettings, normalizePersistedData, getErrorMessage, type BuddyBridgeSettings, type PersistedData } from './types';
import { normalizeModelCatalog, type ModelInfo } from './models';
import { BuddyBridgeSettingTab } from './settings/tab';
import { buildExportPayload, serializeExport, parseExport, downloadJSONFile, pickAndReadJSONFile, type BuddyBridgeExport } from './io';
import { ConfirmModal } from './settings/confirm';
import { t, tF } from './i18n';

export default class BuddyBridgePlugin extends Plugin {
    settings: BuddyBridgeSettings;
    api: BuddyBridgeAPI;
    chatView: BuddyBridgeChatView | null = null;
    settingTab: BuddyBridgeSettingTab | null = null;

    async onload() {
        try {
            await this.loadSettings();

            this.api = new BuddyBridgeAPI();
            this.api.setCodebuddyPath(this.settings.codebuddyPath);
            this.api.setNodePath(this.settings.nodePath);
            this.api.setTimeoutMs(this.settings.timeoutSeconds * 1000);
            this.api.setTransportMode(this.settings.transportMode);
            this.api.setAcpPermissionMode(this.settings.acpPermissionMode);
            this.api.setAcpModel(this.settings.defaultModel);

            // P4：ACP 握手/配置更新带回实时模型目录 → 持久化 + 刷新 UI
            this.api.onModelCatalog = (models) => {
                void this.applyModelCatalog(models);
            };

            // 2.9.3：终止维护提示（未点过「知道了」时，启动即提示一次）
            if (!this.settings.deprecationNoticeDismissed) {
                new Notice(`${t('deprecation.bannerTitle')} — ${t('deprecation.bannerBody')}`, 8000);
            }

            // 注册聊天视图
            this.registerView(
                VIEW_TYPE_CHAT,
                (leaf) => {
                    const view = new BuddyBridgeChatView(
                        leaf,
                        this.api,
                        async () => {
                            const data = normalizePersistedData(await this.loadData());
                            return data.conversations || [];
                        },
                        async () => {
                            this.settings.deprecationNoticeDismissed = true;
                            await this.saveSettings();
                        },
                    );
                    this.chatView = view;

                    // 持久化回调
                    view.getManager().setPersistCallback(async (conversations) => {
                        const data = normalizePersistedData(await this.loadData());
                        data.conversations = conversations;
                        await this.saveData(data);
                    });

                    return view;
                }
            );

            // Ribbon 按钮
            this.addRibbonIcon('bot', 'BuddyBridge 聊天', async () => {
                await this.activateView();
            });

            // 命令面板
            this.addCommand({
                id: 'open-chat',
                name: '打开聊天面板',
                callback: async () => {
                    await this.activateView();
                }
            });

            // P2.4 命令：附加当前笔记到当前会话
            this.addCommand({
                id: 'attach-current-note',
                name: t('cmd.attachCurrentNote'),
                callback: async () => {
                    const file = this.app.workspace.getActiveFile();
                    if (file) {
                        await this.attachToChat([file.path]);
                    } else {
                        new Notice(t('attach.noActiveNote'));
                    }
                }
            });

            // P2.4 右键菜单：笔记文件 → 附加到 BuddyBridge 会话
            this.registerEvent(
                this.app.workspace.on('file-menu', (menu: Menu, file) => {
                    if (!(file instanceof TFile)) return;
                    menu.addItem((item) => {
                        item
                            .setTitle(tF('attach.menu'))
                            .setIcon('paperclip')
                            .onClick(() => void this.attachToChat([file.path]));
                    });
                })
            );

            this.settingTab = new BuddyBridgeSettingTab(this.app, this);
            this.addSettingTab(this.settingTab);
            this.applyPrimaryColor();
            this.applyFontSize();
        } catch (e) {
            console.error('[BB] 插件加载失败:', e);
            new Notice('BuddyBridge 加载失败，请查看 Console');
        }
    }

    onunload() {
        this.api.onModelCatalog = null;
        this.api.cancel();
        this.api.disposeAcp();
    }

    /**
     * P4：收到实时模型目录 → 归一化、去重后持久化，并刷新已打开的聊天模型条/设置页。
     * 由 ACP session/new 与 config_option_update 触发；config 更新可能频繁，故先比较再写盘。
     */
    async applyModelCatalog(models: ModelInfo[]): Promise<void> {
        const normalized = normalizeModelCatalog(models);
        if (normalized.length === 0) return;
        // 顺序变化（CLI 返回顺序不稳定）不算目录更新，避免重复写盘
        const signature = (list: ModelInfo[]) =>
            JSON.stringify([...list].sort((a, b) => a.id.localeCompare(b.id)));
        if (signature(normalized) === signature(this.settings.modelCatalog)) return;
        this.settings.modelCatalog = normalized;
        this.settings.modelCatalogUpdatedAt = Date.now();
        try {
            const data = normalizePersistedData(await this.loadData());
            data.settings = this.settings;
            await this.saveData(data);
        } catch (e) {
            console.error('[BB] 保存模型目录失败:', e);
            return;
        }
        try {
            this.chatView?.updateModelBar();
        } catch (e) {
            console.error('[BB] 刷新模型指示器失败:', e);
        }
        // 不再自动 display() 设置页：整页重渲染会打断用户正在编辑的设置。
        // 设置页手动「刷新模型列表」按钮会在完成后自行 display()。
    }

    /** P4：拉取实时模型目录（只握手 + session/new，不耗模型额度），供设置页刷新/聊天页懒加载。 */
    async refreshModelCatalog(force = false): Promise<ModelInfo[] | null> {
        const vaultPath = (this.app.vault.adapter as { basePath?: string }).basePath;
        const models = await this.api.refreshModelCatalog(vaultPath, force);
        if (models && models.length > 0) {
            await this.applyModelCatalog(models);
            return models;
        }
        return null;
    }

    async activateView() {
        try {
            const { workspace } = this.app;
            let leaf = workspace.getLeavesOfType(VIEW_TYPE_CHAT)[0];

            if (!leaf) {
                // ensureSideLeaf（Obsidian 1.7.2+，与 minAppVersion 一致）：
                // 以「右侧栏标签页」方式创建（split:false），避免在右侧栏里生成上下分栏、
                // 只占右下角（用户需要手动拖到顶部）。失败再回退旧逻辑。
                try {
                    leaf = await workspace.ensureSideLeaf(VIEW_TYPE_CHAT, 'right', {
                        active: true,
                        split: false,
                        reveal: true,
                    });
                } catch (e) {
                    console.error('[BB] ensureSideLeaf 失败，回退 getRightLeaf:', e);
                }

                if (!leaf) {
                    // 回退：旧版本/异常环境
                    leaf = workspace.getRightLeaf(true);
                    if (!leaf) {
                        leaf = workspace.getLeaf(true);
                    }
                    if (leaf) {
                        await leaf.setViewState({ type: VIEW_TYPE_CHAT, active: true });
                    }
                }
            }

            if (leaf) {
                await workspace.revealLeaf(leaf);
                workspace.setActiveLeaf(leaf, { focus: true });
            } else {
                new Notice('BuddyBridge：无法创建聊天面板');
            }
        } catch (e) {
            console.error('[BB] 打开聊天面板失败:', e);
            new Notice('BuddyBridge：打开面板失败，请查看 Console');
        }
    }

    /** P2.4 附加文件到当前聊天会话（右键菜单 / 命令共用）：面板未打开时先激活。 */
    private async attachToChat(paths: string[]): Promise<void> {
        if (!this.chatView) {
            await this.activateView();
        }
        if (!this.chatView) {
            new Notice('BuddyBridge：请先打开聊天面板');
            return;
        }
        this.chatView.attachFiles(paths);
    }

    async loadSettings() {
        const data = normalizePersistedData(await this.loadData());
        this.settings = migrateSettings(data.settings);
    }

    async saveSettings() {
        const existingData = normalizePersistedData(await this.loadData());
        const merged: PersistedData = { ...existingData, settings: this.settings };
        await this.saveData(merged);
        this.api.setCodebuddyPath(this.settings.codebuddyPath);
        this.api.setNodePath(this.settings.nodePath);
        this.api.setTimeoutMs(this.settings.timeoutSeconds * 1000);
        this.api.setTransportMode(this.settings.transportMode);
        this.api.setAcpPermissionMode(this.settings.acpPermissionMode);
        this.api.setAcpModel(this.settings.defaultModel);
        // 同步已打开的聊天面板（如最大对话数等即时生效的设置）
        if (this.chatView) {
            this.chatView.getManager().setMaxConversations(this.settings.maxConversations);
            this.chatView.updateModelBar();
        }
        this.applyPrimaryColor();
        this.applyFontSize();
    }

    // ==================== 导出 / 导入（P2.6）====================

    /** 导出设置 + 聊天记录为带版本号的 JSON 文件。 */
    async exportData(): Promise<void> {
        try {
            const data = normalizePersistedData(await this.loadData());
            const payload = buildExportPayload(data.settings ?? {}, data.conversations ?? []);
            const json = serializeExport(payload);
            const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
            downloadJSONFile(`buddybridge-backup-${stamp}.json`, json);
            new Notice('已导出设置与聊天记录');
        } catch (e) {
            console.error('[BB] 导出失败:', e);
            new Notice(`导出失败：${getErrorMessage(e)}`);
        }
    }

    /** 弹出文件选择框 → 解析校验 → 二次确认后导入。 */
    async importDataFromFile(): Promise<void> {
        try {
            const json = await pickAndReadJSONFile();
            if (!json) return;
            const payload = parseExport(json);
            if (!payload) {
                new Notice('导入失败：文件格式不正确，或导出版本与本插件不兼容');
                return;
            }
            new ConfirmModal(
                this.app,
                `导入将覆盖当前设置与 ${payload.conversations.length} 条聊天记录，是否继续？`,
                async () => {
                    await this.importData(payload);
                    new Notice('导入成功');
                }
            ).open();
        } catch (e) {
            console.error('[BB] 导入失败:', e);
            new Notice(`导入失败：${getErrorMessage(e)}`);
        }
    }

    /** 应用已校验的导出数据：覆盖设置与聊天记录，并刷新 API 与聊天视图。 */
    async importData(payload: BuddyBridgeExport): Promise<void> {
        const data = normalizePersistedData(await this.loadData());
        data.settings = payload.settings;
        data.conversations = payload.conversations;
        await this.saveData(data);

        this.settings = migrateSettings(payload.settings);
        this.api.setCodebuddyPath(this.settings.codebuddyPath);
        this.api.setNodePath(this.settings.nodePath);
        this.api.setTimeoutMs(this.settings.timeoutSeconds * 1000);
        this.api.setTransportMode(this.settings.transportMode);
        this.api.setAcpPermissionMode(this.settings.acpPermissionMode);
        this.api.setAcpModel(this.settings.defaultModel);
        this.applyPrimaryColor();
        this.applyFontSize();

        if (this.chatView) {
            await this.chatView.loadConversations(payload.conversations);
        }
    }

    applyPrimaryColor() {
        try {
            // setCssProps 的 key 原样透传（不自动补 --），CSS 变量必须带前缀
            const value = this.settings.primaryColor || 'var(--interactive-accent)';
            const containers = document.querySelectorAll('.buddybridge-chat-container');
            containers.forEach((container) => {
                if (container instanceof HTMLElement) {
                    container.setCssProps({ '--buddybridge-primary': value });
                }
            });
        } catch (e) {
            console.error('[BB] 应用主色调失败:', e);
        }
    }

    /** 应用聊天区字体大小（气泡 + Markdown 内容 + 输入框，经 --buddybridge-font-size 变量）。 */
    applyFontSize() {
        try {
            const value = `${this.settings.fontSize}px`;
            const containers = document.querySelectorAll('.buddybridge-chat-container');
            containers.forEach((container) => {
                if (container instanceof HTMLElement) {
                    container.setCssProps({ '--buddybridge-font-size': value });
                }
            });
        } catch (e) {
            console.error('[BB] 应用字体大小失败:', e);
        }
    }
}
