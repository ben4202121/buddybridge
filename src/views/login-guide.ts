// ==================== 登录向导（P2 引导式登录 v2 的 UI）====================
//
// 目标：普通用户不需要知道「终端」「斜杠命令」是什么。
// 3 步：① 打开登录窗口（插件用完整路径启动 CLI）→ ② 粘贴 /login 回车 →
//      ③ 浏览器授权完成后检测（读 CLI 日志 userId changed）。
//
// 约束（开发侧 7 条）：
// - 内置 lite CLI 不显示向导（调用方先判 isBundledCli）；
// - 打开窗口失败时回退「复制启动命令」；
// - 第二步写明：信任文件夹按回车、浏览器 5 分钟、不要关窗口；
// - 环境里的 CODEBUDDY_API_KEY / AUTH_TOKEN 会覆盖登录 → 顶部警告。

import { App, Modal, Notice } from 'obsidian';
import { t, tF } from '../i18n';

export interface LoginGuideOptions {
    /** 展示用启动命令（完整路径，可能为 node + 脚本两段） */
    commandDisplay: string;
    /** 会覆盖终端登录的环境凭据（空数组则隐藏警告） */
    authEnvOverrides: string[];
    /** 打开系统终端并运行 CLI；失败给出 message 供回退提示 */
    onLaunch: () => Promise<{ ok: boolean; message?: string }>;
    /** 检测登录是否成功（读 CLI 日志）；成功后调用方负责收横幅/销毁旧 ACP */
    /** 检测登录是否成功；auto=true 表示 5 秒轮询（只在有新登录标记时探测，避免频繁请求） */
    onDetect: (auto: boolean) => Promise<boolean>;
    /** 复制文本到剪贴板 */
    onCopy: (text: string) => Promise<void>;
}

export class LoginGuideModal extends Modal {
    private options: LoginGuideOptions;
    private pollTimer: number | null = null;
    private statusEl: HTMLElement | null = null;
    private launchBtn: HTMLButtonElement | null = null;
    private launched = false;

    constructor(app: App, options: LoginGuideOptions) {
        super(app);
        this.options = options;
    }

    onOpen(): void {
        const { contentEl, titleEl } = this;
        titleEl.setText(t('loginGuide.title'));
        contentEl.addClass('buddybridge-login-guide');

        contentEl.createEl('p', { text: t('loginGuide.intro') });

        if (this.options.authEnvOverrides.length > 0) {
            const warn = contentEl.createDiv({ cls: 'buddybridge-login-guide-warn' });
            warn.setText(tF('loginGuide.envWarn', { keys: this.options.authEnvOverrides.join('、') }));
        }

        // ① 打开窗口
        const s1 = contentEl.createDiv({ cls: 'buddybridge-login-guide-step' });
        s1.createDiv({ cls: 'buddybridge-login-guide-step-title', text: t('loginGuide.step1Title') });
        this.launchBtn = s1.createEl('button', { text: t('loginGuide.openBtn'), cls: 'mod-cta' });
        this.launchBtn.onclick = () => { void this.handleLaunch(); };

        // 启动命令（备用/可复制）；未解析出完整路径时不显示一段跑不起来的命令
        if (this.options.commandDisplay) {
            const cmdLabel = contentEl.createDiv({ cls: 'buddybridge-login-guide-label', text: t('loginGuide.commandLabel') });
            cmdLabel.addClass('buddybridge-login-guide-muted');
            contentEl.createEl('code', {
                cls: 'buddybridge-login-guide-command',
                text: this.options.commandDisplay,
            });
            const copyCmdBtn = contentEl.createEl('button', { text: t('loginGuide.copyCommandBtn') });
            copyCmdBtn.onclick = () => { void this.handleCopy(this.options.commandDisplay, t('loginGuide.commandCopied')); };
        } else {
            contentEl.createEl('p', { cls: 'buddybridge-login-guide-muted', text: t('loginGuide.noLaunch') });
        }

        // ② 输入 /login
        const s2 = contentEl.createDiv({ cls: 'buddybridge-login-guide-step' });
        s2.createDiv({ cls: 'buddybridge-login-guide-step-title', text: t('loginGuide.step2Title') });
        s2.createEl('p', { cls: 'buddybridge-login-guide-muted', text: t('loginGuide.step2Detail') });
        const copyLoginBtn = s2.createEl('button', { text: t('loginGuide.copyLoginBtn'), cls: 'mod-cta' });
        copyLoginBtn.onclick = () => { void this.handleCopy('/login', t('loginGuide.loginCopied')); };

        // ③ 检测
        const s3 = contentEl.createDiv({ cls: 'buddybridge-login-guide-step' });
        s3.createDiv({ cls: 'buddybridge-login-guide-step-title', text: t('loginGuide.step3Title') });
        const detectBtn = s3.createEl('button', { text: t('loginGuide.detectBtn'), cls: 'mod-cta' });
        detectBtn.onclick = () => { void this.handleDetect(); };
        this.statusEl = s3.createDiv({ cls: 'buddybridge-login-guide-status' });

        // 自动轮询：登录成功后自动关闭（每 5s 只读日志，不 spawn）
        this.pollTimer = window.setInterval(() => { void this.pollDetect(); }, 5000);
    }

    onClose(): void {
        if (this.pollTimer !== null) {
            window.clearInterval(this.pollTimer);
            this.pollTimer = null;
        }
        this.contentEl.empty();
    }

    private async handleLaunch(): Promise<void> {
        if (this.launchBtn) this.launchBtn.disabled = true;
        try {
            const res = await this.options.onLaunch();
            if (res.ok) {
                this.launched = true;
                // 「复制 /login 失败」不能误报成「打不开窗口」：窗口已经开了，单独提示
                try {
                    await this.options.onCopy('/login');
                    new Notice(t('loginGuide.openOk'));
                } catch (e) {
                    console.error('[BB] 复制 /login 失败:', e);
                    new Notice(t('loginGuide.openOkCopyFail'));
                }
                this.setStatus(t('loginGuide.waiting'));
                return;
            }
            new Notice(tF('loginGuide.openFail', { msg: res.message ?? '' }));
            if (this.options.commandDisplay) {
                await this.options.onCopy(this.options.commandDisplay);
            }
            this.setStatus(tF('loginGuide.openFail', { msg: res.message ?? '' }));
        } catch (e) {
            new Notice(tF('loginGuide.openFail', { msg: String(e) }));
        } finally {
            if (this.launchBtn) this.launchBtn.disabled = false;
        }
    }

    private async handleCopy(text: string, okMessage: string): Promise<void> {
        try {
            await this.options.onCopy(text);
            new Notice(okMessage);
        } catch (e) {
            console.error('[BB] 复制失败:', e);
            new Notice(t('init.copyFail'));
        }
    }

    private async handleDetect(): Promise<void> {
        try {
            const ok = await this.options.onDetect(false);
            if (ok) {
                this.succeed();
            } else {
                this.setStatus(t('loginGuide.notDetected'));
                new Notice(t('loginGuide.notDetected'));
            }
        } catch (e) {
            this.setStatus(String(e));
        }
    }

    private async pollDetect(): Promise<void> {
        try {
            if (await this.options.onDetect(true)) {
                this.succeed();
            }
        } catch {
            /* 轮询失败静默，用户可手动点检测 */
        }
    }

    private succeed(): void {
        new Notice(t('loginGuide.detected'));
        this.close();
    }

    private setStatus(text: string): void {
        if (this.statusEl) this.statusEl.setText(text);
    }
}