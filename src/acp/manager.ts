// ==================== ACP 会话进程管理器（P1） ====================
//
// 决策基线（用户已确认）：
// - **每会话一个常驻 ACP 进程**：Map<会话key, handle>，懒启动、空闲超时回收。
//   保留 v2.2.0 跨会话并发流式（会话 A 流式期间会话 B 可并行——各自独立进程）。
// - 缝合点：`sendMessage(sessionId, text, vaultPath)` 产出与 api.ts 相同的
//   `AsyncGenerator<StreamChunk>`，聊天视图 for-await 消费点零改动。
// - 自愈：进程 exit → 本轮出错误卡；下轮重启 + `session/load` 续上下文。
// - `Conversation.sessionId` 语义复用：ACP 模式下由 `session/new` 返回的真实 UUID
//   写回（done chunk 携带 acpSessionId），`--print` 下仍是 CLI `--session-id`。

import { AcpConnection, type AcpPermissionRequest, type AcpPermissionResponder } from './transport';
import { mapAcpEvent, parseToolCall, parsePromptFailure, extractModelCatalogFromSession, extractModelCatalogFromConfigUpdate } from './events';
import type { StreamChunk } from '../api';
import type { ModelInfo } from '../models';
import { isAuthFailureMessage } from '../chat/auth';
import { getErrorMessage, getString, isObject } from '../types';

/** 空闲回收阈值（无活跃 prompt 后多久 kill 进程） */
export const IDLE_TIMEOUT_MS = 10 * 60 * 1000;

/**
 * session/load 超时：旧会话可能属于其他知识库/已失效，加载会一直无响应。
 * 用短超时尽快回退 session/new，而不是让用户干等整轮 60 秒。
 */
export const SESSION_LOAD_TIMEOUT_MS = 8_000;

interface AcpHandle {
    /** ACP 会话真实 UUID（session/new 返回；重启后用 session/load 续接） */
    acpUuid: string;
    /** 进程连接（exit 后置 null，由 ensureLive 重生） */
    conn: AcpConnection | null;
    /** 该进程启动时用的 --model（newConnection 写入；模型变更后下轮据此重建进程） */
    model?: string;
    /** 本轮是否通过 session/new 新建（done chunk 需写回 acpSessionId） */
    justCreated: boolean;
    /** 当前进行中的轮次事件接收槽（单会话单轮串行） */
    activeRound: { sink: (update: unknown) => void } | null;
    /** 空闲回收定时器 */
    idleTimer: ReturnType<typeof setTimeout> | null;
    /** 会话工作目录（vault 根），session/new/load 用 */
    cwd?: string;
}

export interface AcpSessionManagerOptions {
    /** 解析后的 codebuddy 可执行路径 */
    scriptPath: string;
    /** 裸脚本场景 Node 路径（可选） */
    nodePath?: string;
    /** --permission-mode：default | acceptEdits | dontAsk | bypassPermissions */
    permissionMode: string;
    /** --model：'auto'（不传，跟随 CLI 默认）| 具体模型 id */
    model?: string;
    /** 轮级请求超时（毫秒，沿用插件 timeoutSeconds） */
    timeoutMs: number;
    /** P1.4：服务端权限请求已自动 cancelled，回调工具名（供 UI 提示） */
    onPermissionCancelled?: (toolName: string) => void;
    /**
     * P3a：交互审批通道。收到 session/request_permission 时调用；
     * 未提供时保持 P1 行为（自动取消 + onPermissionCancelled 提示）。
     */
    onPermissionRequest?: (request: AcpPermissionRequest, respond: AcpPermissionResponder) => void;
    /** P3a：审批应答超时（毫秒，默认见 transport.PERMISSION_TIMEOUT_MS） */
    permissionTimeoutMs?: number;
    /** session/load 超时（毫秒，默认 SESSION_LOAD_TIMEOUT_MS；测试可缩短） */
    sessionLoadTimeoutMs?: number;
    /** P4：收到实时模型目录（session/new 或 config_option_update）时回调 */
    onModelCatalog?: (models: ModelInfo[]) => void;
}

export class AcpSessionManager {
    private options: AcpSessionManagerOptions;
    /** 实时权限模式：设置项变更即时生效（新连接读取；已存活的连接保持旧值） */
    private permissionMode: string;
    /** 实时默认模型：新连接读取；已存活的连接保持旧模型 */
    private model: string;
    private handles = new Map<string, AcpHandle>();
    private cancelHandlers = new Map<string, () => void>();
    private disposed = false;

    constructor(options: AcpSessionManagerOptions) {
        this.options = options;
        this.permissionMode = options.permissionMode;
        this.model = options.model ?? 'auto';
    }

    /** 更新权限模式：影响之后建立的新 ACP 连接（老进程/存活会话不受影响）。 */
    setPermissionMode(mode: string): void {
        this.permissionMode = mode;
    }

    /** 更新默认模型：下一条消息前生效（ensureLive 检测模型变更即重建进程 + session/load 续接）。 */
    setModel(model: string): void {
        this.model = model || 'auto';
    }

    /** 每会话并发/串行无关的外部取消入口（chat 停止按钮 → api.cancel → 此处）。 */
    cancel(sessionId: string): void {
        this.cancelHandlers.get(sessionId)?.();
    }

    /**
     * 发送消息并流式返回（镜像 api.sendMessage 签名）。
     * 同会话串行由视图层发送队列保证；此处加 busy 守卫防重入。
     */
    async *sendMessage(sessionId: string, text: string, vaultPath?: string): AsyncGenerator<StreamChunk> {
        if (this.disposed) {
            yield { type: 'error', content: 'ACP 传输已关闭' };
            return;
        }

        let cancelled = false;
        let pendingResolve: ((r: IteratorResult<StreamChunk>) => void) | null = null;
        const chunkQueue: StreamChunk[] = [];
        let terminal: StreamChunk | null = null;
        /** prompt 已返回：事件队列清空后主循环据此收尾（终态 chunk 可能已直接交付） */
        let finished = false;
        /** 是否已交付过 done（session_end 先到时不重复交付） */
        let doneEmitted = false;
        const seenToolIds = new Set<string>();

        const handle = await this.ensureHandle(sessionId, vaultPath);
        await this.ensureLive(handle);
        if (handle.activeRound) {
            yield { type: 'error', content: '该会话已有进行中的请求，请等待完成后再发送' };
            return;
        }
        if (handle.idleTimer) {
            clearTimeout(handle.idleTimer);
            handle.idleTimer = null;
        }
        const acpUuid = handle.acpUuid;
        const isNewSession = handle.justCreated;
        handle.justCreated = false;

        // 取消注册：按传入 sessionId（chat 当前持有的 conv.sessionId）定向。
        // 点停止 → 发 session/cancel（进程保留）+ 唤醒主循环收尾。
        const cancelHandler = () => {
            cancelled = true;
            if (handle.conn && acpUuid) {
                handle.conn.notify('session/cancel', { sessionId: acpUuid });
            }
            if (pendingResolve) {
                pendingResolve({ value: { type: 'done', content: '' }, done: true });
                pendingResolve = null;
            }
        };
        this.cancelHandlers.set(sessionId, cancelHandler);

        // v2.7.1 空闲超时：连续无事件输出即判定卡死（替代固定总超时）。每次 enqueue 都刷新。
        const timeoutSeconds = Math.max(1, Math.round(this.options.timeoutMs / 1000));
        let timer: ReturnType<typeof setTimeout> | null = null;
        const armIdleTimer = () => {
            if (terminal || finished) return;
            if (timer) clearTimeout(timer);
            timer = setTimeout(() => {
                if (terminal || finished) return;
                if (handle.conn && acpUuid) handle.conn.notify('session/cancel', { sessionId: acpUuid });
                const errChunk: StreamChunk = {
                    type: 'error',
                    content: `请求超时（连续 ${timeoutSeconds} 秒无响应），请检查 CodeBuddy CLI 是否正常运行或尝试重试`,
                };
                if (pendingResolve) {
                    pendingResolve({ value: errChunk, done: true });
                    pendingResolve = null;
                } else {
                    terminal = errChunk;
                }
            }, this.options.timeoutMs);
            timer.unref?.();
        };

        // 事件 → chunk 分发（映射 + 工具卡按 toolCallId 去重）。
        const enqueue = (chunk: StreamChunk) => {
            if (cancelled || terminal) return;
            if (chunk.type === 'done') doneEmitted = true;
            armIdleTimer(); // 有事件产出即活跃，重置空闲计时
            if (pendingResolve) {
                pendingResolve({ value: chunk, done: false });
                pendingResolve = null;
            } else {
                chunkQueue.push(chunk);
            }
        };
        handle.activeRound = {
            sink: (update: unknown) => {
                if (cancelled || terminal) return;
                if (isToolCallUpdate(update)) {
                    const info = parseToolCall(update as Record<string, unknown>);
                    if (info) {
                        if (seenToolIds.has(info.toolCallId)) return;
                        seenToolIds.add(info.toolCallId);
                    }
                }
                const chunk = mapAcpEvent(update);
                if (chunk) {
                    // 新会话轮内所有 done chunk 都带 acpSessionId（消费者据此写回 Conversation.sessionId）。
                    // 注意：CLI 2.172 实测**不一定发 session_end**，所以真正的 done 也可能来自
                    // session/prompt 的 result（见下方 p.then 的终态交付）。
                    if (isNewSession && chunk.type === 'done') {
                        chunk.acpSessionId = acpUuid;
                    }
                    enqueue(chunk);
                }
            },
        };

        try {
            // 发送前武装空闲计时（之后每次事件产出都在 enqueue 里刷新）
            armIdleTimer();

            // 发 prompt；完成后置 terminal（done / error）
            const conn = handle.conn;
            if (!conn) throw new Error('ACP 进程不可用');
            const p = conn.request('session/prompt', {
                sessionId: acpUuid,
                prompt: [{ type: 'text', text }],
            });
            p.then((res: unknown) => {
                // 失败结果（登录过期实测：stopReason='refusal' + _meta errorMessage 401）：
                // 不能当 done——否则没有任何正文，聊天只能显示「无响应」。转成错误卡，
                // 由 chat 的登录失效识别给出「重新登录」引导。
                const failure = parsePromptFailure(res);
                const final: StreamChunk = failure
                    ? { type: 'error', content: failure }
                    : {
                        type: 'done',
                        content: '',
                        ...(isNewSession && acpUuid ? { acpSessionId: acpUuid } : {}),
                    };
                finished = true;
                // session_end 已经交付过 done → 不重复交付，直接收尾
                if (final.type === 'done' && doneEmitted) {
                    if (pendingResolve) {
                        pendingResolve({ value: undefined, done: true });
                        pendingResolve = null;
                    }
                    return;
                }
                if (pendingResolve) {
                    // 以「非终止」方式交付终态 chunk：消费者必须真正看到它（acpSessionId 写回依赖），
                    // 主循环随后由 finished 收尾。
                    pendingResolve({ value: final, done: false });
                    pendingResolve = null;
                } else {
                    terminal = final;
                }
            }).catch((e: unknown) => {
                const errChunk: StreamChunk = { type: 'error', content: getErrorMessage(e) };
                finished = true;
                if (pendingResolve) {
                    pendingResolve({ value: errChunk, done: false });
                    pendingResolve = null;
                } else {
                    terminal = errChunk;
                }
            });

            // 主循环（pull/push，同 api.ts 模式）
            while (true) {
                if (cancelled) break;
                if (chunkQueue.length > 0) {
                    const c = chunkQueue.shift();
                    if (c) yield c;
                    continue;
                }
                if (terminal) {
                    clearTimeout(timer);
                    yield terminal;
                    break;
                }
                if (finished) {
                    clearTimeout(timer);
                    break;
                }
                const next = await new Promise<IteratorResult<StreamChunk>>((r) => {
                    pendingResolve = r;
                });
                if (next.done) {
                    // 取消（done:true，无 chunk）或超时错误（err chunk）收尾
                    if (next.value?.type === 'error') yield next.value;
                    break;
                }
                yield next.value;
            }
            clearTimeout(timer);
        } finally {
            handle.activeRound = null;
            this.cancelHandlers.delete(sessionId);
            this.scheduleIdle(handle);
        }
    }

    /** 关闭全部 ACP 进程（Obsidian unload）。 */
    dispose(): void {
        this.disposed = true;
        for (const [, handler] of this.cancelHandlers) {
            handler();
        }
        this.cancelHandlers.clear();
        for (const handle of this.handles.values()) {
            if (handle.idleTimer) clearTimeout(handle.idleTimer);
            handle.conn?.stop();
            handle.conn = null;
        }
        this.handles.clear();
    }

    // ==================== 内部 ====================

    /**
     * 取/建会话句柄。key = 插件侧 sessionId（可能是 session/new 前的占位 UUID，
     * 也可能是已写回的 ACP UUID）：按 key 直查 → 按 acpUuid 反查（别名）→ 新建。
     */
    private async ensureHandle(key: string, vaultPath?: string): Promise<AcpHandle> {
        let handle = this.handles.get(key);
        if (handle) return handle;

        // 反查：上一轮 session/new 写回后，后续 key 已是 acpUuid（别名复用同一进程）
        for (const [, h] of this.handles) {
            if (h.acpUuid === key) {
                this.handles.set(key, h);
                return h;
            }
        }

        // 新建：懒 spawn + 握手 + 会话建立
        handle = this.createHandle(key, vaultPath);
        this.handles.set(key, handle);
        try {
            await handle.conn?.start();
        } catch (e) {
            this.handles.delete(key);
            throw new Error(`ACP 启动失败: ${getErrorMessage(e)}`);
        }

        // 会话：key 形如 UUID 时先试 session/load（续接持久会话，含 Obsidian 重启后）；
        // 失败（会话不存在）→ session/new 全新开始。
        const conn = handle.conn;
        if (!conn) throw new Error('ACP 进程不可用');
        const isUuid = /^[0-9a-fA-F-]{36}$/.test(key);
        if (isUuid) {
            try {
                const loaded = await conn.request('session/load', { sessionId: key, cwd: vaultPath ?? '', mcpServers: [] }, this.sessionLoadTimeout());
                handle.acpUuid = key;
                this.notifyModelCatalog(extractModelCatalogFromSession(loaded));
                return handle;
            } catch {
                // 会话不存在 → 落到 session/new
            }
        }
        const res = await conn.request('session/new', { cwd: vaultPath ?? '', mcpServers: [] });
        handle.acpUuid = getString(isObject(res) ? res : {}, 'sessionId') ?? '';
        if (!handle.acpUuid) {
            this.handles.delete(key);
            throw new Error('ACP 会话创建失败：未返回 sessionId');
        }
        this.notifyModelCatalog(extractModelCatalogFromSession(res));
        handle.justCreated = true;
        return handle;
    }

    /** 保证句柄的进程存活：模型变更优先热切换（P4），CLI 不支持时回退重建 + session/load。 */
    private async ensureLive(handle: AcpHandle): Promise<void> {
        const modelChanged = handle.model !== this.model;

        if (handle.conn && handle.conn.isAlive()) {
            if (!modelChanged) return;
            // P4：优先 session/set_config_option 热切换模型，不重启进程（CLI 2.18x 实测支持）。
            // 'auto' 不是合法 config 值（它表示「跟随 CLI 默认」），直接走重建。
            if (this.model && this.model !== 'auto' && handle.acpUuid) {
                try {
                    await handle.conn.request('session/set_config_option', {
                        sessionId: handle.acpUuid,
                        configId: 'model',
                        value: this.model,
                    }, Math.min(this.options.timeoutMs, 5000));
                    handle.model = this.model;
                    return;
                } catch {
                    // 旧版本 CLI 不支持 / 请求失败 → 回退重建（保上下文）
                }
            }
        }

        if (handle.conn) {
            handle.conn.stop();
        }
        handle.conn = this.newConnection(handle);
        await handle.conn.start();

        // 有已知 acpUuid → session/load 续上下文；失败则新开
        if (handle.acpUuid) {
            try {
                await handle.conn.request('session/load', { sessionId: handle.acpUuid, cwd: handle.cwd ?? '', mcpServers: [] }, this.sessionLoadTimeout());
            } catch {
                const res = await handle.conn.request('session/new', { cwd: handle.cwd ?? '', mcpServers: [] });
                const fresh = getString(isObject(res) ? res : {}, 'sessionId') ?? '';
                handle.acpUuid = fresh || handle.acpUuid;
                handle.justCreated = Boolean(fresh);
            }
        }
    }

    private createHandle(key: string, vaultPath?: string): AcpHandle {
        const handle: AcpHandle = {
            acpUuid: '',
            conn: null,
            justCreated: false,
            activeRound: null,
            idleTimer: null,
            cwd: vaultPath,
        };
        handle.conn = this.newConnection(handle);
        return handle;
    }

    /** session/load 使用的超时：配置值/默认 8s，且不超过轮级 timeout（测试用小 timeout 也能快速回退）。 */
    private sessionLoadTimeout(): number {
        const configured = this.options.sessionLoadTimeoutMs ?? SESSION_LOAD_TIMEOUT_MS;
        return Math.min(configured, this.options.timeoutMs);
    }

    /** 每个进程绑定自己的 handle：事件/退出直接路由到该 handle，不做 cwd 匹配。 */
    private newConnection(handle: AcpHandle): AcpConnection {
        handle.model = this.model;
        let conn: AcpConnection;
        conn = new AcpConnection({
            scriptPath: this.options.scriptPath,
            nodePath: this.options.nodePath,
            permissionMode: this.permissionMode,
            model: this.model,
            cwd: handle.cwd,
            timeoutMs: this.options.timeoutMs,
            onSessionUpdate: (update: unknown) => {
                // P4：config_option_update 里带 model options（实时目录）→ 先回调，再交聊天视图
                this.notifyModelCatalog(extractModelCatalogFromConfigUpdate(update));
                handle.activeRound?.sink(update);
            },
            onExit: () => {
                // 仅当退出的仍是当前连接时置空（避免旧连接 exit 误伤已被替换的新连接）
                if (handle.conn === conn) handle.conn = null;
            },
            onPermissionRequest: (request: AcpPermissionRequest, respond: AcpPermissionResponder) => {
                if (this.options.onPermissionRequest) {
                    this.options.onPermissionRequest(request, respond);
                    return;
                }
                // P3a 默认（无 UI）：保持 P1 行为——立即取消并提示
                respond(null);
                this.options.onPermissionCancelled?.(request.toolName);
            },
            permissionTimeoutMs: this.options.permissionTimeoutMs,
        });
        return conn;
    }

    private scheduleIdle(handle: AcpHandle): void {
        if (handle.idleTimer) clearTimeout(handle.idleTimer);
        handle.idleTimer = setTimeout(() => {
            handle.conn?.stop();
            handle.conn = null;
            handle.idleTimer = null;
        }, IDLE_TIMEOUT_MS);
        handle.idleTimer.unref?.();
    }

    /**
     * 登录真实探测（2.9.2）：只握手不足——实测登录过期时 `session/new` 仍成功，
     * 401 在 `session/prompt` 才报。用一条极短 prompt 验证（模型由调用方指定为免费模型）：
     * ok / auth（401）/ unknown（超时、其他错误）。
     */
    async probePrompt(vaultPath?: string): Promise<'ok' | 'auth' | 'unknown'> {
        const timeout = Math.min(this.options.timeoutMs > 0 ? this.options.timeoutMs : 20_000, 20_000);
        const conn = new AcpConnection({
            scriptPath: this.options.scriptPath,
            nodePath: this.options.nodePath,
            permissionMode: this.permissionMode,
            model: this.model,
            cwd: vaultPath,
            timeoutMs: timeout,
            onSessionUpdate: () => {},
            onExit: () => {},
        });
        try {
            await conn.start();
            const newRes = await conn.request('session/new', {
                cwd: vaultPath ?? '',
                mcpServers: [],
            }, timeout);
            const sessionId = getString(isObject(newRes) ? newRes : {}, 'sessionId') ?? '';
            if (!sessionId) return 'unknown';
            const res = await conn.request('session/prompt', {
                sessionId,
                prompt: [{ type: 'text', text: 'hi' }],
            }, timeout);
            const failure = parsePromptFailure(res);
            if (failure) return isAuthFailureMessage(failure) ? 'auth' : 'unknown';
            return 'ok';
        } catch (e) {
            return isAuthFailureMessage(getErrorMessage(e)) ? 'auth' : 'unknown';
        } finally {
            conn.stop();
        }
    }

    /** 收到实时模型目录时回调（空数组不回调，避免把 UI 刷成空）。 */
    private notifyModelCatalog(models: ModelInfo[] | null): void {
        if (models && models.length > 0) {
            this.options.onModelCatalog?.(models);
        }
    }

    /**
     * P4：单独拉取一次实时模型目录（只握手 + session/new，不发 prompt、不耗模型额度）。
     * 用于设置页「刷新模型列表」以及 print 模式用户获取实时清单。临时连接用完即关。
     */
    async fetchModelCatalog(vaultPath?: string, timeoutMs?: number): Promise<ModelInfo[] | null> {
        const perRequestTimeout = timeoutMs ?? Math.min(this.options.timeoutMs, 15_000);
        const conn = new AcpConnection({
            scriptPath: this.options.scriptPath,
            nodePath: this.options.nodePath,
            permissionMode: this.permissionMode,
            model: this.model,
            cwd: vaultPath,
            timeoutMs: perRequestTimeout,
            onSessionUpdate: () => {},
            onExit: () => {},
        });
        try {
            await conn.start();
            const res = await conn.request('session/new', {
                cwd: vaultPath ?? '',
                mcpServers: [],
            }, perRequestTimeout);
            const catalog = extractModelCatalogFromSession(res);
            this.notifyModelCatalog(catalog);
            return catalog;
        } finally {
            conn.stop();
        }
    }
}

// ==================== 辅助 ====================

function isToolCallUpdate(update: unknown): boolean {
    return isObject(update) && update.sessionUpdate === 'tool_call';
}
