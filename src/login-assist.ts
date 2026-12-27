// ==================== 登录向导辅助（P2 引导式登录 v2） ====================
//
// 背景：CLI 2.187 的 `/login` 只能作为 CLI **界面内**的斜杠命令；作为命令行参数会被当成
// 普通提问发给模型。插件无法自动化 TUI，所以只能尽量把「用户要做的两步」变简单：
//   1. 用解析出来的**完整 CLI 路径**（绝不裸 codebuddy）打开一个终端窗口；
//   2. 自动把 `/login` 放进剪贴板，用户粘贴 + 回车。
//
// 本模块只放纯函数（命令构造 / 引号 / 环境变量处理），便于单测；
// 实际 spawn 终端、写 .command 文件等 IO 在 views/chat.ts。

import * as path from 'path';
import { classifyCliPath, findNodeExecutable, isBareFallback, isWindowsWrapper } from './api';
import { isObject } from './types';

/** GUI 启动的终端通常不继承 shell PATH：这些凭据/配置环境变量会干扰终端登录。 */
export const LOGIN_ENV_KEYS = [
    'CODEBUDDY_API_KEY',
    'CODEBUDDY_AUTH_TOKEN',
    'CODEBUDDY_CONFIG_DIR',
    'WORKBUDDY_CONFIG_DIR',
] as const;

/** 只提示「可能导致登录不生效」的凭据类变量（配置目录另行处理）。 */
const AUTH_OVERRIDE_KEYS = ['CODEBUDDY_API_KEY', 'CODEBUDDY_AUTH_TOKEN'] as const;

export type LaunchPlatform = 'win32' | 'darwin' | 'linux';

export interface CliLaunchCommand {
    /** raw argv（不含 shell 引号），供 spawn 使用 */
    argv: string[];
    /** 展示/复制用的命令字符串（按平台加引号） */
    display: string;
    /** 是否经由 node 启动（裸脚本） */
    viaNode: boolean;
}

/**
 * Windows 路径引号：**只在外面加双引号，不在引号内做 ^ 转义**。
 * cmd 在双引号内对 & | < > ^ 按字面处理；额外 ^ 会进入路径（v2.7.3 的 .cmd 引号坑）。
 */
export function quoteWindowsPath(p: string): string {
    return `"${p}"`;
}

/** POSIX 路径引号：单引号 + 转义内部单引号，空格/括号/&/^/中文全部安全。 */
export function quotePosixPath(p: string): string {
    return `'${p.replace(/'/g, `'\\''`)}'`;
}

function formatArgv(argv: string[], platform: LaunchPlatform): string {
    const quote = platform === 'win32' ? quoteWindowsPath : quotePosixPath;
    return argv.map(quote).join(' ');
}

/**
 * 构造「启动 CLI」的 argv/展示命令，复刻 api.ts 的三分支：
 * - .cmd/.exe/.bat → 直接执行（完整路径，双引号）；
 * - 裸脚本（无扩展名 / .js）→ node + 脚本；
 * - 兜底/非绝对路径 → **拒绝**（GUI 终端没有 shell PATH，裸命令不可靠）。
 * node 也必须是完整路径；`findNodeExecutable()` 返回裸 'node' 时同样拒绝。
 */
export function buildCliLaunchCommand(
    scriptPath: string,
    nodePath?: string,
    platform: LaunchPlatform = process.platform as LaunchPlatform,
): CliLaunchCommand | null {
    const cli = scriptPath.trim();
    if (!cli || isBareFallback(cli)) return null;
    // 控制字符不允许进入 shell/AppleScript 命令（\r\n 可造成命令注入/截断；NUL 非法）
    if (/[\r\n\0]/.test(cli)) return null;

    if (isWindowsWrapper(cli)) {
        const argv = [cli];
        return { argv, display: formatArgv(argv, platform), viaNode: false };
    }

    const node = (nodePath?.trim() || findNodeExecutable() || '').trim();
    if (!node || node === 'node' || isBareFallback(node) || /[\r\n\0]/.test(node)) {
        // GUI 终端缺少 PATH：不接受裸 node
        return null;
    }
    const argv = [node, cli];
    return { argv, display: formatArgv(argv, platform), viaNode: true };
}

/** Windows 终端启动计划：有 Windows Terminal 用 wt，否则 cmd /c start "" cmd /k ... */
export interface WindowsTerminalInvocation {
    file: string;
    args: string[];
    display: string;
}

export function buildWindowsInvocation(
    launch: CliLaunchCommand,
    hasWindowsTerminal: boolean,
): WindowsTerminalInvocation {
    if (hasWindowsTerminal) {
        const args = ['cmd.exe', '/k', ...launch.argv];
        return {
            file: 'wt.exe',
            args,
            display: ['wt.exe', 'cmd.exe', '/k', launch.display].join(' '),
        };
    }
    const args = ['/c', 'start', '', 'cmd.exe', '/k', ...launch.argv];
    return {
        file: 'cmd.exe',
        args,
        // start 的标题参数是空串，join 会丢成双空格；显式写成 ""
        display: `cmd.exe /c start "" cmd.exe /k ${launch.display}`,
    };
}

/** 检测 Windows Terminal 是否存在（注入 exists 便于单测；EXE 是 App Execution Alias）。 */
export function detectWindowsTerminal(
    env: Record<string, string | undefined>,
    exists: (p: string) => boolean,
): boolean {
    const localAppData = env.LOCALAPPDATA;
    if (!localAppData) return false;
    // Windows 路径必须用 win32.join：单测可能跑在 macOS/Linux 上
    return exists(path.win32.join(localAppData, 'Microsoft', 'WindowsApps', 'wt.exe'));
}

/** POSIX（sh）下可直接执行的命令串（含引号）。 */
export function buildPosixCommand(argv: string[]): string {
    return argv.map(quotePosixPath).join(' ');
}

/**
 * Windows 登录启动器（批处理）：打开一个带中文提示的窗口，约 4–5 秒后尝试自动输入
 * `/login` + 回车；若自动化失败，用户仍能看到窗口里的中文说明手动输入。
 *
 * 用批处理文件承载复杂引号（路径空格/括号/&/^/中文），启动行只引用这一个临时文件路径，
 * 避免 `start` 对多层引号的再解析（2.7.3 的 .cmd 坑）。
 */
export function buildWindowsLoginLauncherFile(
    argv: string[],
    windowTitle = 'BuddyBridge Login',
): string {
    // 批处理里 % 会做变量展开：路径里的 % 需写成 %%
    const command = argv.map((p) => quoteWindowsPath(p.replace(/%/g, '%%'))).join(' ');
    // 标题只允许安全字符，避免 batch/PowerShell 注入；同时降低 AppActivate 撞名概率
    const safeTitle = windowTitle.replace(/[^A-Za-z0-9 _-]/g, '').trim() || 'BuddyBridge Login';
    const psTitle = safeTitle.replace(/'/g, "''");
    const sendKeys = [
        'start "" /b powershell -NoProfile -WindowStyle Hidden -Command ',
        // 守护（安全关键）：AppActivate 失败时绝不打字，避免把 /login 发进 Obsidian 笔记。
        // 2-4 次重试（每次 500ms），仍失败直接退出，交给窗口里的中文提示手动输入。
        `"$t='${psTitle}'; $w=New-Object -ComObject WScript.Shell; $ok=$false; `,
        'for($i=0;$i -lt 4 -and -not $ok;$i++){ $ok=$w.AppActivate($t); if(-not $ok){Start-Sleep -Milliseconds 500} }; ',
        'if(-not $ok){exit}; ',
        // 窗口已存在但 CLI 界面可能还在加载：等 4 秒，并在每次打字前重新确认焦点
        'Start-Sleep -Seconds 4; ',
        'if(-not $w.AppActivate($t)){exit}; ',
        "$w.SendKeys('{ENTER}'); ",
        'Start-Sleep -Seconds 1; ',
        'if(-not $w.AppActivate($t)){exit}; ',
        "$w.SendKeys('/login{ENTER}')",
        '"',
    ].join('');
    return [
        '@echo off',
        'chcp 65001 >nul',
        `title ${safeTitle}`,
        'echo.',
        'echo BuddyBridge: 正在打开 CodeBuddy 登录窗口...',
        'echo 4 秒后会自动确认信任提示并输入 /login；如果没自动登录，请手动输入 /login 后回车。',
        'echo 若询问是否信任当前文件夹，直接按回车。',
        'echo.',
        sendKeys,
        command,
        '',
    ].join('\r\n');
}

/**
 * macOS 优先方案：写一个临时 .command 文件再 `open`，不触发「Obsidian 想控制 Terminal」
 * 的自动化（TCC）授权；AppleScript 只作为备选。
 *
 * 重要（中风险 1）：open 启动的 Terminal 继承 launchd 环境，不继承我们 spawn 时传的 env。
 * 因此必须在脚本里**显式 unset** 凭据/配置目录变量，否则用户 shell 里的
 * CODEBUDDY_CONFIG_DIR / CODEBUDDY_API_KEY 会让终端登录失败。
 */
export function buildCommandFileContent(argv: string[], envKeys: readonly string[] = LOGIN_ENV_KEYS): string {
    const unset = envKeys.length > 0 ? `unset ${envKeys.join(' ')}\n` : '';
    const hint = 'echo "BuddyBridge: 正在启动 CodeBuddy。请在界面里输入 /login 并回车；若询问是否信任文件夹，按回车。"\n';
    return `#!/bin/sh\n# BuddyBridge CodeBuddy CLI login\n${unset}${hint}${buildPosixCommand(argv)}\n`;
}

/** macOS 备选方案：AppleScript 让 Terminal 执行命令（会触发 TCC 自动化授权）。 */
export function buildAppleScript(argv: string[], envKeys: readonly string[] = LOGIN_ENV_KEYS): string {
    const prefix = envKeys.length > 0 ? `unset ${envKeys.join(' ')}; ` : '';
    const command = (prefix + buildPosixCommand(argv))
        .replace(/\\/g, '\\\\')
        .replace(/"/g, '\\"');
    return `tell application "Terminal"\n  do script "${command}"\n  activate\nend tell`;
}

/**
 * 检测会覆盖终端登录的环境变量：
 * - 进程环境 / settings.json env 里的 CODEBUDDY_API_KEY / CODEBUDDY_AUTH_TOKEN；
 * - CODEBUDDY_CONFIG_DIR / WORKBUDDY_CONFIG_DIR 指向 .workbuddy（会读错登录目录，
 *   中风险 2：之前漏了这条）。
 * 返回给用户看的变量名列表（settings.json 的会标注来源）。
 */
export function findLoginEnvOverrides(env: Record<string, string | undefined>, cliSettings: unknown): string[] {
    const found: string[] = [];
    for (const key of AUTH_OVERRIDE_KEYS) {
        if (env[key]) found.push(key);
    }
    const processConfigDir = env.CODEBUDDY_CONFIG_DIR || env.WORKBUDDY_CONFIG_DIR;
    if (isWorkbuddyConfigDir(processConfigDir)) {
        found.push('CODEBUDDY_CONFIG_DIR（指向 .workbuddy）');
    }

    const settingsEnv = isObject(cliSettings) && isObject(cliSettings.env) ? cliSettings.env : null;
    if (settingsEnv) {
        for (const key of AUTH_OVERRIDE_KEYS) {
            const value = settingsEnv[key];
            if (typeof value === 'string' && value.trim().length > 0) {
                found.push(`${key}（settings.json）`);
            }
        }
        const settingsConfigDir = getStringFromRecord(settingsEnv, 'CODEBUDDY_CONFIG_DIR')
            || getStringFromRecord(settingsEnv, 'WORKBUDDY_CONFIG_DIR');
        if (isWorkbuddyConfigDir(settingsConfigDir)) {
            found.push('CODEBUDDY_CONFIG_DIR（settings.json，指向 .workbuddy）');
        }
    }
    return found;
}

/** 配置目录是否指向 WorkBuddy 的私有目录（CLI 会读错登录态）。 */
export function isWorkbuddyConfigDir(dir: string | undefined): boolean {
    if (!dir) return false;
    return /(?:^|[\\/])\.workbuddy(?:[\\/]|$)/i.test(dir);
}

function getStringFromRecord(record: Record<string, unknown>, key: string): string | undefined {
    const value = record[key];
    return typeof value === 'string' && value.trim().length > 0 ? value : undefined;
}

/**
 * 为「登录终端」剥离凭据/配置目录环境变量：
 * - API Key/Auth Token 会让 CLI 不走交互登录；
 * - CODEBUDDY_CONFIG_DIR 会读错登录目录（WorkBuddy 注入的典型坑）。
 * 只影响本次 spawn 的终端，不改用户系统环境。
 */
export function stripLoginEnv(env: Record<string, string | undefined>): Record<string, string | undefined> {
    const copy: Record<string, string | undefined> = { ...env };
    for (const key of LOGIN_ENV_KEYS) {
        delete copy[key];
    }
    return copy;
}

/** 内置 lite CLI 没有可用的登录入口：不显示登录向导，走「安装官方 CLI」引导。 */
export function isBundledCli(scriptPath: string): boolean {
    return classifyCliPath(scriptPath) === 'bundled';
}

/** 展示用：终端启动命令（未解析出完整路径时的回退文案）。 */
export function fallbackLaunchDisplay(scriptPath: string): string {
    return scriptPath ? scriptPath : 'codebuddy';
}