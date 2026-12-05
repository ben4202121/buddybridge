// ==================== ACP stdio 连接层（P1） ====================
//
// 包一个 `codebuddy --acp` 常驻进程，实现 JSON-RPC 2.0 over ndjson stdio：
// - 请求：id 自增 + 待决响应表（Map<id, {resolve,reject,timer}>），支持超时
// - 通知：method='session/update' → onSessionUpdate(update)（原始 update 交 events.ts 映射）
//   method='_codebuddy.ai/command'（workspace_info 等）→ 静默（实测不响应不阻塞）
// - 生命周期：initialize 握手（10s 超时 + 指数退避重试 1s→2s→4s，最多 3 次）
//   → state='ready'；进程 exit/close → state='stale' + 拒绝全部在途请求 + onExit
// - Windows：.cmd/.bat 走 shell:true（复用 api.ts 判定）；停止时 taskkill /T /F 杀进程树，
//   避免 cmd shim 的 node 子进程残留占用 stdout（孤儿自愈：stdin 关闭 + 树杀）。

import { spawn, type ChildProcess, type SpawnOptions } from 'child_process';
import { getErrorMessage, getString, isObject } from '../types';
import { isBareFallback, isWindowsWrapper, needsWindowsShell, escapeCmdArg } from '../api';

export const INIT_TIMEOUT_MS = 10_000;
export const INIT_MAX_ATTEMPTS = 3;
export const INIT_RETRY_DELAYS_MS = [1_000, 2_000, 4_000];

export type AcpConnState = 'starting' | 'ready' | 'stale';

interface PendingRequest {
    resolve: (result: unknown) => void;
    reject: (err: Error) => void;
    timer: ReturnType<typeof setTimeout>;
}

export interface AcpPermissionOption {
    optionId: string;
    kind: string;
    name: string;
}

/** session/request_permission 的可读形态（P3a）：交给上层做交互审批。 */
export interface AcpPermissionRequest {
    sessionId: string;
    toolName: string;
    toolCallId: string;
    title: string;
    rawInput: unknown;
    options: AcpPermissionOption[];
}

/** 审批应答：传 optionId 选择；传 null 取消。可重复调用，只有第一次生效。 */
export type AcpPermissionResponder = (optionId: string | null) => void;

/** 审批请求无应答时的兜底超时（防 UI 卡死）。 */
export const PERMISSION_TIMEOUT_MS = 60_000;

export interface AcpConnectionOptions {
    /** 解析后的 codebuddy 可执行路径 */
    scriptPath: string;
    /** 裸脚本场景的 Node 路径（可选，复用 api 的 nodePath） */
    nodePath?: string;
    /** --permission-mode 取值：default | acceptEdits | dontAsk | bypassPermissions */
    permissionMode: string;
    /** --model 取值：'auto'（不传，跟随 CLI 默认）| 具体模型 id */
    model?: string;
    /** 工作目录（vault 根），作为会话 cwd 与文件操作基准 */
    cwd?: string;
    /** 单个请求超时（毫秒） */
    timeoutMs: number;
    /** session/update 通知分发（原始 update 对象） */
    onSessionUpdate: (update: unknown) => void;
    /** 进程退出回调（用于 manager 标记 stale 与自愈） */
    onExit?: (code: number | null, errOut: string) => void;
    /**
     * 服务端 → 客户端权限请求（P3a）：交给上层决定是否交互审批。
     * respond(optionId) 选择；respond(null) 取消。未提供 handler 时自动取消（P1 行为）；
     * 超时未响应也会自动取消（PERMISSION_TIMEOUT_MS）。
     */
    onPermissionRequest?: (request: AcpPermissionRequest, respond: AcpPermissionResponder) => void;
    /** 审批应答超时（毫秒，默认 PERMISSION_TIMEOUT_MS；测试可缩短） */
    permissionTimeoutMs?: number;
}

export class AcpConnection {
    private options: AcpConnectionOptions;
    private proc: ChildProcess | null = null;
    private state: AcpConnState = 'starting';
    private nextId = 1;
    private pending = new Map<number, PendingRequest>();
    private buffer = '';
    private errOut = '';
    private closed = false;

    constructor(options: AcpConnectionOptions) {
        this.options = options;
    }

    getState(): AcpConnState {
        return this.state;
    }

    isAlive(): boolean {
        return this.state === 'ready' && this.proc !== null && this.proc.exitCode === null;
    }

    /** 启动进程并完成 initialize 握手（含退避重试）。失败抛错并置 stale。 */
    async start(): Promise<void> {
        if (this.proc) return;
        this.spawnProc();
        await this.handshake();
        this.state = 'ready';
    }

    private spawnProc(): void {
        const { scriptPath, nodePath, permissionMode, model, cwd } = this.options;
        const procOptions: SpawnOptions = {
            stdio: ['pipe', 'pipe', 'pipe'],
            // POSIX：detached 使进程自成进程组，killProc 才能用负 pid 杀整组
            detached: process.platform !== 'win32',
        };
        if (cwd) procOptions.cwd = cwd;

        const cliArgs = ['--acp', '--permission-mode', permissionMode];
        // 模型切换（v2.6.0）：'auto' 不传 --model（跟随 CLI 默认）；显式 id 才加参数
        if (model && model !== 'auto') cliArgs.push('--model', model);
        let proc: ChildProcess;
        if (isWindowsWrapper(scriptPath) || isBareFallback(scriptPath)) {
            if (needsWindowsShell(scriptPath)) {
                // .cmd/.bat → cmd.exe 包装（shell:true）。permissionMode/model 是设置项
                // 用户可控值（默认来自下拉的合法 id，但 settings 导入/手改 data.json 可注入
                // cmd 元字符）——与 print 路径同款 P0.2 shell 转义，防 `&|><^"()%!` 注入。
                // 值参数在 cliArgs 的奇数位（--permission-mode/--model 后的取值）。
                procOptions.shell = true;
                for (let i = 2; i < cliArgs.length; i += 2) {
                    cliArgs[i] = escapeCmdArg(cliArgs[i]);
                }
            }
            proc = spawn(scriptPath, cliArgs, procOptions);
        } else {
            // 裸脚本：手动指定 node 执行
            const nodeBin = nodePath || 'node';
            proc = spawn(nodeBin, [scriptPath, ...cliArgs], procOptions);
        }
        this.proc = proc;
        this.closed = false;
        this.buffer = '';
        this.errOut = '';

        proc.stdout?.on('data', (d: Buffer) => this.onStdout(d));
        proc.stderr?.on('data', (d: Buffer) => {
            this.errOut += d.toString();
        });
        proc.on('error', (e: Error) => {
            this.failAll(new Error(`ACP 进程启动失败: ${e.message}`));
            this.markStale(proc, null);
        });
        proc.on('close', (code, signal) => {
            const errOut = this.errOut.substring(0, 300);
            this.failAll(new Error(`ACP 进程退出（code=${code}${signal ? `, ${signal}` : ''}${errOut ? `, ${errOut}` : ''}）`));
            this.markStale(proc, code);
        });
    }

    private onStdout(d: Buffer): void {
        this.buffer += d.toString();
        const lines = this.buffer.split('\n');
        this.buffer = lines.pop() || '';
        for (const line of lines) {
            if (!line.trim()) continue;
            this.onLine(line);
        }
    }

    private onLine(line: string): void {
        let msg: unknown;
        try {
            msg = JSON.parse(line);
        } catch {
            return; // 非 JSON 行忽略
        }
        if (!isObject(msg)) return;

        const hasId = typeof msg.id === 'number' || typeof msg.id === 'string';
        const method = getString(msg, 'method');

        // 服务端 → 客户端请求（同时有 id 与 method）：必须应答，否则 CLI 会一直等（P1.4）。
        // 以前这里被当成「响应」但 pending 表里没有该 id → 直接 return，权限请求被静默丢弃。
        if (hasId && method) {
            this.handleServerRequest(msg.id as number | string, method, msg.params);
            return;
        }

        // 响应：有 id 且无 method
        if (hasId) {
            const id = msg.id;
            const pending = this.pending.get(Number(id));
            if (!pending) return;
            this.pending.delete(Number(id));
            clearTimeout(pending.timer);
            if (msg.error) {
                const detail = extractErrorDetail(msg.error);
                pending.reject(new Error(detail));
            } else {
                pending.resolve(msg.result);
            }
            return;
        }

        // 通知
        if (method === 'session/update') {
            const params = isObject(msg.params) ? msg.params : null;
            this.options.onSessionUpdate(params ? params.update : undefined);
        }
        // 其余（_codebuddy.ai/command 等）静默
    }

    /**
     * 应答服务端发起的请求（P1 最小闭环）：
     * - session/request_permission → 立即 cancelled（不阻塞 CLI，P3 换成真实审批）；
     * - 其他未知方法 → JSON-RPC -32601，避免对端悬挂等待。
     */
    private handleServerRequest(id: number | string, method: string, params: unknown): void {
        if (method === 'session/request_permission') {
            // P3a：把请求交给上层（交互审批）；没有 handler 或超时未响应 → cancelled（P1 防卡死）。
            const request = parsePermissionRequest(params);
            const respond = this.createPermissionResponder(id);
            const handler = this.options.onPermissionRequest;
            if (!handler) {
                respond(null);
                return;
            }
            try {
                handler(request, respond);
            } catch (e) {
                // UI/上层处理异常：兜底取消，绝不把异常抛进 stdout 解析循环
                console.warn('[BB] 权限请求处理异常，已自动取消:', e);
                respond(null);
            }
            return;
        }
        this.writeMessage({
            jsonrpc: '2.0',
            id,
            error: { code: -32601, message: `Method not found: ${method}` },
        });
    }

    /** 生成幂等的审批应答器：只写一次 JSON-RPC result，并清理超时定时器。 */
    private createPermissionResponder(id: number | string): AcpPermissionResponder {
        let settled = false;
        let timer: ReturnType<typeof setTimeout> | null = null;
        const finish: AcpPermissionResponder = (optionId) => {
            if (settled) return;
            settled = true;
            if (timer) clearTimeout(timer);
            const result = optionId
                ? { outcome: { outcome: 'selected', optionId } }
                : { outcome: { outcome: 'cancelled' } };
            this.writeMessage({ jsonrpc: '2.0', id, result });
        };
        timer = setTimeout(() => finish(null), this.options.permissionTimeoutMs ?? PERMISSION_TIMEOUT_MS);
        timer.unref?.();
        return finish;
    }

    private writeMessage(message: unknown): void {
        this.proc?.stdin?.write(JSON.stringify(message) + '\n');
    }

    /** 发请求并等待结果。返回 result；超时/出错 reject。 */
    request(method: string, params: Record<string, unknown>, timeoutMs?: number): Promise<unknown> {
        return new Promise<unknown>((resolve, reject) => {
            // 守卫仅查 proc：握手期间 state 是 'starting'，initialize 必须在 ready 前可发。
            // stale 时 proc 已被置 null（markStale/stop），自然拒绝。
            if (!this.proc) {
                reject(new Error('ACP 进程未就绪，无法发起请求'));
                return;
            }
            const id = this.nextId++;
            const timer = setTimeout(() => {
                this.pending.delete(id);
                reject(new Error(`ACP 请求超时: ${method}`));
            }, timeoutMs ?? this.options.timeoutMs);
            timer.unref?.();
            this.pending.set(id, { resolve, reject, timer });
            const body = JSON.stringify({ jsonrpc: '2.0', id, method, params });
            this.proc.stdin?.write(body + '\n');
        });
    }

    /** 单向通知（不等待响应）。用于 session/cancel 等。 */
    notify(method: string, params: Record<string, unknown>): void {
        if (!this.proc || !this.proc.stdin) return;
        this.proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n');
    }

    private async handshake(): Promise<void> {
        let attempt = 0;
        while (attempt < INIT_MAX_ATTEMPTS) {
            attempt++;
            try {
                await this.request('initialize', {
                    protocolVersion: 1,
                    clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
                    agentCapabilities: { loadSession: true, canLoadExistingSession: true },
                }, INIT_TIMEOUT_MS);
                return;
            } catch (e) {
                if (attempt >= INIT_MAX_ATTEMPTS) {
                    this.markStale(this.proc, null);
                    throw new Error(`ACP 握手失败（已重试 ${attempt} 次）: ${getErrorMessage(e)}`);
                }
                // 握手失败后进程可能已退出：重启进程再试
                this.failAll(new Error('握手失败，进程重启'));
                this.killProc();
                this.spawnProc();
                await sleep(INIT_RETRY_DELAYS_MS[attempt - 1] ?? 4_000);
            }
        }
    }

    private markStale(proc: ChildProcess | null, code: number | null): void {
        if (this.proc && proc && this.proc !== proc) return; // 已被新进程取代
        this.closed = true;
        this.state = 'stale';
        this.proc = null;
        this.options.onExit?.(code, this.errOut.substring(0, 300));
    }

    private failAll(err: Error): void {
        for (const [, pending] of this.pending) {
            clearTimeout(pending.timer);
            pending.reject(err);
        }
        this.pending.clear();
    }

    private killProc(): void {
        const proc = this.proc;
        if (!proc || !proc.pid) return;
        try {
            if (process.platform === 'win32' && proc.pid) {
                // 杀进程树，避免 .cmd shim 的 node 子进程残留占用 stdout（孤儿自愈）
                spawn('taskkill', ['/pid', String(proc.pid), '/T', '/F']);
                return;
            }
            // POSIX：detached 后自成进程组，负 pid 杀整组（proc.kill() 只杀主进程，遗留幽灵进程）
            const pid = proc.pid;
            if (pid) {
                try {
                    process.kill(-pid, 'SIGKILL');
                    return;
                } catch { /* 组信号失败，回退直杀 */ }
            }
            proc.kill();
        } catch { /* ignore */ }
    }

    /** 停止并释放进程（关闭 stdin → CLI 自退；Windows 再补进程树清理）。 */
    stop(): void {
        const proc = this.proc;
        if (!proc) {
            this.state = 'stale';
            return;
        }
        try {
            proc.stdin?.end();
        } catch { /* ignore */ }
        this.killProc();
        this.failAll(new Error('ACP 连接已关闭'));
        this.pending.clear();
        this.closed = true;
        this.state = 'stale';
        this.proc = null;
    }

    /** 当前 stderr 片段（用于错误文案）。 */
    getErrOut(): string {
        return this.errOut.substring(0, 300);
    }
}

function extractErrorDetail(error: unknown): string {
    if (isObject(error)) {
        const msg = error.message;
        if (typeof msg === 'string') return msg;
    }
    return typeof error === 'string' ? error : 'ACP 请求失败';
}

/** 从 session/request_permission 的 params 构造可读请求（P3a）。 */
function parsePermissionRequest(params: unknown): AcpPermissionRequest {
    const p = isObject(params) ? params : {};
    const toolCall = isObject(p.toolCall) ? p.toolCall : null;
    const meta = toolCall && isObject(toolCall._meta) ? toolCall._meta : null;
    const options: AcpPermissionOption[] = Array.isArray(p.options)
        ? p.options
            .filter(isObject)
            .map((o) => ({
                optionId: getString(o, 'optionId') ?? '',
                kind: getString(o, 'kind') ?? '',
                name: getString(o, 'name') ?? '',
            }))
            .filter((o) => o.optionId.length > 0)
        : [];
    const title = toolCall ? (getString(toolCall, 'title') ?? '') : '';
    const toolName = (meta ? getString(meta, 'codebuddy.ai/toolName') : undefined) || title || 'tool';
    return {
        sessionId: getString(p, 'sessionId') ?? '',
        toolName,
        toolCallId: toolCall ? (getString(toolCall, 'toolCallId') ?? '') : '',
        title,
        rawInput: toolCall ? toolCall.rawInput : undefined,
        options,
    };
}

function sleep(ms: number): Promise<void> {
    return new Promise((r) => setTimeout(r, ms));
}
