import { AcpSessionManager } from '../../src/acp/manager';
import type { StreamChunk } from '../../src/api';
import { createFakeAcp, sessionUpdate, type FakeServer } from './fake-server';

// 假服务端：脚本化模拟 ACP 服务端。process.platform 假成 linux，
// 让 killProc 走 proc.kill()（避免 Windows 分支 spawn taskkill 污染假服务端）。
const ORIG_PLATFORM = process.platform;

let seq = 0;
let seqScoped: { loadFail: boolean } = { loadFail: false };

function createServer(opts?: { loadFail?: boolean }) {
    seqScoped = { loadFail: opts?.loadFail ?? false };
    return createFakeAcp({
        onRequest: (req, respond, emit) => {
            switch (req.method) {
                case 'initialize':
                    respond({ protocolVersion: 1 });
                    return;
                case 'session/new':
                    respond({ sessionId: `acp-uuid-${++seq}` });
                    return;
                case 'session/load':
                    if (seqScoped.loadFail) {
                        respond(undefined, { code: -32002, message: 'Session not found' });
                    } else {
                        respond({ sessionId: req.params.sessionId });
                    }
                    return;
                case 'session/prompt': {
                    emit(sessionUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '好的，收到' } }));
                    emit(sessionUpdate({
                        sessionUpdate: 'tool_call',
                        toolCallId: 't1',
                        status: 'pending',
                        rawInput: { command: 'pwd' },
                        title: '`pwd`',
                        kind: 'execute',
                        _meta: { 'codebuddy.ai/toolName': 'Bash', 'codebuddy.ai/toolArgumentsComplete': true },
                    }));
                    emit(sessionUpdate({ sessionUpdate: 'session_end' }));
                    respond({});
                    return;
                }
                // session/cancel 等通知：不响应
            }
        },
    });
}

function makeManager(opts?: { loadFail?: boolean }) {
    const { server } = createServer(opts);
    const manager = new AcpSessionManager({
        scriptPath: 'codebuddy',
        permissionMode: 'acceptEdits',
        timeoutMs: 500,
    });
    return { server, manager };
}

function emitText(server: FakeServer, text: string): void {
    server.emit(sessionUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } }));
}
function emitTool(server: FakeServer): void {
    server.emit(sessionUpdate({
        sessionUpdate: 'tool_call',
        toolCallId: 't1',
        status: 'pending',
        rawInput: { command: 'pwd' },
        title: '`pwd`',
        kind: 'execute',
        _meta: { 'codebuddy.ai/toolName': 'Bash', 'codebuddy.ai/toolArgumentsComplete': true },
    }));
}
function emitEnd(server: FakeServer): void {
    server.emit(sessionUpdate({ sessionUpdate: 'session_end' }));
}

/** 消费整个异步生成器，返回全部 chunk。 */
async function drain(gen: AsyncGenerator<StreamChunk>): Promise<StreamChunk[]> {
    const chunks: StreamChunk[] = [];
    for await (const c of gen) chunks.push(c);
    return chunks;
}

beforeEach(() => {
    seq = 0;
    Object.defineProperty(process, 'platform', { value: 'linux', configurable: true });
});
afterEach(() => {
    Object.defineProperty(process, 'platform', { value: ORIG_PLATFORM, configurable: true });
});

describe('AcpSessionManager 事件产出与写回', () => {
    it('sendMessage：session/new → prompt → 事件流 → done 带 acpSessionId（写回）', async () => {
        const { server, manager } = makeManager();
        try {
            const chunks = await drain(manager.sendMessage('sess-1', '你好', '/vault'));
            expect(chunks.map((c) => c.type)).toEqual(['text', 'tool', 'done']);
            expect(chunks[0]).toEqual({ type: 'text', content: '好的，收到' });
            expect(chunks[1]).toMatchObject({ type: 'tool', toolName: 'Bash', toolDetail: '`pwd`' });
            expect(chunks[2]).toMatchObject({ type: 'done', acpSessionId: 'acp-uuid-1' });

            // 协议形状：session/new 带 cwd + mcpServers；prompt 带 sessionId
            const newReq = server.requests.find((r) => r.method === 'session/new') as any;
            expect(newReq.params.cwd).toBe('/vault');
            expect(newReq.params.mcpServers).toEqual([]);
            const promptReq = server.requests.find((r) => r.method === 'session/prompt') as any;
            expect(promptReq.params.sessionId).toBe('acp-uuid-1');
            expect(promptReq.params.prompt).toEqual([{ type: 'text', text: '你好' }]);
        } finally {
            server.restore();
            manager.dispose();
        }
    });

    it('第二轮以 acpUuid 作为 key → 别名复用同一进程，无 session/new，done 不再写回', async () => {
        const { server, manager } = makeManager();
        try {
            await drain(manager.sendMessage('sess-1', '第一轮', '/vault'));
            const before = server.requests.filter((r) => r.method === 'session/new').length;
            expect(before).toBe(1);

            const chunks = await drain(manager.sendMessage('acp-uuid-1', '第二轮', '/vault'));
            const done = chunks.find((c) => c.type === 'done');
            expect(done && done.acpSessionId).toBeUndefined();
            expect(server.requests.filter((r) => r.method === 'session/new').length).toBe(1);
            expect(server.requests.filter((r) => r.method === 'session/prompt').length).toBe(2);
        } finally {
            server.restore();
            manager.dispose();
        }
    });

    it('两个会话并发 → 两个独立进程（spawn 两次），互不干扰', async () => {
        const { server, manager } = makeManager();
        try {
            const g1 = manager.sendMessage('a', '甲', '/vault');
            const g2 = manager.sendMessage('b', '乙', '/vault');
            const [c1, c2] = await Promise.all([drain(g1), drain(g2)]);
            expect(c1.some((c) => c.type === 'done')).toBe(true);
            expect(c2.some((c) => c.type === 'done')).toBe(true);
            // 每个会话一次 session/new（两个独立进程）
            expect(server.requests.filter((r) => r.method === 'session/new').length).toBe(2);
        } finally {
            server.restore();
            manager.dispose();
        }
    });

    it('同会话 busy 守卫：轮进行中再发 → 错误卡提示等待', async () => {
        const { server, manager } = makeManager();
        try {
            const g1 = manager.sendMessage('sess-1', '第一轮', '/vault');
            await g1.next(); // 启动第一轮（activeRound 已占位）

            const g2 = manager.sendMessage('sess-1', '第二轮', '/vault');
            const r = await g2.next();
            expect(r.done).toBe(false);
            expect(r.value).toMatchObject({ type: 'error' });
            expect(String((r.value as StreamChunk).content)).toMatch(/进行中/);

            await drain(g1);
        } finally {
            server.restore();
            manager.dispose();
        }
    });
});

describe('AcpSessionManager 取消与自愈', () => {
    it('cancel → 发 session/cancel 通知，进程保留，生成器正常收尾', async () => {
        const { server, manager } = makeManager();
        try {
            const gen = manager.sendMessage('sess-1', '你好', '/vault');
            const first = await gen.next();
            expect(first.done).toBe(false);

            manager.cancel('sess-1');
            await drain(gen);

            const cancels = server.requests.filter((r) => r.method === 'session/cancel');
            expect(cancels.length).toBeGreaterThanOrEqual(1);
            expect((cancels[0] as any).params.sessionId).toBe('acp-uuid-1');
            // 进程未死：还能复用（下一轮不发 session/new）
            const before = server.requests.filter((r) => r.method === 'session/new').length;
            await drain(manager.sendMessage('acp-uuid-1', '再来', '/vault'));
            expect(server.requests.filter((r) => r.method === 'session/new').length).toBe(before);
        } finally {
            server.restore();
            manager.dispose();
        }
    });

    it('进程中途 exit → 本轮错误卡；下一轮自愈：重生 + session/load 续上下文', async () => {
        const { server, manager } = makeManager();
        try {
            await drain(manager.sendMessage('sess-1', '第一轮', '/vault'));
            const spawnsBefore = server.requests.filter((r) => r.method === 'initialize').length;

            // kill 进程（异步 close → manager onExit 置 conn=null）
            server.exit(1);

            const chunks = await drain(manager.sendMessage('sess-1', '第二轮', '/vault'));
            // 自愈成功：拿到正常 done，且因为 load 续接（非新建），done 不带 acpSessionId
            const done = chunks.find((c) => c.type === 'done');
            expect(done).toBeTruthy();
            expect(done && done.acpSessionId).toBeUndefined();

            // 重新握手（重生）+ session/load 带原 UUID
            expect(server.requests.filter((r) => r.method === 'initialize').length).toBeGreaterThan(spawnsBefore);
            const load = server.requests.find((r) => r.method === 'session/load') as any;
            expect(load).toBeTruthy();
            expect(load.params.sessionId).toBe('acp-uuid-1');
        } finally {
            server.restore();
            manager.dispose();
        }
    });

    it('session/load 失败（会话不存在）→ 兜底 session/new，done 写回新 UUID', async () => {
        const { server, manager } = makeManager({ loadFail: true });
        try {
            await drain(manager.sendMessage('sess-1', '第一轮', '/vault'));
            server.exit(1);

            const chunks = await drain(manager.sendMessage('sess-1', '第二轮', '/vault'));
            const done = chunks.find((c) => c.type === 'done');
            expect(done && done.acpSessionId).toBe('acp-uuid-2');
            expect(server.requests.filter((r) => r.method === 'session/new').length).toBe(2);
        } finally {
            server.restore();
            manager.dispose();
        }
    });

    it('dispose 后 sendMessage → 错误卡（传输已关闭）', async () => {
        const { server, manager } = makeManager();
        try {
            manager.dispose();
            const gen = manager.sendMessage('sess-1', '你好', '/vault');
            const r = await gen.next();
            expect(r.value).toEqual({ type: 'error', content: 'ACP 传输已关闭' });
        } finally {
            server.restore();
        }
    });
});

describe('AcpSessionManager 模型传递（v2.6.0）', () => {
    it('构造传 model → spawn 参数含 --model <id>', async () => {
        const { server, spawnMock } = createFakeAcp({
            onRequest: (req, respond) => {
                switch (req.method) {
                    case 'initialize': respond({ protocolVersion: 1 }); return;
                    case 'session/new': respond({ sessionId: 'm-uuid' }); return;
                    case 'session/prompt': emitEnd(server); respond({}); return;
                }
            },
        });
        const manager = new AcpSessionManager({
            scriptPath: 'codebuddy',
            permissionMode: 'acceptEdits',
            model: 'hy3',
            timeoutMs: 500,
        });
        try {
            await drain(manager.sendMessage('sess-1', '你好', '/vault'));
            const args = spawnMock.mock.calls[0][1] as string[];
            expect(args).toContain('--model');
            expect(args[args.indexOf('--model') + 1]).toBe('hy3');
        } finally {
            server.restore();
            manager.dispose();
        }
    });

    it('setModel 更新：下一条消息重建进程，用新模型 + session/load 续接（切换即全生效）', async () => {
        const { server, spawnMock } = createFakeAcp({
            onRequest: (req, respond) => {
                switch (req.method) {
                    case 'initialize': respond({ protocolVersion: 1 }); return;
                    case 'session/new': respond({ sessionId: 'm-uuid' }); return;
                    case 'session/load': respond({ sessionId: req.params.sessionId }); return;
                    case 'session/prompt':
                        emitEnd(server);
                        respond({});
                        return;
                }
            },
        });
        const manager = new AcpSessionManager({
            scriptPath: 'codebuddy',
            permissionMode: 'acceptEdits',
            model: 'hy3',
            timeoutMs: 500,
        });
        try {
            // 第一轮：进程带 --model hy3，session/new 建会话
            await drain(manager.sendMessage('sess-1', '第一轮', '/vault'));
            const firstArgs = spawnMock.mock.calls[0][1] as string[];
            expect(firstArgs[firstArgs.indexOf('--model') + 1]).toBe('hy3');

            // 改模型：同会话下一条消息 → 进程重建，带新模型
            manager.setModel('glm-5.3');
            const spawnsBefore = spawnMock.mock.calls.length;
            const chunks = await drain(manager.sendMessage('m-uuid', '第二轮', '/vault'));

            // 重建：spawn 次数 +1，新 args 带新模型
            expect(spawnMock.mock.calls.length).toBe(spawnsBefore + 1);
            const lastArgs = spawnMock.mock.calls[spawnMock.mock.calls.length - 1][1] as string[];
            expect(lastArgs[lastArgs.indexOf('--model') + 1]).toBe('glm-5.3');

            // session/load 续接（非新建）→ done 不带 acpSessionId，load 带原 UUID
            const done = chunks.find((c) => c.type === 'done');
            expect(done && done.acpSessionId).toBeUndefined();
            const loads = server.requests.filter((r) => r.method === 'session/load');
            expect(loads.length).toBe(1);
            expect((loads[0] as any).params.sessionId).toBe('m-uuid');
        } finally {
            server.restore();
            manager.dispose();
        }
    });

    it("setModel('') / setModel(undefined) → 回落 auto，spawn 不含 --model", async () => {
        const { server, spawnMock } = createFakeAcp({
            onRequest: (req, respond) => {
                switch (req.method) {
                    case 'initialize': respond({ protocolVersion: 1 }); return;
                    case 'session/new': respond({ sessionId: 'm-uuid' }); return;
                    case 'session/prompt': emitEnd(server); respond({}); return;
                }
            },
        });
        const manager = new AcpSessionManager({
            scriptPath: 'codebuddy',
            permissionMode: 'acceptEdits',
            timeoutMs: 500,
        });
        try {
            await drain(manager.sendMessage('sess-1', '你好', '/vault'));
            expect((spawnMock.mock.calls[0][1] as string[])).not.toContain('--model');

            // 设空 → 回落 auto，进程死后重生仍不带 --model
            manager.setModel('');
            server.exit(1);
            await drain(manager.sendMessage('m-uuid', '再来', '/vault'));
            expect((spawnMock.mock.calls[spawnMock.mock.calls.length - 1][1] as string[])).not.toContain('--model');
        } finally {
            server.restore();
            manager.dispose();
        }
    });

    it("model 未传 → spawn 参数不含 --model（跟随 CLI 默认）", async () => {
        const { server, spawnMock } = createFakeAcp({
            onRequest: (req, respond) => {
                switch (req.method) {
                    case 'initialize': respond({ protocolVersion: 1 }); return;
                    case 'session/new': respond({ sessionId: 'm-uuid' }); return;
                    case 'session/prompt': emitEnd(server); respond({}); return;
                }
            },
        });
        const manager = new AcpSessionManager({
            scriptPath: 'codebuddy',
            permissionMode: 'acceptEdits',
            timeoutMs: 500,
        });
        try {
            await drain(manager.sendMessage('sess-1', '你好', '/vault'));
            const args = spawnMock.mock.calls[0][1] as string[];
            expect(args).not.toContain('--model');
        } finally {
            server.restore();
            manager.dispose();
        }
    });
});

// 实测抓包（2026-11-26，登录过期）：session/prompt 正常 resolve 但 stopReason='refusal'，
// 详细错误在 _meta['codebuddy.ai/errorMessage']。以前被当成 done → 聊天只能显示「无响应」。
describe('AcpSessionManager 失败结果（登录过期）', () => {
    it('stopReason=refusal + errorMessage → 产出 error chunk，而不是静默 done', async () => {
        const errorMessage = JSON.stringify({
            code: -32000,
            message: 'Authentication required',
            data: {
                statusCode: 401,
                details: '401 Authentication required. Please use /login command to sign in to your account',
                code: 401,
                category: 'auth',
            },
        });
        const { server } = createFakeAcp({
            onRequest: (req, respond) => {
                switch (req.method) {
                    case 'initialize':
                        respond({ protocolVersion: 1 });
                        return;
                    case 'session/new':
                        respond({ sessionId: 'acp-auth-1' });
                        return;
                    case 'session/prompt':
                        respond({
                            stopReason: 'refusal',
                            userMessageId: 'u1',
                            _meta: {
                                'codebuddy.ai/errorMessage': errorMessage,
                                'codebuddy.ai/outcome': 'FAILED_MODEL_REQUEST',
                            },
                        });
                        return;
                }
            },
        });
        const manager = new AcpSessionManager({
            scriptPath: 'codebuddy',
            permissionMode: 'acceptEdits',
            timeoutMs: 500,
        });
        try {
            const chunks = await drain(manager.sendMessage('sess-auth', 'hi'));
            expect(chunks).toHaveLength(1);
            expect(chunks[0].type).toBe('error');
            expect(chunks[0].content).toContain('Authentication required');
            expect(chunks[0].content).toContain('/login');
        } finally {
            server.restore();
            manager.dispose();
        }
    });
});

// 真实 CLI 2.172 实测：正常一轮可能**不发送 session_end**，done 只能来自 session/prompt 的 result。
// 以前的实现把终态当生成器返回值吞掉 → 消费者收不到 done → acpSessionId 无法写回（重启后续接丢失）。
describe('AcpSessionManager 终态交付（无 session_end）', () => {
    it('prompt 正常返回但无 session_end → 仍交付 done（带 acpSessionId）', async () => {
        const { server } = createFakeAcp({
            onRequest: (req, respond, emit) => {
                switch (req.method) {
                    case 'initialize':
                        respond({ protocolVersion: 1 });
                        return;
                    case 'session/new':
                        respond({ sessionId: 'acp-noend-1' });
                        return;
                    case 'session/prompt':
                        emit(sessionUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '正常' } }));
                        respond({ stopReason: 'end_turn', _meta: { 'codebuddy.ai/outcome': 'SUCCESS' } });
                        return;
                }
            },
        });
        const manager = new AcpSessionManager({
            scriptPath: 'codebuddy',
            permissionMode: 'acceptEdits',
            timeoutMs: 500,
        });
        try {
            const chunks = await drain(manager.sendMessage('sess-noend', 'hi'));
            expect(chunks.map((c) => c.type)).toEqual(['text', 'done']);
            expect(chunks[1]).toMatchObject({ type: 'done', acpSessionId: 'acp-noend-1' });
        } finally {
            server.restore();
            manager.dispose();
        }
    });
});

// P1.4：服务端权限请求在 manager 层把工具名抛给 UI（transport 已自动回 cancelled）。
describe('AcpSessionManager 权限请求兜底', () => {
    it('prompt 期间收到 session/request_permission → 回调 onPermissionCancelled', async () => {
        const toolNames: string[] = [];
        const { server } = createFakeAcp({
            onRequest: (req, respond, emit) => {
                switch (req.method) {
                    case 'initialize':
                        respond({ protocolVersion: 1 });
                        return;
                    case 'session/new':
                        respond({ sessionId: 'acp-perm-1' });
                        return;
                    case 'session/prompt':
                        emit({
                            jsonrpc: '2.0',
                            id: 0,
                            method: 'session/request_permission',
                            params: {
                                sessionId: 'acp-perm-1',
                                options: [{ kind: 'allow_once', name: 'Allow', optionId: 'allow' }],
                                toolCall: { toolCallId: 't1', title: 'Bash', _meta: { 'codebuddy.ai/toolName': 'Bash' } },
                            },
                        });
                        respond({ stopReason: 'end_turn' });
                        return;
                }
            },
        });
        const manager = new AcpSessionManager({
            scriptPath: 'codebuddy',
            permissionMode: 'default',
            timeoutMs: 500,
            onPermissionCancelled: (n) => toolNames.push(n),
        });
        try {
            await drain(manager.sendMessage('sess-perm', 'hi'));
            expect(toolNames).toEqual(['Bash']);
        } finally {
            server.restore();
            manager.dispose();
        }
    });
});

// ==================== P4：实时模型目录 + 热切换 ====================

describe('AcpSessionManager P4 模型热切换', () => {
    it('模型变更优先 session/set_config_option，不重启进程', async () => {
        const { server, spawnMock } = createFakeAcp({
            onRequest: (req, respond) => {
                switch (req.method) {
                    case 'initialize':
                        respond({ protocolVersion: 1 });
                        return;
                    case 'session/new':
                        respond({
                            sessionId: 'acp-switch-1',
                            models: { availableModels: [{ modelId: 'hy4flash-free', name: 'Hy4 flash', description: 'x0.00 credits', _meta: { credits: 'x0.00 credits' } }] },
                        });
                        return;
                    case 'session/set_config_option':
                        respond({ configOptions: [{ id: 'model', currentValue: req.params.value }] });
                        return;
                    case 'session/prompt':
                        respond({ stopReason: 'end_turn' });
                        return;
                }
            },
        });
        const manager = new AcpSessionManager({
            scriptPath: 'codebuddy',
            permissionMode: 'acceptEdits',
            timeoutMs: 500,
            model: 'hy4flash-free',
        });
        try {
            await drain(manager.sendMessage('sess-switch', 'one', '/v'));
            manager.setModel('hy4std');
            await drain(manager.sendMessage('sess-switch', 'two', '/v'));

            expect(spawnMock.mock.calls.length).toBe(1);
            const setReq = server.requests.find((r) => r.method === 'session/set_config_option') as any;
            expect(setReq).toBeTruthy();
            expect(setReq.params).toEqual({ sessionId: 'acp-switch-1', configId: 'model', value: 'hy4std' });
            expect(server.requests.filter((r) => r.method === 'session/prompt').length).toBe(2);
        } finally {
            server.restore();
            manager.dispose();
        }
    });

    it('set_config_option 不支持 → 回退重建进程，新进程带新 --model', async () => {
        let seq = 0;
        const { server, spawnMock } = createFakeAcp({
            onRequest: (req, respond) => {
                switch (req.method) {
                    case 'initialize':
                        respond({ protocolVersion: 1 });
                        return;
                    case 'session/new':
                        respond({ sessionId: `acp-fb-${++seq}` });
                        return;
                    case 'session/load':
                        respond({ sessionId: req.params.sessionId });
                        return;
                    case 'session/set_config_option':
                        respond(undefined, { code: -32601, message: 'Method not found' });
                        return;
                    case 'session/prompt':
                        respond({ stopReason: 'end_turn' });
                        return;
                }
            },
        });
        const manager = new AcpSessionManager({
            scriptPath: 'codebuddy',
            permissionMode: 'acceptEdits',
            timeoutMs: 500,
            model: 'hy4flash-free',
        });
        try {
            await drain(manager.sendMessage('sess-fb', 'one', '/v'));
            manager.setModel('hy4std');
            await drain(manager.sendMessage('sess-fb', 'two', '/v'));

            expect(spawnMock.mock.calls.length).toBe(2);
            const args2 = spawnMock.mock.calls[1][1] as string[];
            expect(args2).toContain('--model');
            expect(args2[args2.indexOf('--model') + 1]).toBe('hy4std');
        } finally {
            server.restore();
            manager.dispose();
        }
    });
});

describe('AcpSessionManager P4 目录回调与单独拉取', () => {
    it('session/new 与 config_option_update → onModelCatalog', async () => {
        const catalogs: any[] = [];
        const { server } = createFakeAcp({
            onRequest: (req, respond, emit) => {
                switch (req.method) {
                    case 'initialize':
                        respond({ protocolVersion: 1 });
                        return;
                    case 'session/new':
                        respond({
                            sessionId: 'acp-cat',
                            models: { availableModels: [{ modelId: 'hy4flash-free', name: 'Hy4 flash', description: 'x0.00 credits', _meta: { credits: 'x0.00 credits' } }] },
                        });
                        return;
                    case 'session/prompt':
                        emit(sessionUpdate({
                            sessionUpdate: 'config_option_update',
                            configOptions: [{ id: 'model', options: [{ value: 'hy4std', name: 'Hy4', description: 'x0.29 credits' }] }],
                        }));
                        respond({ stopReason: 'end_turn' });
                        return;
                }
            },
        });
        const manager = new AcpSessionManager({
            scriptPath: 'codebuddy',
            permissionMode: 'acceptEdits',
            timeoutMs: 500,
            onModelCatalog: (m) => catalogs.push(m),
        });
        try {
            await drain(manager.sendMessage('sess-cat', 'hi', '/v'));
            expect(catalogs.length).toBeGreaterThanOrEqual(2);
            expect(catalogs[0][0]).toMatchObject({ id: 'hy4flash-free', free: true, source: 'acp' });
            expect(catalogs[1][0]).toMatchObject({ id: 'hy4std', free: false, credits: 0.29 });
        } finally {
            server.restore();
            manager.dispose();
        }
    });

    it('fetchModelCatalog：只握手 + session/new，返回目录', async () => {
        const { server, spawnMock } = createFakeAcp({
            onRequest: (req, respond) => {
                if (req.method === 'initialize') respond({ protocolVersion: 1 });
                if (req.method === 'session/new') {
                    respond({
                        sessionId: 'acp-fetch',
                        models: { availableModels: [{ modelId: 'x', name: 'X', description: 'x0.00 credits' }] },
                    });
                }
            },
        });
        const manager = new AcpSessionManager({
            scriptPath: 'codebuddy',
            permissionMode: 'acceptEdits',
            timeoutMs: 500,
        });
        try {
            const models = await manager.fetchModelCatalog('/v');
            expect(models?.[0]).toMatchObject({ id: 'x', name: 'X', free: true, source: 'acp' });
            expect(spawnMock.mock.calls.length).toBe(1);
        } finally {
            server.restore();
            manager.dispose();
        }
    });
});

// P3a：交互审批通道（管理器把 session/request_permission 转给上层）
describe('AcpSessionManager P3a 审批通道', () => {
    it('设置 onPermissionRequest → 请求转发，并按选择回 selected', async () => {
        let seen: any = null;
        const { server } = createFakeAcp({
            onRequest: (req, respond, emit) => {
                switch (req.method) {
                    case 'initialize':
                        respond({ protocolVersion: 1 });
                        return;
                    case 'session/new':
                        respond({ sessionId: 'acp-perm-2' });
                        return;
                    case 'session/prompt':
                        emit({
                            jsonrpc: '2.0',
                            id: 3,
                            method: 'session/request_permission',
                            params: {
                                sessionId: 'acp-perm-2',
                                options: [{ kind: 'allow_once', name: 'Allow', optionId: 'allow' }],
                                toolCall: { toolCallId: 't1', title: 'Bash', _meta: { 'codebuddy.ai/toolName': 'Bash' } },
                            },
                        });
                        respond({ stopReason: 'end_turn' });
                        return;
                }
            },
        });
        const manager = new AcpSessionManager({
            scriptPath: 'codebuddy',
            permissionMode: 'default',
            timeoutMs: 500,
            onPermissionRequest: (req, respond) => {
                seen = req;
                respond('allow');
            },
        });
        try {
            await drain(manager.sendMessage('sess-perm2', 'hi'));
            expect(seen?.toolName).toBe('Bash');
            const resp = server.requests.find((r) => r.id === 3 && r.method === undefined);
            expect(resp).toMatchObject({
                jsonrpc: '2.0',
                id: 3,
                result: { outcome: { outcome: 'selected', optionId: 'allow' } },
            });
        } finally {
            server.restore();
            manager.dispose();
        }
    });
});

describe('AcpSessionManager 旧会话加载超时（跨知识库/失效 session）', () => {
    it('session/load 无响应 → 短超时后回退 session/new，不卡整轮', async () => {
        const { server, spawnMock } = createFakeAcp({
            onRequest: (req, respond) => {
                switch (req.method) {
                    case 'initialize':
                        respond({ protocolVersion: 1 });
                        return;
                    case 'session/new':
                        respond({ sessionId: 'acp-fresh' });
                        return;
                    case 'session/prompt':
                        respond({ stopReason: 'end_turn' });
                        return;
                    // session/load：故意不响应（模拟旧会话属于其他知识库/已失效）
                }
            },
        });
        const manager = new AcpSessionManager({
            scriptPath: 'codebuddy',
            permissionMode: 'acceptEdits',
            timeoutMs: 500,
            sessionLoadTimeoutMs: 50,
        });
        try {
            const chunks = await drain(manager.sendMessage(
                '11111111-1111-4111-8111-111111111111',
                'hi',
                '/v',
            ));
            expect(chunks.some((c) => c.type === 'done')).toBe(true);
            expect(spawnMock.mock.calls.length).toBe(1); // 同一进程内回退，不重启
            expect(server.requests.some((r) => r.method === 'session/new')).toBe(true);
        } finally {
            server.restore();
            manager.dispose();
        }
    });
});

describe('AcpSessionManager probePrompt（2.9.2 登录真实探测）', () => {
    function makeManager(): AcpSessionManager {
        return new AcpSessionManager({
            scriptPath: 'codebuddy',
            permissionMode: 'acceptEdits',
            timeoutMs: 500,
        });
    }

    it('正常 prompt result → ok', async () => {
        const { server } = createFakeAcp({
            onRequest: (req, respond) => {
                if (req.method === 'initialize') respond({ protocolVersion: 1 });
                if (req.method === 'session/new') respond({ sessionId: 'probe-ok' });
                if (req.method === 'session/prompt') respond({ stopReason: 'end_turn' });
            },
        });
        const manager = makeManager();
        try {
            await expect(manager.probePrompt('/v')).resolves.toBe('ok');
        } finally {
            server.restore();
            manager.dispose();
        }
    });

    it('refusal + 401 errorMessage → auth（session/new 成功也不能算登录）', async () => {
        const errorMessage = JSON.stringify({
            code: -32000,
            message: 'Authentication required',
            data: { statusCode: 401, details: '401 Authentication required. Please use /login', category: 'auth' },
        });
        const { server } = createFakeAcp({
            onRequest: (req, respond) => {
                if (req.method === 'initialize') respond({ protocolVersion: 1 });
                if (req.method === 'session/new') respond({ sessionId: 'probe-auth' });
                if (req.method === 'session/prompt') {
                    respond({ stopReason: 'refusal', _meta: { 'codebuddy.ai/errorMessage': errorMessage } });
                }
            },
        });
        const manager = makeManager();
        try {
            await expect(manager.probePrompt('/v')).resolves.toBe('auth');
        } finally {
            server.restore();
            manager.dispose();
        }
    });

    it('JSON-RPC 401 错误 → auth；其他错误 → unknown', async () => {
        const authServer = createFakeAcp({
            onRequest: (req, respond) => {
                if (req.method === 'initialize') respond({ protocolVersion: 1 });
                if (req.method === 'session/new') respond({ sessionId: 'probe-auth2' });
                if (req.method === 'session/prompt') respond(undefined, { code: -32000, message: '401 Authentication required' });
            },
        });
        const m1 = makeManager();
        try {
            await expect(m1.probePrompt('/v')).resolves.toBe('auth');
        } finally {
            authServer.server.restore();
            m1.dispose();
        }

        const otherServer = createFakeAcp({
            onRequest: (req, respond) => {
                if (req.method === 'initialize') respond({ protocolVersion: 1 });
                if (req.method === 'session/new') respond({ sessionId: 'probe-other' });
                if (req.method === 'session/prompt') respond(undefined, { code: -32000, message: 'model overloaded' });
            },
        });
        const m2 = makeManager();
        try {
            await expect(m2.probePrompt('/v')).resolves.toBe('unknown');
        } finally {
            otherServer.server.restore();
            m2.dispose();
        }
    });
});
