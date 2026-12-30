import { spawn, type SpawnOptions } from 'child_process';
import * as path from 'path';
import * as fs from 'fs';
import { getErrorMessage, getNumber, getString, isObject } from './types';
import { AcpSessionManager } from './acp/manager';
import type { AcpPermissionRequest, AcpPermissionResponder } from './acp/transport';
import { isAuthFailureMessage, isAuthFailureText } from './chat/auth';
import { isDiscontinuedTransport, DISCONTINUED_MESSAGE } from './lifecycle';
import type { ModelInfo } from './models';

const TIMEOUT = 60_000; // 60 秒空闲超时：连续无输出即判卡死（v2.7.1 由固定总超时改为空闲超时）

/** 模型目录刷新失败后的冷却时间（避免每次打开面板都重试 spawn CLI）。 */
export const CATALOG_REFRESH_COOLDOWN_MS = 5 * 60 * 1000;

/**
 * 终止 CLI 进程（含子进程树）。Windows 上 spawn .cmd/.exe wrapper 时 proc.kill() 只杀 shell，
 * 真正的 codebuddy 子进程仍存活（= 幽灵进程，前端报错后仍在后台继续执行），故用 taskkill /T /F 杀整棵树。
 */
export function killProcTree(proc: ReturnType<typeof spawn>): void {
    try {
        if (process.platform === 'win32' && proc.pid) {
            spawn('taskkill', ['/pid', String(proc.pid), '/T', '/F']);
            return;
        }
        // POSIX（macOS/Linux）：CLI 以 detached 启动、自成进程组（pgid = pid），向 -pid 发
        // SIGKILL 杀整组，避免 proc.kill() 只杀主进程、遗留子进程继续后台执行（幽灵进程）。
        const pid = proc.pid;
        if (pid) {
            try {
                process.kill(-pid, 'SIGKILL');
                return;
            } catch { /* 组信号失败（进程已退/无权限），回退直杀 */ }
        }
        proc.kill();
    } catch (e) {
        console.error('[BB] 终止进程失败:', e);
    }
}

// ===== 流式事件类型 =====

export interface UsageInfo {
    inputTokens: number;
    outputTokens: number;
}

export interface StreamChunk {
    type: 'thinking' | 'text' | 'tool' | 'error' | 'done';
    content: string;
    toolName?: string;
    toolDetail?: string;
    /** 该轮 token 用量（来自 assistant 信封 message.usage，P2.5 上下文用量显示） */
    usage?: UsageInfo;
    /** ACP：done chunk 携带 session/new 返回的真实 UUID，供 chat 写回 Conversation.sessionId（持久化）；--print 模式无此字段 */
    acpSessionId?: string;
}

interface MessageBlock {
    type: 'thinking' | 'text' | 'tool_call';
    thinking?: string;
    text?: string;
    name?: string;
    input?: unknown;
}

interface StreamEvent {
    type: string;
    /** system 事件的子类型（如 'init' / 'status' / 'error'） */
    subtype?: string;
    /** result 事件是否失败（登录过期时 result.is_error=true，且退出码仍为 0） */
    isError?: boolean;
    /** result 事件的错误明细（errors[0] 为可读信息） */
    errors?: string[];
    thinking?: string;
    text?: string;
    name?: string;
    input?: unknown;
    result?: string;
    error?: string;
    message?: string;
    content?: string;
}

// ===== Node.js 可执行文件查找 =====

const NODE_EXECUTABLE = process.platform === 'win32' ? 'node.exe' : 'node';

export function findNodeExecutable(): string | null {
    const home = process.env.HOME || process.env.USERPROFILE || '';
    const nodeDirs: string[] = [];

    if (process.platform === 'win32') {
        nodeDirs.push(path.dirname(process.execPath));
        const appData = process.env.APPDATA || (home ? path.join(home, 'AppData', 'Roaming') : '');
        if (appData) {
            nodeDirs.push(appData);
            nodeDirs.push(path.join(appData, 'npm'));
        }
        const programFiles = process.env.ProgramFiles || 'C:\\Program Files';
        const programFilesX86 = process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';
        const localAppData = process.env.LOCALAPPDATA || (home ? path.join(home, 'AppData', 'Local') : '');
        nodeDirs.push(
            path.join(programFiles, 'nodejs'),
            path.join(programFilesX86, 'nodejs'),
        );
        if (localAppData) {
            nodeDirs.push(path.join(localAppData, 'Programs', 'nodejs'));
        }
        const nvmSymlink = process.env.NVM_SYMLINK;
        if (nvmSymlink) {
            nodeDirs.push(nvmSymlink);
        }

        // Managed WorkBuddy Node.js (scan version directories)
        if (home) {
            const wbNodeVersionsDir = path.join(home, '.workbuddy', 'binaries', 'node', 'versions');
            try {
                const versions = fs.readdirSync(wbNodeVersionsDir);
                for (const v of versions) {
                    nodeDirs.push(path.join(wbNodeVersionsDir, v));
                }
            } catch { /* ignore missing directory */ }
        }

        // Scan common drive letters for nodejs (handles non-C: installs)
        for (const drive of ['C:', 'D:', 'E:']) {
            if (drive + '\\' !== path.parse(programFiles).root.toUpperCase()) {
                nodeDirs.push(path.join(drive + '\\Program Files', 'nodejs'));
            }
        }
    } else {
        nodeDirs.push(
            path.join(home, '.local', 'bin'),
            path.join(home, '.npm-global', 'bin'),
            path.join(home, '.volta', 'bin'),
        );
        const nvmBin = process.env.NVM_BIN;
        if (nvmBin) {
            nodeDirs.push(nvmBin);
        }

        // WorkBuddy 自带 Node（macOS 布局：versions/<ver>/bin/node，与 Windows 同根目录）。
        // 放在系统目录之前：它是 WorkBuddy 验证过 ≥18 的同款运行时，且不依赖 PATH。
        if (home) {
            const wbNodeVersionsDir = path.join(home, '.workbuddy', 'binaries', 'node', 'versions');
            try {
                const versions = fs.readdirSync(wbNodeVersionsDir);
                for (const v of versions) {
                    nodeDirs.push(path.join(wbNodeVersionsDir, v, 'bin'));
                }
            } catch { /* ignore missing directory */ }
        }

        // 直接检查常见 node 安装目录（原来误写成 <dir>/codebuddy/node，形同没查）
        nodeDirs.push('/usr/local/bin', '/opt/homebrew/bin');
    }

    for (const dir of nodeDirs) {
        if (!dir) continue;
        try {
            const nodePath = path.join(dir, NODE_EXECUTABLE);
            if (fs.existsSync(nodePath) && fs.statSync(nodePath).isFile()) {
                console.log('[BB] found node at:', nodePath);
                return nodePath;
            }
        } catch { /* ignore inaccessible path */ }
    }

    console.log("[BB] WARNING: node not found in any search path, falling back to 'node'");
    return 'node';
}

// ===== CodeBuddy CLI 路径查找 =====

export type CliKind = 'official' | 'bundled' | 'unknown';

/**
 * 仅凭路径形态判断 CLI 来源（不读配置、不 spawn）：P1 的候选排序与错误文案用。
 * - official：官方独立 CLI（npm 全局 / ~/.codebuddy-cli / Homebrew / 常见 bin）
 * - bundled：WorkBuddy 安装包内置的 lite CLI（resources/app.asar.unpacked/cli/bin）
 * - unknown：用户自定义路径等无法判断的情况
 */
export function classifyCliPath(cliPath: string): CliKind {
    if (!cliPath || cliPath === 'codebuddy') return 'unknown';
    const p = cliPath.replace(/\\/g, '/').toLowerCase();
    // 安装包内置：WorkBuddy*/resources/app.asar.unpacked/cli/(bin)
    if (p.includes('workbuddy') && p.includes('app.asar.unpacked/cli/')) return 'bundled';
    if (p.includes('app.asar.unpacked/cli/bin/')) return 'bundled';
    if (
        p.includes('/.codebuddy-cli/')
        || p.includes('/.npm-global/')
        || p.includes('/appdata/roaming/npm/')
        || p.includes('/appdata/local/programs/nodejs/')
        || p.includes('/program files/nodejs/')
        || p.includes('/program files (x86)/nodejs/')
        || p.includes('/.local/bin/')
        || p.includes('/.volta/')
        || p.includes('/usr/local/bin/')
        || p.includes('/opt/homebrew/bin/')
    ) {
        return 'official';
    }
    return 'unknown';
}

/**
 * 检测当前进程是否继承了 WorkBuddy 的配置目录环境变量（P1.3）。
 * WorkBuddy 会给派生进程注入 CODEBUDDY_CONFIG_DIR=.workbuddy，CLI 会去错误目录读登录态，
 * 表现为恒定的「未登录」假阴性。不擅自改写环境，只在错误卡里解释。返回目录或 null。
 */
export function getConfigDirEnvWarning(): string | null {
    try {
        const dir = process.env.CODEBUDDY_CONFIG_DIR || process.env.WORKBUDDY_CONFIG_DIR || '';
        if (!dir) return null;
        return /(?:^|[\\/])\.workbuddy(?:[\\/]|$)/i.test(dir) ? dir : null;
    } catch {
        return null;
    }
}

export function resolveCodebuddyPath(customPath: string): string {
    // 只填空白等价于留空：避免「一个空格」让自动探测完全失效
    const custom = customPath.trim();
    if (custom) {
        // 用户显式配置的路径优先；即使不存在也按原样返回，
        // 让 spawn 产出明确的 ENOENT 错误卡（而不是静默回退自动检测）。
        // 打日志便于用户核对「当前到底在用哪个路径」。
        console.log('[BB] using custom codebuddy path:', custom);
        return custom;
    }
    if (process.env.CODEBUDDY_PATH && fs.existsSync(process.env.CODEBUDDY_PATH)) {
        return process.env.CODEBUDDY_PATH;
    }

    const home = process.env.HOME || process.env.USERPROFILE || '';
    // GUI 进程偶尔缺 APPDATA/LOCALAPPDATA：用 %USERPROFILE%\AppData\... 兜底
    const localAppData = process.env.LOCALAPPDATA
        || (home ? path.join(home, 'AppData', 'Local') : '');
    const appData = process.env.APPDATA
        || (home ? path.join(home, 'AppData', 'Roaming') : '');
    const programFiles = process.env.ProgramFiles || 'C:\\Program Files';
    const programFilesX86 = process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';
    const isWin = process.platform === 'win32';

    // P1.1：官方 CLI 优先，WorkBuddy 内置 CLI 只作最后兜底
    // （内置 lite 构建通常无法独立运行/登录；README 也明确建议用官方独立 CLI）。
    const official: string[] = [];
    const bundled: string[] = [];

    if (isWin) {
        // npm prefix=~/.codebuddy-cli（WorkBuddy / 用户自定义前缀；Windows 下 shim 在 prefix 根目录）
        official.push(
            path.join(home, '.codebuddy-cli', 'codebuddy.cmd'),
            path.join(home, '.codebuddy-cli', 'codebuddy.exe'),
            path.join(home, '.codebuddy-cli', 'bin', 'codebuddy.cmd'),
        );
        if (appData) {
            // .exe/.cmd 可直接执行；无扩展名的 npm shell shim 排后
            official.push(path.join(appData, 'npm', 'codebuddy.cmd'));
            official.push(path.join(appData, 'npm', 'codebuddy'));
        }
        official.push(
            path.join(programFiles, 'nodejs', 'codebuddy.cmd'),
            path.join(programFiles, 'nodejs', 'node_modules', '.bin', 'codebuddy.cmd'),
            path.join(programFiles, 'nodejs', 'node_modules', '@tencent-ai', 'codebuddy-code', 'bin', 'codebuddy'),
            path.join(programFilesX86, 'nodejs', 'codebuddy.cmd'),
            path.join(programFilesX86, 'nodejs', 'node_modules', '.bin', 'codebuddy.cmd'),
            path.join(programFilesX86, 'nodejs', 'node_modules', '@tencent-ai', 'codebuddy-code', 'bin', 'codebuddy'),
        );

        // 其他常见 npm / 包管理器前缀（用户自定义 prefix 不在 PATH 时 GUI 也找不到）
        official.push(
            path.join(home, '.npm-global', 'bin', 'codebuddy.cmd'),
            path.join(home, '.npm-global', 'codebuddy.cmd'),
            path.join(home, '.npm-global', 'lib', 'node_modules', '@tencent-ai', 'codebuddy-code', 'bin', 'codebuddy'),
            path.join(home, '.npm-global', 'node_modules', '@tencent-ai', 'codebuddy-code', 'bin', 'codebuddy'),
            path.join(localAppData, 'Programs', 'nodejs', 'codebuddy.cmd'),
            path.join(localAppData, 'Programs', 'nodejs', 'node_modules', '@tencent-ai', 'codebuddy-code', 'bin', 'codebuddy'),
            path.join(home, 'scoop', 'shims', 'codebuddy.cmd'),
            path.join(process.env.ProgramData || 'C:\\ProgramData', 'chocolatey', 'bin', 'codebuddy.exe'),
            path.join(home, '.codebuddy-cli', 'node_modules', '@tencent-ai', 'codebuddy-code', 'bin', 'codebuddy'),
            path.join(home, '.codebuddy-cli', 'lib', 'node_modules', '@tencent-ai', 'codebuddy-code', 'bin', 'codebuddy'),
        );
        if (appData) {
            official.push(path.join(appData, 'npm', 'node_modules', '@tencent-ai', 'codebuddy-code', 'bin', 'codebuddy'));
        }
        // nvm-windows：NVM_HOME / NVM_SYMLINK 指向的 node 前缀
        for (const envName of ['NVM_HOME', 'NVM_SYMLINK']) {
            const nvmDir = process.env[envName];
            if (!nvmDir) continue;
            official.push(
                path.join(nvmDir, 'codebuddy.cmd'),
                path.join(nvmDir, 'node_modules', '@tencent-ai', 'codebuddy-code', 'bin', 'codebuddy'),
            );
        }
        // WorkBuddy 自带 Node 作为 npm 全局前缀（初始化提示词推荐的安装位置）
        if (home) {
            const wbNodeVersionsDir = path.join(home, '.workbuddy', 'binaries', 'node', 'versions');
            try {
                for (const v of fs.readdirSync(wbNodeVersionsDir)) {
                    official.push(
                        path.join(wbNodeVersionsDir, v, 'codebuddy.cmd'),
                        path.join(wbNodeVersionsDir, v, 'node_modules', '@tencent-ai', 'codebuddy-code', 'bin', 'codebuddy'),
                        path.join(wbNodeVersionsDir, v, 'lib', 'node_modules', '@tencent-ai', 'codebuddy-code', 'bin', 'codebuddy'),
                    );
                }
            } catch { /* ignore missing directory */ }
        }

        bundled.push(
            path.join(localAppData, 'Programs', 'WorkBuddy', 'resources', 'app.asar.unpacked', 'cli', 'bin', 'codebuddy.exe'),
            path.join(localAppData, 'Programs', 'WorkBuddy', 'resources', 'app.asar.unpacked', 'cli', 'bin', 'codebuddy.cmd'),
            path.join(localAppData, 'Programs', 'WorkBuddy', 'resources', 'app.asar.unpacked', 'cli', 'bin', 'codebuddy'),
        );
        bundled.push(
            path.join(programFiles, 'WorkBuddy', 'resources', 'app.asar.unpacked', 'cli', 'bin', 'codebuddy.exe'),
            path.join(programFiles, 'WorkBuddy', 'resources', 'app.asar.unpacked', 'cli', 'bin', 'codebuddy.cmd'),
            path.join(programFiles, 'WorkBuddy', 'resources', 'app.asar.unpacked', 'cli', 'bin', 'codebuddy'),
            path.join(programFilesX86, 'WorkBuddy', 'resources', 'app.asar.unpacked', 'cli', 'bin', 'codebuddy.exe'),
            path.join(programFilesX86, 'WorkBuddy', 'resources', 'app.asar.unpacked', 'cli', 'bin', 'codebuddy.cmd'),
            path.join(programFilesX86, 'WorkBuddy', 'resources', 'app.asar.unpacked', 'cli', 'bin', 'codebuddy'),
        );

        // Scan common drive letters for WorkBuddy installation
        for (const drive of ['C:', 'D:', 'E:']) {
            bundled.push(
                path.join(drive + '\\Program Files', 'WorkBuddy', 'resources', 'app.asar.unpacked', 'cli', 'bin', 'codebuddy.exe'),
                path.join(drive + '\\Program Files', 'WorkBuddy', 'resources', 'app.asar.unpacked', 'cli', 'bin', 'codebuddy.cmd'),
                path.join(drive + '\\Program Files', 'WorkBuddy', 'resources', 'app.asar.unpacked', 'cli', 'bin', 'codebuddy'),
            );
        }
    } else {
        official.push(
            path.join(home, '.local', 'bin', 'codebuddy'),
            path.join(home, '.npm-global', 'bin', 'codebuddy'),
            path.join(home, '.volta', 'bin', 'codebuddy'),
            path.join(home, 'bin', 'codebuddy'),
            // WorkBuddy 在 macOS 上的独立 CLI 安装（npm prefix=~/.codebuddy-cli）：
            // bin/ 下是 codebuddy / cbc 软链；该目录默认不在 GUI 应用继承的 PATH 里。
            path.join(home, '.codebuddy-cli', 'bin', 'codebuddy'),
            path.join(home, '.codebuddy-cli', 'bin', 'cbc'),
            '/usr/local/bin/codebuddy',
            '/opt/homebrew/bin/codebuddy',
        );
        // WorkBuddy.app 内置 lite CLI：官方安装缺失时的显式兜底
        bundled.push('/Applications/WorkBuddy.app/Contents/Resources/app.asar.unpacked/cli/bin/codebuddy');
    }

    const nvmBin = process.env.NVM_BIN;
    if (nvmBin) official.push(path.join(nvmBin, 'codebuddy'));
    const npmPrefix = process.env.npm_config_prefix;
    if (npmPrefix) {
        official.push(path.join(npmPrefix, 'bin', 'codebuddy'));
        if (isWin) official.push(path.join(npmPrefix, 'codebuddy.cmd'));
    }

    // PATH 命中的官方 CLI 也排在 bundled 之前（GUI 应用通常不继承 shell PATH，但终端启动/CI 常有）
    const pathHits: string[] = [];
    const envPath = process.env.PATH || '';
    const pathSep = isWin ? ';' : ':';
    const exeNames = isWin ? ['codebuddy.exe', 'codebuddy.cmd', 'codebuddy'] : ['codebuddy'];
    for (const dir of envPath.split(pathSep)) {
        if (!dir) continue;
        for (const name of exeNames) {
            try {
                const p = path.join(dir, name);
                if (fs.existsSync(p)) pathHits.push(p);
            } catch { /* ignore inaccessible path */ }
        }
    }

    for (const p of [...official, ...pathHits, ...bundled]) {
        if (!p) continue;
        try {
            if (fs.existsSync(p)) {
                console.log('[BB] resolved codebuddy path:', p, '| kind:', classifyCliPath(p));
                return p;
            }
        } catch { /* ignore inaccessible path */ }
    }

    console.warn('[BB] codebuddy CLI not found in candidate paths or PATH; set the path in plugin settings');
    return 'codebuddy';
}

// ===== 消息块解析 =====

export function parseMessageBlock(block: unknown): MessageBlock | null {
    if (!isObject(block)) return null;
    const type = getString(block, 'type');
    // CLI 实测发 tool_use（.repro/tool_stream.jsonl），归一化为内部 tool_call
    const normType = type === 'tool_use' ? 'tool_call' : type;
    if (normType !== 'thinking' && normType !== 'text' && normType !== 'tool_call') return null;
    return {
        type: normType,
        thinking: getString(block, 'thinking'),
        text: getString(block, 'text'),
        name: getString(block, 'name'),
        input: block.input,
    };
}

function truncateText(s: string, max = 60): string {
    return s.length > max ? s.substring(0, max) + '…' : s;
}

/**
 * 把工具输入收敛为工具卡的一句话（P1.3 抓包验证：Read 的 input 是 {file_path}）。
 * file_path 取 basename（绝对路径太长），command/query/pattern 保留原文，其余 JSON 兜底。
 */
export function summarizeToolInput(input: unknown): string {
    if (typeof input === 'string') {
        return truncateText(input.trim());
    }
    if (!isObject(input)) return '';
    const filePath = getString(input, 'file_path');
    // 同时按 / 与 \ 切分：Windows 抓包里是 C:\…\x.md，macOS 上 path.basename 不认 \，
    // 会把整条绝对路径塞进工具卡（跨平台回归 / 单测在 mac 上失败）。
    if (filePath) return filePath.split(/[\\/]/).pop() || filePath;
    const s = getString(input, 'command') || getString(input, 'query') || getString(input, 'pattern') || '';
    if (s) return truncateText(s);
    return truncateText(JSON.stringify(input));
}

export function blockToChunk(block: MessageBlock): StreamChunk | null {
    if (block.type === 'thinking') {
        return { type: 'thinking', content: block.thinking || '' };
    }
    if (block.type === 'text') {
        return { type: 'text', content: block.text || '' };
    }
    return {
        type: 'tool',
        content: '',
        toolName: block.name || 'unknown',
        toolDetail: summarizeToolInput(block.input),
    };
}

/**
 * 从 assistant/user 信封的 message.usage 提取 token 用量（P2.5 上下文用量显示）。
 * 流式输出中 assistant 的 text 事件带 message.usage（input_tokens/output_tokens），
 * 解析不到或全空时返回 undefined，UI 层按 inputTokens>0 过滤展示。
 */
export function extractUsage(raw: unknown): UsageInfo | undefined {
    if (!isObject(raw)) return undefined;
    const message = isObject(raw.message) ? raw.message : null;
    const usage = isObject(message?.usage) ? message.usage : null;
    if (!usage) return undefined;
    const input = getNumber(usage, 'input_tokens');
    const output = getNumber(usage, 'output_tokens');
    if (input === undefined && output === undefined) return undefined;
    return { inputTokens: input ?? 0, outputTokens: output ?? 0 };
}

/** 用量占比状态：<80% 正常，≥80% 预警，≥100% 溢出（P2.5 用量条分级）。 */
export type UsageLevel = 'normal' | 'warn' | 'critical';

/**
 * 计算 token 用量占上下文窗口的百分比（P2.5）。窗口非法（≤0）视为 0%，结果钳制在 [0,100]。
 */
export function usagePercent(inputTokens: number, windowSize: number): number {
    if (windowSize <= 0) return 0;
    return Math.min(100, Math.max(0, (inputTokens / windowSize) * 100));
}

/** 按百分比分级：≥100% 溢出，≥80% 预警，否则正常。 */
export function usageLevel(pct: number): UsageLevel {
    if (pct >= 100) return 'critical';
    if (pct >= 80) return 'warn';
    return 'normal';
}

// ===== 流事件解析 =====

export function parseStreamEvent(raw: unknown): StreamEvent | null {
    if (!isObject(raw)) return null;
    const event = isObject(raw.event) ? raw.event : raw;
    if (!isObject(event)) return null;
    return {
        type: getString(event, 'type') || '',
        subtype: getString(event, 'subtype'),
        isError: event.is_error === true,
        errors: Array.isArray(event.errors)
            ? event.errors.filter((e): e is string => typeof e === 'string' && e.length > 0)
            : undefined,
        thinking: getString(event, 'thinking'),
        text: getString(event, 'text'),
        name: getString(event, 'name'),
        input: event.input,
        result: getString(event, 'result'),
        error: getString(event, 'error'),
        message: getString(event, 'message'),
        content: getString(event, 'content'),
    };
}

export function parseStreamLine(line: string): StreamChunk | null {
    if (!line.trim()) return null;
    try {
        const raw = JSON.parse(line) as unknown;

        // Shape 1: assistant/user envelope with nested message.content blocks
        if (isObject(raw) && (raw.type === 'assistant' || raw.type === 'user')) {
            const usage = extractUsage(raw);
            const message = isObject(raw.message) ? raw.message : null;
            const content = Array.isArray(message?.content) ? message.content : [];
            for (const item of content) {
                const block = parseMessageBlock(item);
                if (block) {
                    const chunk = blockToChunk(block);
                    if (chunk) {
                        // 登录过期时 CLI 2.172 会先把 "401 Unauthorized" 当正文吐出来（随后 result
                        // 才带 is_error）。整条回复只有这句时直接转错误，避免闪一下正常回答。
                        if (chunk.type === 'text' && isAuthFailureText(chunk.content)) {
                            return { type: 'error', content: chunk.content.trim() };
                        }
                        if (usage) chunk.usage = usage;
                        return chunk;
                    }
                }
            }
            return usage ? { type: 'text', content: '', usage } : null;
        }

        // Shape 2: direct event object
        const event = parseStreamEvent(raw);
        if (!event) return null;

        if (event.type === 'thinking') {
            return { type: 'thinking', content: event.thinking || '' };
        }
        if (event.type === 'message_delta') {
            return { type: 'text', content: event.text || '' };
        }
        if (event.type === 'tool_call') {
            const input = event.input;
            return {
                type: 'tool',
                content: '',
                toolName: event.name || 'unknown',
                toolDetail: typeof input === 'string' ? input : JSON.stringify(input ?? {}),
            };
        }
        if (event.type === 'result') {
            // 失败轮次（实测登录过期）：`{"type":"result","subtype":"error_during_execution",
            // "is_error":true,"errors":["401 Authentication required ..."]}`，进程退出码仍是 0。
            // 以前一律当 done，错误被吞掉（只能等「无响应」），必须转成错误卡。
            if (event.isError) {
                const detail = (event.errors && event.errors[0])
                    || event.result
                    || event.error
                    || 'CLI 返回失败（result.is_error = true）';
                return { type: 'error', content: detail };
            }
            return { type: 'done', content: event.result || '' };
        }
        if (event.type === 'error') {
            return { type: 'error', content: event.error || event.message || '未知错误' };
        }

        // system 事件也可能是错误（如 {"type":"system","subtype":"error","error":"Authentication required"}）。
        // 以前一律当良性元数据静默，登录失效时只能等空闲超时，用户只看到「无响应」。
        if (event.type === 'system' && event.subtype === 'error') {
            const msg = event.error || event.message || event.content || '';
            if (msg) return { type: 'error', content: msg };
        }

        // 已知良性元数据事件（抓包验证）：system/init、system/status、file-history-snapshot。
        // 不产出 chunk，也不打 unknown 日志（原会在每次请求刷屏）。其余未知类型仍输出 JSON 便于调试。
        if (event.type === 'system' || event.type === 'file-history-snapshot' || event.type === 'file-history-change') {
            return null;
        }

        // 未知事件类型, 输出原始 JSON 便于调试
        console.log('[BB] unknown event:', line.substring(0, 200));
        const fallbackText = event.text || event.content || event.message || '';
        if (fallbackText) {
            return { type: 'text', content: fallbackText };
        }
        return null;
    } catch {
        const text = line.trim();
        // 非 JSON 行里出现登录失效报错（CLI 部分版本直接往 stdout 打纯文本）→ 必须当错误，
        // 不能当正文：否则会被渲染成 assistant 回复，还会误触发「CLI 已就绪」收起引导条。
        if (isAuthFailureMessage(text)) {
            return { type: 'error', content: text };
        }
        return { type: 'text', content: line };
    }
}

// ===== 判断是否需要 node 来执行 =====

export function isWindowsWrapper(scriptPath: string): boolean {
    return scriptPath.endsWith('.cmd') || scriptPath.endsWith('.exe') || scriptPath.endsWith('.bat');
}

/**
 * 判断文本块是否为 CLI 启动横幅行（用于真实回复出现前的启动噪音过滤）。
 * 采用「整行开头匹配」，避免把正文里出现的关键词（如"工作目录""已确认"）误吞。
 */
export function isStartupBanner(text: string): boolean {
    return /^(Working directory|file operation|file rules|Standing by|Awaiting|Confirmed|Vault path|待命中|文件操作|已锁定|已确认|工作目录)/i.test(text.trim());
}

export function isBareFallback(scriptPath: string): boolean {
    // 兜底值 'codebuddy' 不是真实文件路径，让 OS 在 PATH 里找
    // 同时认 posix(/x/y) 与 win32(C:\x\y) 绝对路径：CLI 桥接目标是 Windows，
    // 即使宿主在非 Windows 上也可能收到 C:\ 风格路径，应视为绝对路径而非裸命令。
    return scriptPath === 'codebuddy' || !(path.posix.isAbsolute(scriptPath) || path.win32.isAbsolute(scriptPath));
}

export function needsWindowsShell(scriptPath: string): boolean {
    return process.platform === 'win32' && (scriptPath.endsWith('.cmd') || scriptPath.endsWith('.bat'));
}

/**
 * 对进入 cmd.exe 的单个命令行参数做转义（P0.2 shell 安全）。
 * 仅在 .cmd/.bat 分支（shell:true）使用；.exe 分支 shell:false，零 shell 风险，不经过此函数。
 *
 * 策略：
 * 1. 参数整体用双引号包裹，使空格、中文、换行成为单个参数；
 * 2. 对 cmd.exe 会解释的特殊字符在前面加 `^` 转义，双引号内这些字符按字面处理。
 *
 * 特殊字符集合（与开发计划一致，另含 cmd 括号/百分号以稳妥）：
 * `& | > < ^ " ( ) % !`
 */
export function escapeCmdArg(text: string): string {
    if (text === '') return '""';
    const escaped = text.replace(/([&|><^"()%!])/g, '^$1');
    return `"${escaped}"`;
}

export class BuddyBridgeAPI {
    private timeout: number;
    private scriptPath: string;
    /** 设置里显式填写的路径（空 = 自动探测）；自动路径失效时允许发送前重新探测。 */
    private customPath = '';
    private nodePath = '';
    /** P1 传输方式：'print'（默认，旧路径）| 'acp'（常驻 ACP 进程） */
    private transportMode: 'print' | 'acp' = 'print';
    /** P1 ACP --permission-mode（新连接生效） */
    private acpPermissionMode = 'acceptEdits';
    /** 默认模型（settings.defaultModel）：'auto' 不传 --model，跟随 CLI 默认；
     * print（--print --model）与 ACP（进程级 --model）两条传输都生效。 */
    private defaultModel = 'auto';
    /** P1 常驻 ACP 会话管理器（懒初始化；切回 print 即销毁） */
    private acp: AcpSessionManager | null = null;
    /** P4：模型目录刷新去重（侧栏+主面板同时打开时只 spawn 一次）。 */
    private catalogRefreshInFlight: Promise<ModelInfo[] | null> | null = null;
    /** P4：最近一次目录刷新失败时间（冷却期内不再自动重试；手动刷新可 force 绕过）。 */
    private catalogRefreshFailedAt = 0;
    /** 2.9.2：登录真实探测去重（并发只跑一次）。 */
    private loginProbeInFlight: Promise<'ok' | 'auth' | 'unknown'> | null = null;
    /**
     * 在途流式请求的取消句柄表：sessionId → cancel 回调。
     * 传输层按会话并发：每个会话的流式各占一个独立进程（每条消息一个 spawn），
     * 取消按会话定向（cancel(sessionId)），不互相踩踏。
     */
    private activeStreams = new Map<string, () => void>();

    constructor(timeout: number = TIMEOUT) {
        this.timeout = timeout;
        this.scriptPath = resolveCodebuddyPath('');
    }

    setCodebuddyPath(p: string): void {
        this.customPath = p.trim();
        const next = resolveCodebuddyPath(this.customPath);
        // ACP manager 创建时就把 scriptPath 捕获进 options：改路径必须销毁旧 manager，
        // 否则继续用老路径连（实测「改了路径但还能正常回答」的原因之一）。
        if (next !== this.scriptPath && this.acp) {
            this.acp.dispose();
            this.acp = null;
        }
        this.scriptPath = next;
    }

    /** 当前实际使用的 CLI 路径（含自动探测结果）；供 UI 判断 official/bundled 并给出对应引导。 */
    getCodebuddyPath(): string {
        return this.scriptPath;
    }

    /**
     * P1.4 ACP 权限请求兜底回调：CLI 请求审批时插件自动回 cancelled，这里把工具名交给 UI 提示。
     * （完整审批卡在 P3；print 模式不经过此回调。）
     */
    onPermissionCancelled: ((toolName: string) => void) | null = null;

    /**
     * P3a：交互审批通道（P3b 接 UI）。未设置时保持 P1 行为：立即取消 + onPermissionCancelled 提示。
     * 在调用时检查，允许 UI 在 manager 创建后再注册。
     */
    onPermissionRequest: ((request: AcpPermissionRequest, respond: AcpPermissionResponder) => void) | null = null;

    /** P4：收到实时模型目录（ACP 握手/配置更新）时回调；插件据此持久化并刷新 UI。 */
    onModelCatalog: ((models: ModelInfo[]) => void) | null = null;

    /**
     * 最近一次收到真实文本回复的时间（epoch ms）。
     * 用于登录检测：能正常聊天就是登录有效的直接证据（日志格式可能随 CLI 版本变化）。
     */
    lastSuccessfulTurnAt = 0;

    /** 收到真实文本回复时调用（chat 视图）。 */
    markSuccessfulTurn(): void {
        this.lastSuccessfulTurnAt = Date.now();
    }

    /** 手动指定 Node.js 路径（设置项 nodePath）；留空则自动检测。 */
    setNodePath(p: string): void {
        const next = p || '';
        // 同 scriptPath：ACP 连接创建时捕获 nodePath，变更后需重建连接才会生效
        if (next !== this.nodePath && this.acp) {
            this.acp.dispose();
            this.acp = null;
        }
        this.nodePath = next;
    }

    getNodePath(): string {
        return this.nodePath;
    }

    /** 设置请求超时时长（毫秒）。由设置页 timeoutSeconds 驱动（默认 300s）。 */
    setTimeoutMs(ms: number): void {
        if (typeof ms === 'number' && ms > 0) {
            this.timeout = ms;
        }
    }

    getTimeoutMs(): number {
        return this.timeout;
    }

    /** 设置传输方式（print/acp）。切回 print 时销毁常驻 ACP 进程（进程自下次请求重生）。 */
    setTransportMode(mode: 'print' | 'acp'): void {
        this.transportMode = mode;
        if (mode !== 'acp' && this.acp) {
            this.acp.dispose();
            this.acp = null;
        }
    }

    getTransportMode(): 'print' | 'acp' {
        return this.transportMode;
    }

    /** 设置 ACP 权限模式（新连接生效；已存活的连接保持旧值）。 */
    setAcpPermissionMode(mode: string): void {
        this.acpPermissionMode = mode || 'acceptEdits';
        this.acp?.setPermissionMode(this.acpPermissionMode);
    }

    /** 设置 ACP 默认模型（新连接生效；已存活的连接保持旧模型）。'auto' 不传 --model。 */
    setAcpModel(model: string): void {
        this.defaultModel = model || 'auto';
        this.acp?.setModel(this.defaultModel);
    }

    /** 销毁常驻 ACP 进程（Obsidian unload）。print 模式下为空操作。 */
    disposeAcp(): void {
        this.acp?.dispose();
        this.acp = null;
    }

    /**
     * P4：拉取一次实时模型目录（只握手 + session/new，不发 prompt、不耗模型额度）。
     * - 并发调用共享同一个 in-flight Promise（侧栏+主面板不会各起一个 CLI）；
     * - 失败后进入冷却期（CATALOG_REFRESH_COOLDOWN_MS），避免每次打开面板都重试；
     * - force=true（设置页手动刷新）绕过冷却，但仍复用 in-flight。
     */
    async refreshModelCatalog(vaultPath?: string, force = false): Promise<ModelInfo[] | null> {
        // 2.9.3：终止维护硬断开——不 spawn 目录探测进程
        if (isDiscontinuedTransport()) return null;
        if (this.catalogRefreshInFlight) return this.catalogRefreshInFlight;
        if (!force && Date.now() - this.catalogRefreshFailedAt < CATALOG_REFRESH_COOLDOWN_MS) {
            return null;
        }
        const task = this.doRefreshModelCatalog(vaultPath)
            .then((models) => {
                if (models && models.length > 0) {
                    this.catalogRefreshFailedAt = 0;
                } else {
                    this.catalogRefreshFailedAt = Date.now();
                }
                return models;
            })
            .catch((e) => {
                this.catalogRefreshFailedAt = Date.now();
                throw e;
            })
            .finally(() => {
                this.catalogRefreshInFlight = null;
            });
        this.catalogRefreshInFlight = task;
        return task;
    }

    private async doRefreshModelCatalog(vaultPath?: string): Promise<ModelInfo[] | null> {
        if (this.acp) {
            return this.acp.fetchModelCatalog(vaultPath);
        }
        const temp = new AcpSessionManager({
            scriptPath: this.scriptPath,
            nodePath: this.nodePath,
            permissionMode: this.acpPermissionMode,
            model: this.defaultModel,
            timeoutMs: this.timeout,
            onModelCatalog: (models: ModelInfo[]) => {
                this.onModelCatalog?.(models);
            },
        });
        try {
            return await temp.fetchModelCatalog(vaultPath);
        } finally {
            temp.dispose();
        }
    }

    /**
     * 2.9.2：登录真实探测（只耗一次免费模型极短 prompt）。
     * 先用实时目录选一个免费模型；没有免费模型/CLI 不可用 → unknown。
     */
    async probeLogin(vaultPath?: string): Promise<'ok' | 'auth' | 'unknown'> {
        // 2.9.3：终止维护硬断开——不 spawn 登录探测进程
        if (isDiscontinuedTransport()) return 'unknown';
        if (this.loginProbeInFlight) return this.loginProbeInFlight;
        const task = this.doProbeLogin(vaultPath).finally(() => {
            this.loginProbeInFlight = null;
        });
        this.loginProbeInFlight = task;
        return task;
    }

    private async doProbeLogin(vaultPath?: string): Promise<'ok' | 'auth' | 'unknown'> {
        try {
            const models = await this.refreshModelCatalog(vaultPath);
            const free = models?.find((m) => m.free);
            if (!free) return 'unknown';
            const temp = new AcpSessionManager({
                scriptPath: this.scriptPath,
                nodePath: this.nodePath,
                permissionMode: this.acpPermissionMode,
                model: free.id,
                timeoutMs: Math.min(this.timeout, 30_000),
            });
            try {
                return await temp.probePrompt(vaultPath);
            } finally {
                temp.dispose();
            }
        } catch (e) {
            return 'unknown';
        }
    }

    generateId(): string {
        return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
            const r: number = (Math.random() * 16) | 0;
            const v: number = c === 'x' ? r : (r & 0x3) | 0x8;
            return v.toString(16);
        });
    }

    async *sendMessage(sessionId: string, text: string, vaultPath?: string): AsyncGenerator<StreamChunk> {
        // 2.9.3：终止维护硬断开——任何发送都直接返回错误，绝不 spawn CLI。
        // 这是“从通道口断开”的兜底：即使 UI 被绕过，也不会产生任何 CodeBuddy 请求。
        if (isDiscontinuedTransport()) {
            yield { type: 'error', content: DISCONTINUED_MESSAGE };
            return;
        }
        // 自动探测可能因 CLI 后来安装/移动而失效：发送前再解析一次（显式自定义路径不覆盖）。
        if (!this.customPath) {
            try {
                if (this.scriptPath === 'codebuddy' || !fs.existsSync(this.scriptPath)) {
                    const resolved = resolveCodebuddyPath('');
                    if (resolved !== this.scriptPath) {
                        console.log('[BB] auto re-resolved codebuddy path:', resolved);
                        this.scriptPath = resolved;
                    }
                }
            } catch { /* 探测失败按原路径继续，错误卡会提示 */ }
        }
        // Node 路径也可能是旧 WorkBuddy 版本留下的失效目录：失效时回落自动探测
        if (this.nodePath && !fs.existsSync(this.nodePath)) {
            console.warn('[BB] configured node path missing; falling back to auto-detect:', this.nodePath);
            this.setNodePath('');
        }
        // P1 缝合点：ACP 传输分支 —— 产出与下方 --print 路径相同的 StreamChunk 流，
        // 聊天视图 for-await 消费点零改动；取消经 activeStreams 定向到 ACP manager。
        if (this.transportMode === 'acp') {
            if (!this.acp) {
                this.acp = new AcpSessionManager({
                    scriptPath: this.scriptPath,
                    nodePath: this.nodePath,
                    permissionMode: this.acpPermissionMode,
                    model: this.defaultModel,
                    timeoutMs: this.timeout,
                    onPermissionCancelled: (toolName: string) => {
                        this.onPermissionCancelled?.(toolName);
                    },
                    onPermissionRequest: (request: AcpPermissionRequest, respond: AcpPermissionResponder) => {
                        if (this.onPermissionRequest) {
                            this.onPermissionRequest(request, respond);
                            return;
                        }
                        // P3a：无 UI 处理器 → 保持 P1 行为（自动取消 + 提示）
                        respond(null);
                        this.onPermissionCancelled?.(request.toolName);
                    },
                    onModelCatalog: (models: ModelInfo[]) => {
                        this.onModelCatalog?.(models);
                    },
                });
            }
            // ACP 走 JSON-RPC（不经过 cmd），无换行截断问题：chat 发送前为绕 cmd 把 \n
            // 编码成 U+2028，此处还原为自然换行，模型看到干净的正文（print 路径原样不动）。
            const acpText = text.split(String.fromCharCode(0x2028)).join('\n');
            const acpGen = this.acp.sendMessage(sessionId, acpText, vaultPath);
            this.activeStreams.set(sessionId, () => this.acp?.cancel(sessionId));
            try {
                yield* acpGen;
            } finally {
                this.activeStreams.delete(sessionId);
            }
            return;
        }

        // 并发支持：取消标志 / 唤醒器 / 进程句柄改为每次调用的局部变量（不再共享实例字段），
        // 每个会话的流式各占一个独立进程，互不踩踏；取消经 activeStreams 按 sessionId 定向。
        let cancelled = false;
        let pendingResolve: ((r: IteratorResult<StreamChunk>) => void) | null = null;
        let currentProc: ReturnType<typeof spawn> | null = null;
        const scriptPath = this.scriptPath;
        const procOptions: SpawnOptions = {
            // 不再使用 spawn 的 timeout（P0.3）：改为插件侧计时，超时产出明确错误卡
            stdio: ['ignore', 'pipe', 'pipe'],
            // POSIX：detached 使 CLI 自成进程组（pgid = pid），killProcTree 才能用负 pid 杀整组
            detached: process.platform !== 'win32',
        };
        if (vaultPath) {
            procOptions.cwd = vaultPath;
        }

        // --print --output-format stream-json: 结构化流式输出
        // 模型（v2.6.0→本版扩展）：`--model` 是 CLI 全局参数，print 同样支持（实测 2.172）。
        // 以前只在 ACP 传，免费账号在 print 下只能跟随 CLI 默认模型（可能是付费模型）而必然失败。
        const modelArgs = this.defaultModel && this.defaultModel !== 'auto'
            ? ['--model', this.defaultModel]
            : [];
        let cliArgs = ['--print', '--output-format', 'stream-json', '--session-id', sessionId, ...modelArgs, text];

        // Node 18+ Windows 下 spawn .cmd/.bat 需要 shell: true
        if (needsWindowsShell(scriptPath)) {
            procOptions.shell = true;
            // P0.2 shell 安全：末位用户输入必须转义，防止 & | > < ^ " 被解释为命令；
            // --model 的取值来自设置（导入/手改 data.json 可注入），同样转义。
            const last = cliArgs.length - 1;
            cliArgs = cliArgs.map((arg, i) =>
                (i === last || cliArgs[i - 1] === '--model') ? escapeCmdArg(arg) : arg);
        }

        // 根据实际路径类型选择启动方式：
        // - .cmd/.exe/.bat → 直接 spawn（Windows 可执行/包装脚本）
        // - 兜底 'codebuddy' → 直接 spawn（让 OS 在 PATH 中查找）
        // - 纯脚本文件（无扩展名或 .js）→ spawn via node
        let proc: ReturnType<typeof spawn>;
        if (isWindowsWrapper(scriptPath) || isBareFallback(scriptPath)) {
            proc = spawn(scriptPath, cliArgs, procOptions);
        } else {
            // 裸脚本启动：手动指定 nodePath 优先，其次自动检测
            const nodeBin = this.nodePath || findNodeExecutable() || 'node';
            proc = spawn(nodeBin, [scriptPath, ...cliArgs], procOptions);
        }
        currentProc = proc;

        // 注册取消句柄：cancel(sessionId) 按会话定向终止本流；生成器结束（finally）即注销。
        const cancelHandler = () => {
            cancelled = true;
            // 唤醒挂起的主循环等待，让生成器立即结束（不等进程真正退出）
            if (pendingResolve) {
                pendingResolve({ value: { type: 'done', content: '' }, done: true });
                pendingResolve = null;
            }
            if (currentProc) {
                killProcTree(currentProc);
                console.log('[BB] 已终止 CLI 进程');
                currentProc = null;
            }
        };
        this.activeStreams.set(sessionId, cancelHandler);

        try {
            // v2.7.1 空闲超时：从「固定总超时」改为「连续无输出即判卡死」。每次 CLI 有输出
            // （stdout data）就重置计时器——长任务（如 LLM Wiki 摄入）只要还在持续产出就不会被
            // 误杀；只有连续 timeoutSeconds 秒完全无输出才判超时并终止。
            let timedOut = false;
            const timeoutSeconds = Math.max(1, Math.round(this.timeout / 1000));
            let buffer = '';
            let errOut = '';
            let hasOutput = false;
            const chunkQueue: StreamChunk[] = [];
            let closed = false;
            let timer: ReturnType<typeof setTimeout> | null = null;
            const armIdleTimer = () => {
                if (closed || timedOut) return;
                if (timer) clearTimeout(timer);
                timer = setTimeout(() => {
                    timedOut = true;
                    // 与 cancel 一致：杀整个进程树，避免报错后 CLI 幽灵进程继续执行
                    killProcTree(proc);
                    const errChunk: StreamChunk = {
                        type: 'error',
                        content: `请求超时（连续 ${timeoutSeconds} 秒无响应），请检查 CodeBuddy CLI 是否正常运行或尝试重试`,
                    };
                    if (pendingResolve) {
                        pendingResolve({ value: errChunk, done: false });
                        pendingResolve = null;
                    } else {
                        chunkQueue.push(errChunk);
                    }
                }, this.timeout);
                timer.unref?.();
            };
            armIdleTimer();

            proc.stdout.on('data', (d: Buffer) => {
                buffer += d.toString();
                armIdleTimer(); // 有输出即活跃，重置空闲计时
                const lines = buffer.split('\n');
                buffer = lines.pop() || '';
                for (const line of lines) {
                    const chunk = parseStreamLine(line);
                    if (chunk) {
                        hasOutput = true;
                        const preview = typeof chunk.content === 'string' ? chunk.content.substring(0, 80) : JSON.stringify(chunk.content).substring(0, 80);
                        console.log('[BB] chunk:', chunk.type, preview);
                        if (pendingResolve) {
                            pendingResolve({ value: chunk, done: false });
                            pendingResolve = null;
                        } else {
                            chunkQueue.push(chunk);
                        }
                    }
                }
            });

            proc.stderr.on('data', (d: Buffer) => {
                errOut += d.toString();
                armIdleTimer(); // stderr 有进展也算活跃：长任务思考/干活的日志通常走 stderr，避免误杀
                console.log('[BB] stderr:', errOut);
            });

            proc.on('close', (code, signal) => {
                console.log('[BB] exit:', code, signal ? 'signal:' + signal : '', '| err:', errOut.substring(0, 200));
                currentProc = null;
                clearTimeout(timer);
                closed = true;
                if (pendingResolve) {
                    // P0.5 退出码与错误分类（四档场景）：
                    // - stdout 有内容 → 正常收尾（stderr 仅记录日志）
                    // - stdout 为空 + stderr 是登录失效 → 错误卡（CLI 长时间未使用后常以 0 退出，
                    //   若按「正常结束」处理，聊天侧只会显示「无响应」，用户不知道要重新登录）
                    // - 非零退出码 + stdout 为空 → 致命错误卡
                    // - 零退出码（可能仅有良性 stderr 警告）→ 正常结束
                    let result: IteratorResult<StreamChunk>;
                    if (hasOutput) {
                        result = { value: { type: 'done', content: '' }, done: true };
                    } else if (isAuthFailureMessage(errOut)) {
                        result = { value: { type: 'error', content: errOut.trim() }, done: true };
                    } else if (code !== 0) {
                        const detail = errOut.trim()
                            || `进程异常退出（退出码 ${code}${signal ? `, 信号 ${signal}` : ''}），请检查 CodeBuddy CLI 是否正常运行`;
                        result = { value: { type: 'error', content: detail }, done: true };
                    } else {
                        result = { value: { type: 'done', content: '' }, done: true };
                    }
                    pendingResolve(result);
                    pendingResolve = null;
                }
            });

            proc.on('error', (e) => {
                console.log('[BB] spawn err:', e.message, '| scriptPath:', scriptPath);
                clearTimeout(timer);
                closed = true;
                if (pendingResolve) {
                    let hint = e.message;
                    if (e.message.includes('ENOENT')) {
                        if (scriptPath === 'codebuddy') {
                            hint = '找不到 codebuddy CLI。请确认已安装 WorkBuddy 桌面版，或在插件设置中指定 codebuddy 路径。';
                        } else if (!isWindowsWrapper(scriptPath) && !isBareFallback(scriptPath)) {
                            hint = `找不到 Node.js 来运行 codebuddy (路径: ${scriptPath})。请确认已安装 Node.js。`;
                        }
                    }
                    pendingResolve({ value: { type: 'error', content: hint }, done: true });
                    pendingResolve = null;
                }
            });

            // 主循环
            while (true) {
                // 停止即时生效：cancel() 唤醒等待后这里立刻退出（不等进程真正结束）
                if (cancelled) break;
                if (chunkQueue.length > 0) {
                    const nextChunk = chunkQueue.shift();
                    if (nextChunk) {
                        yield nextChunk;
                        continue;
                    }
                }
                // P0.3：超时错误卡已产出（或已入队），退出流式
                if (timedOut) {
                    clearTimeout(timer);
                    break;
                }
                if (closed) {
                    if (buffer.trim()) {
                        const chunk = parseStreamLine(buffer);
                        if (chunk) yield chunk;
                    }
                    break;
                }
                const next = await new Promise<IteratorResult<StreamChunk>>((r) => {
                    pendingResolve = r;
                });
                if (next.done) {
                    if (next.value?.type === 'error') throw new Error(next.value.content);
                    break;
                }
                yield next.value;
            }
            clearTimeout(timer);
        } finally {
            this.activeStreams.delete(sessionId);
        }
    }

    /** 取消流式请求：传入 sessionId 只取消该会话的流；不传则取消全部在途流（兼容旧调用）。 */
    cancel(sessionId?: string): void {
        if (sessionId) {
            const handler = this.activeStreams.get(sessionId);
            if (handler) handler();
            return;
        }
        for (const handler of [...this.activeStreams.values()]) {
            handler();
        }
        this.activeStreams.clear();
    }
}
