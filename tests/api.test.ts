import { spawn } from 'child_process';
import { BuddyBridgeAPI, parseStreamLine, parseMessageBlock, blockToChunk, parseStreamEvent, isWindowsWrapper, isBareFallback, needsWindowsShell, escapeCmdArg, isStartupBanner, resolveCodebuddyPath, findNodeExecutable, classifyCliPath, getConfigDirEnvWarning, killProcTree, extractUsage, usagePercent, usageLevel, type StreamChunk } from '../src/api';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { AcpSessionManager } from '../src/acp/manager';
import type { ModelInfo } from '../src/models';
import { setDiscontinuedTransportForTests } from '../src/lifecycle';

jest.mock('child_process');
const mockedSpawn = spawn as jest.MockedFunction<typeof spawn>;

// 2.9.3 生产环境硬断开 CLI；传输/解析测试临时恢复
beforeEach(() => setDiscontinuedTransportForTests(false));

function createFakeProc() {
    const handlers: Record<string, Function[]> = {};
    const proc = {
        stdout: {
            on: (event: string, cb: Function) => {
                handlers[`stdout:${event}`] = handlers[`stdout:${event}`] || [];
                handlers[`stdout:${event}`].push(cb);
            }
        },
        stderr: {
            on: (event: string, cb: Function) => {
                handlers[`stderr:${event}`] = handlers[`stderr:${event}`] || [];
                handlers[`stderr:${event}`].push(cb);
            }
        },
        on: (event: string, cb: Function) => {
            handlers[event] = handlers[event] || [];
            handlers[event].push(cb);
        }
    };
    const emit = (source: string, event: string, ...args: unknown[]) => {
        const key = source ? `${source}:${event}` : event;
        handlers[key]?.forEach(cb => cb(...args));
    };
    return { proc, emit };
}

describe('BuddyBridgeAPI', () => {
    let api: BuddyBridgeAPI;
    beforeEach(() => { api = new BuddyBridgeAPI(); });

    it('should create instance', () => { expect(api).toBeDefined(); });
    it('should accept custom timeout', () => { const a = new BuddyBridgeAPI(5000); expect(a).toBeDefined(); });
    it('should generate valid UUID', () => { expect(api.generateId()).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i); });

    describe('setCodebuddyPath', () => {
        it('should not throw', () => { api.setCodebuddyPath(''); });
    });

    describe('cancel', () => {
        it('should not throw', () => { api.cancel(); });
    });

    describe('sendMessage', () => {
        it('streams text chunks from child process', async () => {
            const { proc, emit } = createFakeProc();
            mockedSpawn.mockReturnValue(proc as any);

            const api = new BuddyBridgeAPI();
            api.setCodebuddyPath('C:\\fake\\codebuddy.exe');
            const gen = api.sendMessage('session-1', 'hello');

            const firstPromise = gen.next();
            emit('stdout', 'data', Buffer.from(JSON.stringify({ type: 'text', text: 'world' }) + '\n'));
            const first = await firstPromise;
            expect(first.done).toBe(false);
            expect(first.value).toEqual({ type: 'text', content: 'world' });

            const secondPromise = gen.next();
            emit('', 'close', 0, null);
            const second = await secondPromise;
            expect(second.done).toBe(true);
        });

        it('throws when stderr is non-empty and stdout is empty', async () => {
            const { proc, emit } = createFakeProc();
            mockedSpawn.mockReturnValue(proc as any);

            const api = new BuddyBridgeAPI();
            api.setCodebuddyPath('C:\\fake\\codebuddy.exe');
            const gen = api.sendMessage('session-2', 'hello');

            const firstPromise = gen.next();
            emit('stderr', 'data', Buffer.from('command not found'));
            emit('', 'close', 1, null);
            await expect(firstPromise).rejects.toThrow('command not found');
        });

        it('reports an expired login written to stderr even when the CLI exits with code 0', async () => {
            const { proc, emit } = createFakeProc();
            mockedSpawn.mockReturnValue(proc as any);

            const api = new BuddyBridgeAPI();
            api.setCodebuddyPath('C:\\fake\\codebuddy.exe');
            const gen = api.sendMessage('session-auth', 'hello');

            const firstPromise = gen.next();
            // 登录失效实测：CLI 不产出 stdout，只往 stderr 写一行登录报错后以 0 退出。
            // 以前按「正常结束」处理 → 聊天只显示「无响应」；现在必须变成错误卡。
            emit('stderr', 'data', Buffer.from('Authentication required. Please use /login.'));
            emit('', 'close', 0, null);
            await expect(firstPromise).rejects.toThrow('Authentication required');
        });

        it('passes the selected model to print mode via --model (free/paid selection actually applies)', async () => {
            const { proc, emit } = createFakeProc();
            const spawnCalls: unknown[][] = [];
            mockedSpawn.mockImplementation((...args: any[]) => {
                spawnCalls.push(args);
                return proc as any;
            });

            const api = new BuddyBridgeAPI();
            api.setCodebuddyPath('C:\\fake\\codebuddy.exe');
            api.setAcpModel('hy4flash-free');
            const gen = api.sendMessage('session-model', 'hello');

            const firstPromise = gen.next();
            emit('stdout', 'data', Buffer.from(JSON.stringify({ type: 'text', text: 'ok' }) + '\n'));
            await firstPromise;
            emit('', 'close', 0, null);
            await gen.next();

            const argv = spawnCalls[0][1] as string[];
            expect(argv).toContain('--model');
            expect(argv[argv.indexOf('--model') + 1]).toBe('hy4flash-free');
        });

        it('omits --model in print mode when following the CLI default', async () => {
            const { proc, emit } = createFakeProc();
            const spawnCalls: unknown[][] = [];
            mockedSpawn.mockImplementation((...args: any[]) => {
                spawnCalls.push(args);
                return proc as any;
            });

            const api = new BuddyBridgeAPI();
            api.setCodebuddyPath('C:\\fake\\codebuddy.exe');
            api.setAcpModel('auto');
            const gen = api.sendMessage('session-model-auto', 'hello');

            const firstPromise = gen.next();
            emit('stdout', 'data', Buffer.from(JSON.stringify({ type: 'text', text: 'ok' }) + '\n'));
            await firstPromise;
            emit('', 'close', 0, null);
            await gen.next();

            const argv = spawnCalls[0][1] as string[];
            expect(argv).not.toContain('--model');
        });

        it('fires idle timeout when stdout AND stderr stay silent (control)', async () => {
            const { proc, emit } = createFakeProc();
            mockedSpawn.mockReturnValue(proc as any);

            const api = new BuddyBridgeAPI(40);
            api.setCodebuddyPath('C:\\fake\\codebuddy.exe');
            const gen = api.sendMessage('session-idle-silent', 'hello');

            const firstPromise = gen.next();
            // 两流都无任何输出，超过 40ms 空闲阈值 → 判超时
            await new Promise((r) => setTimeout(r, 80));
            const first = await firstPromise;
            expect(first.done).toBe(false);
            expect(first.value.type).toBe('error');
            expect(first.value.content).toContain('超时');
            expect(first.value.content).toContain('无响应');
        });

        it('stderr progress keeps the stream alive past the idle timeout (does not 误杀长任务)', async () => {
            const { proc, emit } = createFakeProc();
            mockedSpawn.mockReturnValue(proc as any);

            const api = new BuddyBridgeAPI(40);
            api.setCodebuddyPath('C:\\fake\\codebuddy.exe');
            const gen = api.sendMessage('session-idle-stderr', 'hello');

            const firstPromise = gen.next();
            // 长任务"思考/干活"阶段：循环往 stderr 写进展日志（间隔 20ms < 空闲阈值 40ms）
            const interval = setInterval(() => {
                emit('stderr', 'data', Buffer.from(`[progress] ${Date.now()}`));
            }, 20);
            await new Promise((r) => setTimeout(r, 130)); // 覆盖 > 3 个空闲阈值周期
            clearInterval(interval);
            emit('', 'close', 0, null);

            const first = await firstPromise;
            // 必须正常 done（生成器返回 value:undefined）而非中途被空闲超时杀死：
            // 若 stderr 不算活跃，timer 会先行产出 error 卡（done:false），first.done 即为 false
            expect(first.done).toBe(true);
            expect(first.value).not.toEqual({ type: 'error', content: expect.stringContaining('无响应') });
        });

        it('runs two concurrent streams independently (per-session state)', async () => {
            const { proc: procA, emit: emitA } = createFakeProc();
            const { proc: procB, emit: emitB } = createFakeProc();
            const spawnCalls: unknown[][] = [];
            mockedSpawn.mockImplementation((...args: any[]) => {
                spawnCalls.push(args);
                return (spawnCalls.length === 1 ? procA : procB) as any;
            });

            const api = new BuddyBridgeAPI();
            api.setCodebuddyPath('C:\\fake\\codebuddy.exe');

            const genA = api.sendMessage('session-A', 'hello A');
            const genB = api.sendMessage('session-B', 'hello B');

            const pA = genA.next();
            const pB = genB.next();

            emitA('stdout', 'data', Buffer.from(JSON.stringify({ type: 'text', text: 'A1' }) + '\n'));
            emitB('stdout', 'data', Buffer.from(JSON.stringify({ type: 'text', text: 'B1' }) + '\n'));

            const [rA, rB] = await Promise.all([pA, pB]);
            expect(rA.done).toBe(false);
            expect(rA.value).toEqual({ type: 'text', content: 'A1' });
            expect(rB.done).toBe(false);
            expect(rB.value).toEqual({ type: 'text', content: 'B1' });
            // 两个会话各自 spawn 了一次独立进程
            expect(spawnCalls).toHaveLength(2);

            // 正常收尾两个会话
            emitA('', 'close', 0, null);
            emitB('', 'close', 0, null);
            const [fA, fB] = await Promise.all([genA.next(), genB.next()]);
            expect(fA.done).toBe(true);
            expect(fB.done).toBe(true);
        });

        it('cancel(sessionId) only cancels that session; the other stream continues', async () => {
            const { proc: procA, emit: emitA } = createFakeProc();
            const { proc: procB, emit: emitB } = createFakeProc();
            const spawnCalls: unknown[][] = [];
            mockedSpawn.mockImplementation((...args: any[]) => {
                spawnCalls.push(args);
                return (spawnCalls.length === 1 ? procA : procB) as any;
            });

            const api = new BuddyBridgeAPI();
            api.setCodebuddyPath('C:\\fake\\codebuddy.exe');

            const genA = api.sendMessage('session-A', 'hello A');
            const genB = api.sendMessage('session-B', 'hello B');

            const pA = genA.next();
            const pB = genB.next();

            // 定向取消会话 A：A 立即结束，B 不受影响
            api.cancel('session-A');
            const rA = await pA;
            expect(rA.done).toBe(true);

            emitB('stdout', 'data', Buffer.from(JSON.stringify({ type: 'text', text: 'B1' }) + '\n'));
            const rB = await pB;
            expect(rB.done).toBe(false);
            expect(rB.value).toEqual({ type: 'text', content: 'B1' });

            // 收尾 B；取消一个不存在的会话不抛错（注销后表已清空）
            emitB('', 'close', 0, null);
            await genB.next();
            expect(() => api.cancel('nope')).not.toThrow();
        });

        it('cancel() with no args cancels all in-flight streams', async () => {
            const { proc: procA } = createFakeProc();
            const { proc: procB } = createFakeProc();
            const spawnCalls: unknown[][] = [];
            mockedSpawn.mockImplementation((...args: any[]) => {
                spawnCalls.push(args);
                return (spawnCalls.length === 1 ? procA : procB) as any;
            });

            const api = new BuddyBridgeAPI();
            api.setCodebuddyPath('C:\\fake\\codebuddy.exe');

            const genA = api.sendMessage('session-A', 'hello A');
            const genB = api.sendMessage('session-B', 'hello B');

            const pA = genA.next();
            const pB = genB.next();

            api.cancel();

            const [rA, rB] = await Promise.all([pA, pB]);
            expect(rA.done).toBe(true);
            expect(rB.done).toBe(true);
        });

        it('runs three concurrent streams; cancelling one leaves the other two intact', async () => {
            const { proc: procA, emit: emitA } = createFakeProc();
            const { proc: procB, emit: emitB } = createFakeProc();
            const { proc: procC, emit: emitC } = createFakeProc();
            const spawnCalls: unknown[][] = [];
            mockedSpawn.mockImplementation((...args: any[]) => {
                spawnCalls.push(args);
                return [procA, procB, procC][spawnCalls.length - 1] as any;
            });

            const api = new BuddyBridgeAPI();
            api.setCodebuddyPath('C:\\fake\\codebuddy.exe');

            const genA = api.sendMessage('session-A', 'hello A');
            const genB = api.sendMessage('session-B', 'hello B');
            const genC = api.sendMessage('session-C', 'hello C');

            const pA = genA.next();
            const pB = genB.next();
            const pC = genC.next();

            // 三条流同时产出各自首个 chunk
            emitA('stdout', 'data', Buffer.from(JSON.stringify({ type: 'text', text: 'A1' }) + '\n'));
            emitB('stdout', 'data', Buffer.from(JSON.stringify({ type: 'text', text: 'B1' }) + '\n'));
            emitC('stdout', 'data', Buffer.from(JSON.stringify({ type: 'text', text: 'C1' }) + '\n'));

            const [rA, rB, rC] = await Promise.all([pA, pB, pC]);
            expect(rA.done).toBe(false);
            expect(rA.value).toEqual({ type: 'text', content: 'A1' });
            expect(rB.value).toEqual({ type: 'text', content: 'B1' });
            expect(rC.value).toEqual({ type: 'text', content: 'C1' });
            // 三个会话各自 spawn 了一次独立进程
            expect(spawnCalls).toHaveLength(3);

            // 定向取消中间那条 B：B 立即结束，A/C 继续工作
            api.cancel('session-B');
            const fB = await genB.next();
            expect(fB.done).toBe(true);

            // A 继续产出并正常收尾
            emitA('stdout', 'data', Buffer.from(JSON.stringify({ type: 'text', text: 'A2' }) + '\n'));
            emitA('', 'close', 0, null);
            const fA = await genA.next();
            expect(fA.done).toBe(false);
            expect(fA.value).toEqual({ type: 'text', content: 'A2' });
            expect((await genA.next()).done).toBe(true);

            // C 继续产出并正常收尾
            emitC('stdout', 'data', Buffer.from(JSON.stringify({ type: 'text', text: 'C2' }) + '\n'));
            emitC('', 'close', 0, null);
            const fC = await genC.next();
            expect(fC.done).toBe(false);
            expect(fC.value).toEqual({ type: 'text', content: 'C2' });
            expect((await genC.next()).done).toBe(true);
        });
    });
});

describe('parseMessageBlock', () => {
    it('returns null for non-objects', () => {
        expect(parseMessageBlock(null)).toBeNull();
        expect(parseMessageBlock('text')).toBeNull();
    });

    it('returns null for unsupported types', () => {
        expect(parseMessageBlock({ type: 'image' })).toBeNull();
    });

    it('parses thinking block', () => {
        expect(parseMessageBlock({ type: 'thinking', thinking: 'reason' })).toEqual({
            type: 'thinking',
            thinking: 'reason',
            text: undefined,
            name: undefined,
            input: undefined
        });
    });

    it('parses text block', () => {
        expect(parseMessageBlock({ type: 'text', text: 'hi' })).toEqual({
            type: 'text', thinking: undefined, text: 'hi', name: undefined, input: undefined
        });
    });

    it('parses tool_call block', () => {
        expect(parseMessageBlock({ type: 'tool_call', name: 'read', input: { x: 1 } })).toEqual({
            type: 'tool_call',
            thinking: undefined,
            text: undefined,
            name: 'read',
            input: { x: 1 }
        });
    });

    it('normalizes tool_use block to tool_call (P1.3 CLI 抓包实测)', () => {
        expect(parseMessageBlock({ type: 'tool_use', id: 'x', name: 'Read', input: { file_path: 'a' } })).toEqual({
            type: 'tool_call',
            thinking: undefined,
            text: undefined,
            name: 'Read',
            input: { file_path: 'a' }
        });
    });
});

describe('blockToChunk', () => {
    it('converts thinking block', () => {
        expect(blockToChunk({ type: 'thinking', thinking: 't' })).toEqual({ type: 'thinking', content: 't' });
    });

    it('converts text block', () => {
        expect(blockToChunk({ type: 'text', text: 't' })).toEqual({ type: 'text', content: 't' });
    });

    it('converts tool_call block with string input', () => {
        expect(blockToChunk({ type: 'tool_call', name: 'n', input: 'arg' })).toEqual({
            type: 'tool', content: '', toolName: 'n', toolDetail: 'arg'
        });
    });

    it('converts tool_call block with object input', () => {
        expect(blockToChunk({ type: 'tool_call', name: 'n', input: { x: 1 } })).toEqual({
            type: 'tool', content: '', toolName: 'n', toolDetail: JSON.stringify({ x: 1 })
        });
    });

    it('summarizes file_path input to basename for tool card', () => {
        expect(blockToChunk({ type: 'tool_call', name: 'Read', input: { file_path: 'C:\\repo\\src\\index.ts' } })).toEqual({
            type: 'tool', content: '', toolName: 'Read', toolDetail: 'index.ts'
        });
    });

    it('keeps command input as-is for tool card', () => {
        expect(blockToChunk({ type: 'tool_call', name: 'Bash', input: { command: 'npm run build' } })).toEqual({
            type: 'tool', content: '', toolName: 'Bash', toolDetail: 'npm run build'
        });
    });
});

describe('parseStreamEvent', () => {
    it('returns null for non-objects', () => {
        expect(parseStreamEvent('string')).toBeNull();
        expect(parseStreamEvent(null)).toBeNull();
    });

    it('extracts event from nested event property', () => {
        expect(parseStreamEvent({ event: { type: 'text', text: 'nested' } })).toMatchObject({
            type: 'text', text: 'nested'
        });
    });

    it('falls back to raw object when event property is not an object', () => {
        expect(parseStreamEvent({ type: 'direct', text: 'value' })).toMatchObject({
            type: 'direct', text: 'value'
        });
    });
});

describe('path helpers', () => {
    describe('isWindowsWrapper', () => {
        it('returns true for windows executables', () => {
            expect(isWindowsWrapper('a.cmd')).toBe(true);
            expect(isWindowsWrapper('a.exe')).toBe(true);
            expect(isWindowsWrapper('a.bat')).toBe(true);
        });

        it('returns false otherwise', () => {
            expect(isWindowsWrapper('a')).toBe(false);
            expect(isWindowsWrapper('a.js')).toBe(false);
        });
    });

    describe('isBareFallback', () => {
        it('returns true for bare command and relative paths', () => {
            expect(isBareFallback('codebuddy')).toBe(true);
            expect(isBareFallback('relative/path')).toBe(true);
        });

        it('returns false for absolute paths', () => {
            expect(isBareFallback('/usr/bin/codebuddy')).toBe(false);
            expect(isBareFallback('C:\\codebuddy.exe')).toBe(false);
        });
    });

    describe('needsWindowsShell', () => {
        const originalPlatform = process.platform;
        afterEach(() => {
            Object.defineProperty(process, 'platform', { value: originalPlatform });
        });

        it('returns true on win32 for batch files', () => {
            Object.defineProperty(process, 'platform', { value: 'win32' });
            expect(needsWindowsShell('a.cmd')).toBe(true);
            expect(needsWindowsShell('a.bat')).toBe(true);
            expect(needsWindowsShell('a.exe')).toBe(false);
        });

        it('returns false on non-windows platforms', () => {
            Object.defineProperty(process, 'platform', { value: 'darwin' });
            expect(needsWindowsShell('a.cmd')).toBe(false);
        });
    });
});

describe('resolveCodebuddyPath', () => {
    const originalAppData = process.env.APPDATA;
    const originalLocalAppData = process.env.LOCALAPPDATA;
    const originalPlatform = process.platform;
    let tempDir: string;

    beforeEach(() => {
        tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bb-test-'));
        const npmDir = path.join(tempDir, 'npm');
        fs.mkdirSync(npmDir);
        fs.writeFileSync(path.join(npmDir, 'codebuddy.cmd'), '');
        process.env.APPDATA = tempDir;
        // 隔离真实安装：LOCALAPPDATA 指向不存在的目录，避免命中本机真实 WorkBuddy
        process.env.LOCALAPPDATA = path.join(tempDir, 'no-workbuddy');
        // CI 跑在 Linux 上：固定走 win32 候选分支（APPDATA\npm\codebuddy.cmd），
        // 与 needsWindowsShell 测试同样的 platform mock 模式。
        Object.defineProperty(process, 'platform', { value: 'win32' });
    });

    afterEach(() => {
        Object.defineProperty(process, 'platform', { value: originalPlatform });
        process.env.APPDATA = originalAppData;
        process.env.LOCALAPPDATA = originalLocalAppData;
        fs.rmSync(tempDir, { recursive: true, force: true });
    });

    it('resolves codebuddy from known candidate paths', () => {
        const result = resolveCodebuddyPath('');
        expect(result).toBe(path.join(tempDir, 'npm', 'codebuddy.cmd'));
    });
});

describe('resolveCodebuddyPath (macOS ~/.codebuddy-cli)', () => {
    const originalPlatform = process.platform;
    const originalHome = process.env.HOME;
    const originalCodebuddyPath = process.env.CODEBUDDY_PATH;
    let tempDir: string;

    beforeEach(() => {
        tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bb-mac-cli-'));
        const bin = path.join(tempDir, '.codebuddy-cli', 'bin');
        fs.mkdirSync(bin, { recursive: true });
        fs.writeFileSync(path.join(bin, 'codebuddy'), '#!/usr/bin/env node\n');
        process.env.HOME = tempDir;
        delete process.env.CODEBUDDY_PATH;
        Object.defineProperty(process, 'platform', { value: 'darwin' });
    });

    afterEach(() => {
        Object.defineProperty(process, 'platform', { value: originalPlatform });
        process.env.HOME = originalHome;
        if (originalCodebuddyPath !== undefined) {
            process.env.CODEBUDDY_PATH = originalCodebuddyPath;
        }
        fs.rmSync(tempDir, { recursive: true, force: true });
    });

    it('finds the WorkBuddy npm-prefix install without relying on PATH', () => {
        // 实测安装位置：npm prefix=~/.codebuddy-cli，bin/codebuddy 指向 @tencent-ai/codebuddy-code 入口；
        // 该目录不在 GUI 应用继承的 PATH 里，必须出现在候选路径中。
        expect(resolveCodebuddyPath('')).toBe(path.join(tempDir, '.codebuddy-cli', 'bin', 'codebuddy'));
    });

    it('treats a whitespace-only custom path as empty (auto-detect)', () => {
        expect(resolveCodebuddyPath('   ')).toBe(path.join(tempDir, '.codebuddy-cli', 'bin', 'codebuddy'));
    });

    it('trims a custom path', () => {
        expect(resolveCodebuddyPath('  /tmp/custom-codebuddy  ')).toBe('/tmp/custom-codebuddy');
    });
});

describe('findNodeExecutable (macOS WorkBuddy node)', () => {
    const originalPlatform = process.platform;
    const originalHome = process.env.HOME;
    const originalNvmBin = process.env.NVM_BIN;
    let tempDir: string;
    let nodePath: string;

    beforeEach(() => {
        tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bb-mac-node-'));
        const nodeDir = path.join(tempDir, '.workbuddy', 'binaries', 'node', 'versions', '22.22.2-6', 'bin');
        fs.mkdirSync(nodeDir, { recursive: true });
        nodePath = path.join(nodeDir, 'node');
        fs.writeFileSync(nodePath, '');
        process.env.HOME = tempDir;
        delete process.env.NVM_BIN;
        Object.defineProperty(process, 'platform', { value: 'darwin' });
    });

    afterEach(() => {
        Object.defineProperty(process, 'platform', { value: originalPlatform });
        process.env.HOME = originalHome;
        if (originalNvmBin !== undefined) {
            process.env.NVM_BIN = originalNvmBin;
        }
        fs.rmSync(tempDir, { recursive: true, force: true });
    });

    it('finds the WorkBuddy-bundled node under versions/<ver>/bin/node', () => {
        // WorkBuddy node 候选排在系统目录（/usr/local/bin 等）之前，且 HOME 已指向临时目录，
        // 因此这里不依赖真实系统 node，也不需要 mock fs。
        expect(findNodeExecutable()).toBe(nodePath);
    });
});

describe('killProcTree', () => {
    const originalPlatform = process.platform;
    let killSpy: jest.SpyInstance;

    beforeEach(() => {
        // 默认站在非 Windows；单个用例内再覆写成 win32 测 taskkill 分支
        Object.defineProperty(process, 'platform', { value: 'darwin' });
        killSpy = jest.spyOn(process, 'kill').mockImplementation(() => true);
    });
    afterEach(() => {
        killSpy.mockRestore();
        Object.defineProperty(process, 'platform', { value: originalPlatform });
    });

    it('POSIX: sends negative-pid SIGKILL to kill the whole process group', () => {
        const proc = { pid: 123, kill: jest.fn() } as any;
        killProcTree(proc);
        expect(killSpy).toHaveBeenCalledWith(-123, 'SIGKILL');
        expect(proc.kill).not.toHaveBeenCalled();
        // 非 Windows 分支不得走 taskkill
        expect(mockedSpawn).not.toHaveBeenCalledWith('taskkill', expect.anything());
    });

    it('POSIX: falls back to proc.kill() when group signal fails', () => {
        const proc = { pid: 123, kill: jest.fn() } as any;
        killSpy.mockImplementationOnce(() => { throw new Error('ESRCH'); });
        killProcTree(proc);
        expect(proc.kill).toHaveBeenCalled();
    });

    it('POSIX: falls back to proc.kill() when pid is absent', () => {
        const proc = { pid: null, kill: jest.fn() } as any;
        killProcTree(proc);
        expect(killSpy).not.toHaveBeenCalledWith(-1, 'SIGKILL');
        expect(proc.kill).toHaveBeenCalled();
    });

    it('win32: uses taskkill /T /F to kill the tree (unchanged)', () => {
        Object.defineProperty(process, 'platform', { value: 'win32' });
        const before = mockedSpawn.mock.calls.length;
        const proc = { pid: 456, kill: jest.fn() } as any;
        killProcTree(proc);
        const newCalls = mockedSpawn.mock.calls.slice(before);
        expect(newCalls).toEqual([['taskkill', ['/pid', '456', '/T', '/F']]]);
        expect(killSpy).not.toHaveBeenCalledWith(-456, 'SIGKILL');
    });
});

describe('parseStreamLine', () => {
    it('returns null for empty lines', () => {
        expect(parseStreamLine('')).toBeNull();
        expect(parseStreamLine('   ')).toBeNull();
    });

    it('returns text chunk for plain text on parse failure', () => {
        expect(parseStreamLine('not json')).toEqual({ type: 'text', content: 'not json' });
    });

    it('parses assistant envelope with thinking block', () => {
        const line = JSON.stringify({
            type: 'assistant',
            message: {
                content: [{ type: 'thinking', thinking: 'step 1' }]
            }
        });
        expect(parseStreamLine(line)).toEqual({ type: 'thinking', content: 'step 1' });
    });

    it('parses assistant envelope with text block', () => {
        const line = JSON.stringify({
            type: 'assistant',
            message: {
                content: [{ type: 'text', text: 'hello' }]
            }
        });
        expect(parseStreamLine(line)).toEqual({ type: 'text', content: 'hello' });
    });

    it('parses assistant envelope with tool_call block', () => {
        const line = JSON.stringify({
            type: 'assistant',
            message: {
                content: [{ type: 'tool_call', name: 'read', input: { path: '/tmp' } }]
            }
        });
        const expected: StreamChunk = {
            type: 'tool',
            content: '',
            toolName: 'read',
            toolDetail: JSON.stringify({ path: '/tmp' })
        };
        expect(parseStreamLine(line)).toEqual(expected);
    });

    it('parses real CLI tool_use envelope into tool chunk (P1.3 抓包实测)', () => {
        const line = JSON.stringify({
            type: 'assistant',
            uuid: 'u',
            session_id: 's',
            message: {
                id: 'm',
                content: [
                    { type: 'tool_use', id: 'chatcmpl-tool-1', name: 'Read', input: { file_path: 'C:\\tmp\\probe\\sample.txt' } }
                ],
                model: 'm',
                role: 'assistant',
                stop_reason: 'tool_use',
                type: 'message',
                usage: null
            }
        });
        const expected: StreamChunk = { type: 'tool', content: '', toolName: 'Read', toolDetail: 'sample.txt' };
        expect(parseStreamLine(line)).toEqual(expected);
    });

    it('skips user tool_result blocks', () => {
        const line = JSON.stringify({
            type: 'user',
            parent_tool_use_id: 'chatcmpl-tool-1',
            message: {
                content: [
                    { type: 'tool_result', tool_use_id: 'chatcmpl-tool-1', content: [{ type: 'text', text: 'file content' }] }
                ],
                role: 'user',
                type: 'message'
            }
        });
        expect(parseStreamLine(line)).toBeNull();
    });

    it('parses user envelope with text block', () => {
        const line = JSON.stringify({
            type: 'user',
            message: {
                content: [{ type: 'text', text: 'user hello' }]
            }
        });
        expect(parseStreamLine(line)).toEqual({ type: 'text', content: 'user hello' });
    });

    it('returns null for assistant envelope without recognized blocks', () => {
        const line = JSON.stringify({
            type: 'assistant',
            message: {
                content: [{ type: 'image', url: 'http://x' }]
            }
        });
        expect(parseStreamLine(line)).toBeNull();
    });

    it('parses direct thinking event', () => {
        const line = JSON.stringify({ type: 'thinking', thinking: 'reasoning' });
        expect(parseStreamLine(line)).toEqual({ type: 'thinking', content: 'reasoning' });
    });

    it('parses direct message_delta event', () => {
        const line = JSON.stringify({ type: 'message_delta', text: 'delta' });
        expect(parseStreamLine(line)).toEqual({ type: 'text', content: 'delta' });
    });

    it('parses direct tool_call event', () => {
        const line = JSON.stringify({ type: 'tool_call', name: 'write', input: 'data' });
        const expected: StreamChunk = {
            type: 'tool',
            content: '',
            toolName: 'write',
            toolDetail: 'data'
        };
        expect(parseStreamLine(line)).toEqual(expected);
    });

    it('parses result event', () => {
        const line = JSON.stringify({ type: 'result', result: 'done' });
        expect(parseStreamLine(line)).toEqual({ type: 'done', content: 'done' });
    });

    it('parses error event', () => {
        const line = JSON.stringify({ type: 'error', error: 'fail' });
        expect(parseStreamLine(line)).toEqual({ type: 'error', content: 'fail' });
    });

    it('falls back to message when error field is missing', () => {
        const line = JSON.stringify({ type: 'error', message: 'oops' });
        expect(parseStreamLine(line)).toEqual({ type: 'error', content: 'oops' });
    });

    it('uses fallback text fields for unknown events', () => {
        const line = JSON.stringify({ type: 'unknown', content: 'fallback' });
        expect(parseStreamLine(line)).toEqual({ type: 'text', content: 'fallback' });
    });

    it('turns a plain-text login failure line into an error chunk (not assistant text)', () => {
        const line = 'Authentication required. Please use /login.';
        expect(parseStreamLine(line)).toEqual({ type: 'error', content: line });
    });

    it('turns a system/error event into an error chunk (login fails before any output)', () => {
        const line = JSON.stringify({ type: 'system', subtype: 'error', error: 'Authentication required' });
        expect(parseStreamLine(line)).toEqual({ type: 'error', content: 'Authentication required' });
    });

    it('turns an assistant "401 Unauthorized" text block into an error chunk (no flash of normal reply)', () => {
        const line = JSON.stringify({
            type: 'assistant',
            message: { content: [{ type: 'text', text: '401 Unauthorized' }] },
        });
        expect(parseStreamLine(line)).toEqual({ type: 'error', content: '401 Unauthorized' });
    });

    it('turns a failed result event into an error chunk (real 2026-11-26 login-expired shape)', () => {
        // 实测：CLI 退出码 0，先吐一条 assistant text "401 Unauthorized"，再看 result：
        // {"type":"result","subtype":"error_during_execution","is_error":true,"errors":["401 Authentication required..."]}
        const detail = '401 Authentication required. Please use /login command to sign in to your account';
        const line = JSON.stringify({
            type: 'result',
            subtype: 'error_during_execution',
            is_error: true,
            errors: [detail],
            usage: { input_tokens: 0, output_tokens: 0 },
        });
        expect(parseStreamLine(line)).toEqual({ type: 'error', content: detail });
    });

    it('returns null for unknown events without fallback text', () => {
        const line = JSON.stringify({ type: 'unknown', value: 123 });
        expect(parseStreamLine(line)).toBeNull();
    });

    it('returns null for benign system/file-history metadata events without unknown logging (P1.3 抓包)', () => {
        let unknownCalls: string[][] = [];
        const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
        try {
            expect(parseStreamLine(JSON.stringify({ type: 'system', subtype: 'init', tools: [] }))).toBeNull();
            expect(parseStreamLine(JSON.stringify({ type: 'system', subtype: 'status', status: null }))).toBeNull();
            expect(parseStreamLine(JSON.stringify({ type: 'file-history-snapshot', snapshot: {} }))).toBeNull();
        } finally {
            unknownCalls = logSpy.mock.calls.filter((c) => String(c[0]).includes('[BB] unknown event'));
            logSpy.mockRestore();
        }
        expect(unknownCalls).toHaveLength(0);
    });

    it('attaches usage to assistant text chunk (P2.5)', () => {
        const line = JSON.stringify({
            type: 'assistant',
            message: {
                content: [{ type: 'text', text: 'hello' }],
                usage: { input_tokens: 24512, output_tokens: 1024 }
            }
        });
        expect(parseStreamLine(line)).toEqual({
            type: 'text',
            content: 'hello',
            usage: { inputTokens: 24512, outputTokens: 1024 }
        });
    });

    it('attaches usage to empty assistant envelope (P2.5)', () => {
        const line = JSON.stringify({
            type: 'assistant',
            message: {
                content: [{ type: 'image', url: 'http://x' }],
                usage: { input_tokens: 100, output_tokens: 50 }
            }
        });
        expect(parseStreamLine(line)).toEqual({
            type: 'text',
            content: '',
            usage: { inputTokens: 100, outputTokens: 50 }
        });
    });
});

describe('extractUsage (P2.5 上下文用量)', () => {
    it('extracts input/output tokens from message.usage', () => {
        const raw = { type: 'assistant', message: { usage: { input_tokens: 100, output_tokens: 50 } } };
        expect(extractUsage(raw)).toEqual({ inputTokens: 100, outputTokens: 50 });
    });

    it('handles missing output_tokens (defaults to 0)', () => {
        const raw = { type: 'assistant', message: { usage: { input_tokens: 100 } } };
        expect(extractUsage(raw)).toEqual({ inputTokens: 100, outputTokens: 0 });
    });

    it('handles missing input_tokens (defaults to 0)', () => {
        const raw = { type: 'assistant', message: { usage: { output_tokens: 50 } } };
        expect(extractUsage(raw)).toEqual({ inputTokens: 0, outputTokens: 50 });
    });

    it('returns undefined when both token fields absent', () => {
        expect(extractUsage({ type: 'assistant', message: { usage: {} } })).toBeUndefined();
    });

    it('returns undefined when no message.usage', () => {
        expect(extractUsage({ type: 'assistant', message: { content: [] } })).toBeUndefined();
    });

    it('returns undefined for zero tokens', () => {
        const raw = { type: 'assistant', message: { usage: { input_tokens: 0, output_tokens: 0 } } };
        expect(extractUsage(raw)).toEqual({ inputTokens: 0, outputTokens: 0 });
    });

    it('returns undefined for non-object input', () => {
        expect(extractUsage(null)).toBeUndefined();
        expect(extractUsage('nope')).toBeUndefined();
        expect(extractUsage([])).toBeUndefined();
    });
});

describe('usagePercent / usageLevel (P2.5 用量条分级)', () => {
    it('computes plain percentage', () => {
        expect(usagePercent(100000, 200000)).toBeCloseTo(50, 5);
        expect(usagePercent(20000, 200000)).toBeCloseTo(10, 5);
    });

    it('clamps below 0 and above 100', () => {
        expect(usagePercent(-50, 200000)).toBe(0);
        expect(usagePercent(250000, 200000)).toBe(100);
    });

    it('treats invalid window as 0%', () => {
        expect(usagePercent(100, 0)).toBe(0);
        expect(usagePercent(100, -5)).toBe(0);
    });

    it('grades warn at >=80% and critical at >=100%', () => {
        expect(usageLevel(79.9)).toBe('normal');
        expect(usageLevel(80)).toBe('warn');
        expect(usageLevel(99.9)).toBe('warn');
        expect(usageLevel(100)).toBe('critical');
        expect(usageLevel(150)).toBe('critical');
        expect(usageLevel(0)).toBe('normal');
    });
});

describe('isStartupBanner (启动横幅过滤, 防误伤正文)', () => {
    it('detects CLI startup banner lines', () => {
        expect(isStartupBanner('Working directory: C:\\vault')).toBe(true);
        expect(isStartupBanner('Vault path: C:\\vault')).toBe(true);
        expect(isStartupBanner('已确认')).toBe(true);
        expect(isStartupBanner('Standing by...')).toBe(true);
    });

    it('does not flag reply text that merely contains keywords mid-sentence', () => {
        expect(isStartupBanner('好的，我已经完成了文件操作，结果如下')).toBe(false);
        expect(isStartupBanner('这个工作目录的配置需要调整')).toBe(false);
        expect(isStartupBanner('我已经确认了你的要求')).toBe(false);
        expect(isStartupBanner('请确认后再执行下一步')).toBe(false);
    });
});

describe('escapeCmdArg (P0.2 shell safety)', () => {
    it('wraps empty string in quotes', () => {
        expect(escapeCmdArg('')).toBe('""');
    });

    it('wraps plain text with spaces in quotes', () => {
        expect(escapeCmdArg('hello world')).toBe('"hello world"');
    });

    it('escapes cmd special characters', () => {
        expect(escapeCmdArg('a&b|c>d<e^f"g')).toBe('"a^&b^|c^>d^<e^^f^"g"');
    });

    it('keeps chinese characters intact', () => {
        expect(escapeCmdArg('中文消息 & 更多')).toBe('"中文消息 ^& 更多"');
    });

    it('keeps newlines as literal characters inside quotes', () => {
        expect(escapeCmdArg('line1\nline2')).toBe('"line1\nline2"');
    });
});

describe('sendMessage shell branch (P0.2)', () => {
    let tempDir: string;
    const originalPlatform = process.platform;

    beforeEach(() => {
        Object.defineProperty(process, 'platform', { value: 'win32' });
        tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bb-shell-'));
        jest.clearAllMocks();
    });

    afterEach(() => {
        Object.defineProperty(process, 'platform', { value: originalPlatform });
        fs.rmSync(tempDir, { recursive: true, force: true });
    });

    it('spawns .exe without shell and passes raw text', async () => {
        const exePath = path.join(tempDir, 'codebuddy.exe');
        fs.writeFileSync(exePath, '');
        mockedSpawn.mockReturnValue(createFakeProc().proc as any);

        const api = new BuddyBridgeAPI();
        api.setCodebuddyPath(exePath);
        void api.sendMessage('s1', 'hello & world').next();

        const call = mockedSpawn.mock.calls[0];
        expect(call[0]).toBe(exePath);
        const args = call[1] as string[];
        expect(args[args.length - 1]).toBe('hello & world'); // 原样透传，不进 shell
        expect((call[2] as any).shell).toBeFalsy();
    });

    it('spawns .cmd with shell:true and escapes user text', async () => {
        const cmdPath = path.join(tempDir, 'codebuddy.cmd');
        fs.writeFileSync(cmdPath, '');
        mockedSpawn.mockReturnValue(createFakeProc().proc as any);

        const api = new BuddyBridgeAPI();
        api.setCodebuddyPath(cmdPath);
        void api.sendMessage('s1', 'a&b').next();

        const call = mockedSpawn.mock.calls[0];
        expect(call[0]).toBe(cmdPath);
        const args = call[1] as string[];
        expect(args[args.length - 1]).toBe(escapeCmdArg('a&b'));
        expect((call[2] as any).shell).toBe(true);
    });
});

describe('sendMessage exit code classification (P0.5)', () => {
    it('treats exit 0 with stdout as success', async () => {
        const { proc, emit } = createFakeProc();
        mockedSpawn.mockReturnValue(proc as any);
        const api = new BuddyBridgeAPI();
        api.setCodebuddyPath('C:\\fake\\codebuddy.exe');
        const gen = api.sendMessage('s1', 'hi');
        const p = gen.next();
        emit('stdout', 'data', Buffer.from(JSON.stringify({ type: 'text', text: 'ok' }) + '\n'));
        const first = await p;
        expect(first.done).toBe(false);
        const p2 = gen.next();
        emit('', 'close', 0, null);
        const second = await p2;
        expect(second.done).toBe(true);
    });

    it('treats exit 0 with only stderr as benign warning (no throw)', async () => {
        const { proc, emit } = createFakeProc();
        mockedSpawn.mockReturnValue(proc as any);
        const api = new BuddyBridgeAPI();
        api.setCodebuddyPath('C:\\fake\\codebuddy.exe');
        const gen = api.sendMessage('s1', 'hi');
        const p = gen.next();
        emit('stderr', 'data', Buffer.from('warning only'));
        emit('', 'close', 0, null);
        const result = await p;
        expect(result.done).toBe(true);
    });

    it('throws error when non-zero exit and empty stdout', async () => {
        const { proc, emit } = createFakeProc();
        mockedSpawn.mockReturnValue(proc as any);
        const api = new BuddyBridgeAPI();
        api.setCodebuddyPath('C:\\fake\\codebuddy.exe');
        const gen = api.sendMessage('s1', 'hi');
        const p = gen.next();
        emit('', 'close', 1, null);
        await expect(p).rejects.toThrow(/退出码 1/);
    });

    it('treats non-zero exit with stdout as normal finish (stderr logged only)', async () => {
        const { proc, emit } = createFakeProc();
        mockedSpawn.mockReturnValue(proc as any);
        const api = new BuddyBridgeAPI();
        api.setCodebuddyPath('C:\\fake\\codebuddy.exe');
        const gen = api.sendMessage('s1', 'hi');
        const p = gen.next();
        emit('stdout', 'data', Buffer.from(JSON.stringify({ type: 'text', text: 'partial' }) + '\n'));
        const first = await p;
        expect(first.done).toBe(false);
        const p2 = gen.next();
        emit('', 'close', 1, null);
        const second = await p2;
        expect(second.done).toBe(true);
    });
});

describe('sendMessage timeout (P0.3)', () => {
    it('yields a clear timeout error chunk and ends', async () => {
        const { proc } = createFakeProc();
        mockedSpawn.mockReturnValue(proc as any);

        const api = new BuddyBridgeAPI(50); // 50ms 超时
        api.setCodebuddyPath('C:\\fake\\codebuddy.exe');
        const gen = api.sendMessage('s1', 'hi');

        const p = gen.next();
        const first = await p; // 等待插件侧超时触发
        expect(first.done).toBe(false);
        expect(first.value).toMatchObject({ type: 'error' });
        expect((first.value as StreamChunk).content).toContain('请求超时');

        const second = await gen.next();
        expect(second.done).toBe(true);
    });
});

describe('resolveCodebuddyPath .exe priority (P0.2)', () => {
    const originalLocal = process.env.LOCALAPPDATA;
    const originalApp = process.env.APPDATA;
    let tempDir: string;

    beforeEach(() => {
        tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bb-exe-'));
        const bin = path.join(tempDir, 'Programs', 'WorkBuddy', 'resources', 'app.asar.unpacked', 'cli', 'bin');
        fs.mkdirSync(bin, { recursive: true });
        fs.writeFileSync(path.join(bin, 'codebuddy.exe'), '');
        fs.writeFileSync(path.join(bin, 'codebuddy.cmd'), '');
        process.env.LOCALAPPDATA = tempDir;
        process.env.APPDATA = tempDir;
    });

    afterEach(() => {
        process.env.LOCALAPPDATA = originalLocal;
        process.env.APPDATA = originalApp;
        fs.rmSync(tempDir, { recursive: true, force: true });
    });

    it('prefers .exe over .cmd in the same WorkBuddy install dir', () => {
        if (process.platform !== 'win32') return; // 仅 Windows 候选路径包含该结构
        const result = resolveCodebuddyPath('');
        expect(result.toLowerCase().endsWith('codebuddy.exe')).toBe(true);
    });

    it('keeps a non-existent explicit custom path so spawn surfaces a clear error', () => {
        const custom = 'C:\\Definitely\\Not\\Exist\\codebuddy.exe';
        expect(resolveCodebuddyPath(custom)).toBe(custom);
    });
});

describe('sendMessage nodePath override (P2.6)', () => {
    it('uses the manually specified node path for a bare script', async () => {
        const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bb-node-'));
        try {
            const nodePath = path.join(tempDir, 'node.exe');
            fs.writeFileSync(nodePath, '');
            const scriptPath = path.join(tempDir, 'codebuddy'); // 无扩展名绝对路径 → 走 node 启动分支
            fs.writeFileSync(scriptPath, '');
            mockedSpawn.mockReturnValue(createFakeProc().proc as any);
            jest.clearAllMocks();

            const api = new BuddyBridgeAPI();
            api.setCodebuddyPath(scriptPath);
            api.setNodePath(nodePath);
            void api.sendMessage('s1', 'hi').next();

            const call = mockedSpawn.mock.calls[0];
            expect(call[0]).toBe(nodePath);
            expect(call[1]).toContain(scriptPath);
        } finally {
            fs.rmSync(tempDir, { recursive: true, force: true });
        }
    });
});

describe('classifyCliPath（P1.2 路径形态识别）', () => {
    it.each([
        ['win bundled', 'C:\\Users\\u\\AppData\\Local\\Programs\\WorkBuddy\\resources\\app.asar.unpacked\\cli\\bin\\codebuddy.exe', 'bundled'],
        ['mac bundled', '/Applications/WorkBuddy.app/Contents/Resources/app.asar.unpacked/cli/bin/codebuddy', 'bundled'],
        ['win npm shim', 'C:\\Users\\u\\AppData\\Roaming\\npm\\codebuddy.cmd', 'official'],
        ['win .codebuddy-cli prefix', 'C:\\Users\\u\\.codebuddy-cli\\codebuddy.cmd', 'official'],
        ['win Program Files nodejs', 'C:\\Program Files\\nodejs\\codebuddy.cmd', 'official'],
        ['mac .codebuddy-cli', '/Users/u/.codebuddy-cli/bin/codebuddy', 'official'],
        ['mac npm-global', '/Users/u/.npm-global/bin/codebuddy', 'official'],
        ['mac homebrew', '/opt/homebrew/bin/codebuddy', 'official'],
        ['custom unknown', 'C:\\tools\\my-codebuddy.exe', 'unknown'],
        ['bare fallback', 'codebuddy', 'unknown'],
    ])('%s → %s', (_label, cliPath, expected) => {
        expect(classifyCliPath(cliPath as string)).toBe(expected);
    });
});

describe('getConfigDirEnvWarning（P1.3 环境变量污染）', () => {
    const originalConfigDir = process.env.CODEBUDDY_CONFIG_DIR;
    const originalWorkbuddyDir = process.env.WORKBUDDY_CONFIG_DIR;

    beforeEach(() => {
        delete process.env.CODEBUDDY_CONFIG_DIR;
        delete process.env.WORKBUDDY_CONFIG_DIR;
    });
    afterEach(() => {
        if (originalConfigDir === undefined) delete process.env.CODEBUDDY_CONFIG_DIR;
        else process.env.CODEBUDDY_CONFIG_DIR = originalConfigDir;
        if (originalWorkbuddyDir === undefined) delete process.env.WORKBUDDY_CONFIG_DIR;
        else process.env.WORKBUDDY_CONFIG_DIR = originalWorkbuddyDir;
    });

    it('detects WorkBuddy-injected config dirs (Windows / POSIX)', () => {
        process.env.CODEBUDDY_CONFIG_DIR = 'C:\\Users\\u\\.workbuddy';
        expect(getConfigDirEnvWarning()).toBe('C:\\Users\\u\\.workbuddy');
        process.env.CODEBUDDY_CONFIG_DIR = '/Users/u/.workbuddy';
        expect(getConfigDirEnvWarning()).toBe('/Users/u/.workbuddy');
    });

    it('reads WORKBUDDY_CONFIG_DIR as a fallback', () => {
        process.env.WORKBUDDY_CONFIG_DIR = 'C:\\Users\\u\\.workbuddy\\';
        expect(getConfigDirEnvWarning()).toBe('C:\\Users\\u\\.workbuddy\\');
    });

    it('ignores unrelated config dirs and empty values', () => {
        process.env.CODEBUDDY_CONFIG_DIR = '/Users/u/.codebuddy';
        expect(getConfigDirEnvWarning()).toBeNull();
        delete process.env.CODEBUDDY_CONFIG_DIR;
        expect(getConfigDirEnvWarning()).toBeNull();
    });
});

describe('resolveCodebuddyPath 官方优先（P1.1）', () => {
    const originalPlatform = process.platform;
    const originalHome = process.env.HOME;
    const originalUserProfile = process.env.USERPROFILE;
    const originalAppData = process.env.APPDATA;
    const originalLocalAppData = process.env.LOCALAPPDATA;
    const originalCodebuddyPath = process.env.CODEBUDDY_PATH;
    const originalPath = process.env.PATH;
    const originalNvmBin = process.env.NVM_BIN;
    const originalNpmPrefix = process.env.npm_config_prefix;
    let tempDir: string;
    let bundledExe: string;

    beforeEach(() => {
        tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bb-order-'));
        fs.mkdirSync(path.join(tempDir, 'npm'));
        fs.writeFileSync(path.join(tempDir, 'npm', 'codebuddy.cmd'), '');
        const bundledDir = path.join(tempDir, 'Programs', 'WorkBuddy', 'resources', 'app.asar.unpacked', 'cli', 'bin');
        fs.mkdirSync(bundledDir, { recursive: true });
        bundledExe = path.join(bundledDir, 'codebuddy.exe');
        fs.writeFileSync(bundledExe, '');
        process.env.HOME = tempDir;
        process.env.USERPROFILE = tempDir;
        process.env.APPDATA = tempDir;
        process.env.LOCALAPPDATA = tempDir;
        delete process.env.CODEBUDDY_PATH;
        delete process.env.NVM_BIN;
        delete process.env.npm_config_prefix;
        process.env.PATH = '/nonexistent-path-for-bb-test';
        Object.defineProperty(process, 'platform', { value: 'win32' });
    });
    afterEach(() => {
        Object.defineProperty(process, 'platform', { value: originalPlatform });
        process.env.HOME = originalHome;
        if (originalUserProfile === undefined) delete process.env.USERPROFILE;
        else process.env.USERPROFILE = originalUserProfile;
        if (originalAppData === undefined) delete process.env.APPDATA;
        else process.env.APPDATA = originalAppData;
        if (originalLocalAppData === undefined) delete process.env.LOCALAPPDATA;
        else process.env.LOCALAPPDATA = originalLocalAppData;
        if (originalCodebuddyPath !== undefined) process.env.CODEBUDDY_PATH = originalCodebuddyPath;
        process.env.PATH = originalPath;
        if (originalNvmBin !== undefined) process.env.NVM_BIN = originalNvmBin;
        if (originalNpmPrefix !== undefined) process.env.npm_config_prefix = originalNpmPrefix;
        fs.rmSync(tempDir, { recursive: true, force: true });
    });

    it('prefers the official npm CLI over the bundled WorkBuddy CLI', () => {
        expect(resolveCodebuddyPath('')).toBe(path.join(tempDir, 'npm', 'codebuddy.cmd'));
    });

    it('falls back to the bundled CLI only when no official CLI exists', () => {
        fs.rmSync(path.join(tempDir, 'npm'), { recursive: true, force: true });
        expect(resolveCodebuddyPath('')).toBe(bundledExe);
    });
});

describe('refreshModelCatalog 去重 / 冷却（中风险 3）', () => {
    afterEach(() => { jest.restoreAllMocks(); });

    it('并发调用共享 in-flight，只 spawn 一次', async () => {
        let resolveFetch!: (v: ModelInfo[] | null) => void;
        const spy = jest.spyOn(AcpSessionManager.prototype, 'fetchModelCatalog')
            .mockImplementation(() => new Promise((r) => { resolveFetch = r; }));
        const api = new BuddyBridgeAPI();
        const p1 = api.refreshModelCatalog();
        const p2 = api.refreshModelCatalog();
        resolveFetch([{ id: 'x', name: 'X', free: true, source: 'acp' }]);
        const [r1, r2] = await Promise.all([p1, p2]);
        expect(r1).toHaveLength(1);
        expect(r2).toHaveLength(1);
        expect(spy).toHaveBeenCalledTimes(1);
    });

    it('失败后冷却期内不再自动重试；force 可绕过', async () => {
        const spy = jest.spyOn(AcpSessionManager.prototype, 'fetchModelCatalog')
            .mockRejectedValue(new Error('boom'));
        const api = new BuddyBridgeAPI();
        await expect(api.refreshModelCatalog()).rejects.toThrow('boom');
        expect(await api.refreshModelCatalog()).toBeNull(); // 冷却期直接返回 null，不再 spawn
        expect(spy).toHaveBeenCalledTimes(1);

        spy.mockResolvedValue([{ id: 'x', name: 'X', free: true, source: 'acp' }]);
        const forced = await api.refreshModelCatalog(undefined, true);
        expect(forced).toHaveLength(1);
        expect(spy).toHaveBeenCalledTimes(2);
    });
});

describe('resolveCodebuddyPath WorkBuddy 自带 Node 前缀（Windows 常见安装）', () => {
    const originalPlatform = process.platform;
    const originalHome = process.env.HOME;
    const originalAppData = process.env.APPDATA;
    const originalLocalAppData = process.env.LOCALAPPDATA;
    const originalPath = process.env.PATH;
    const originalCodebuddyPath = process.env.CODEBUDDY_PATH;
    let tempDir: string;

    beforeEach(() => {
        tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bb-wb-node-'));
        const verDir = path.join(tempDir, '.workbuddy', 'binaries', 'node', 'versions', '22.22.2-6');
        fs.mkdirSync(verDir, { recursive: true });
        fs.writeFileSync(path.join(verDir, 'codebuddy.cmd'), '');
        process.env.HOME = tempDir;
        process.env.USERPROFILE = tempDir;
        process.env.APPDATA = path.join(tempDir, 'empty-appdata');
        process.env.LOCALAPPDATA = path.join(tempDir, 'empty-localappdata');
        process.env.PATH = '/nonexistent-path-for-bb-test';
        delete process.env.CODEBUDDY_PATH;
        delete process.env.NVM_HOME;
        delete process.env.NVM_SYMLINK;
        delete process.env.npm_config_prefix;
        Object.defineProperty(process, 'platform', { value: 'win32' });
    });
    afterEach(() => {
        Object.defineProperty(process, 'platform', { value: originalPlatform });
        process.env.HOME = originalHome;
        if (originalAppData === undefined) delete process.env.APPDATA; else process.env.APPDATA = originalAppData;
        if (originalLocalAppData === undefined) delete process.env.LOCALAPPDATA; else process.env.LOCALAPPDATA = originalLocalAppData;
        process.env.PATH = originalPath;
        if (originalCodebuddyPath !== undefined) process.env.CODEBUDDY_PATH = originalCodebuddyPath;
        fs.rmSync(tempDir, { recursive: true, force: true });
    });

    it('在 ~/.workbuddy/binaries/node/versions/<ver>/codebuddy.cmd 命中', () => {
        expect(resolveCodebuddyPath('')).toBe(
            path.join(tempDir, '.workbuddy', 'binaries', 'node', 'versions', '22.22.2-6', 'codebuddy.cmd'),
        );
    });
});

describe('resolveCodebuddyPath APPDATA 缺失时用 USERPROFILE 兜底（2.9.1）', () => {
    const originalPlatform = process.platform;
    const originalHome = process.env.HOME;
    const originalUserProfile = process.env.USERPROFILE;
    const originalAppData = process.env.APPDATA;
    const originalLocalAppData = process.env.LOCALAPPDATA;
    const originalPath = process.env.PATH;
    const originalCodebuddyPath = process.env.CODEBUDDY_PATH;
    let tempDir: string;

    beforeEach(() => {
        tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bb-appdata-'));
        const npmDir = path.join(tempDir, 'AppData', 'Roaming', 'npm');
        fs.mkdirSync(npmDir, { recursive: true });
        fs.writeFileSync(path.join(npmDir, 'codebuddy.cmd'), '');
        process.env.HOME = tempDir;
        process.env.USERPROFILE = tempDir;
        delete process.env.APPDATA;
        delete process.env.LOCALAPPDATA;
        process.env.PATH = '/nonexistent-path-for-bb-test';
        delete process.env.CODEBUDDY_PATH;
        delete process.env.NVM_HOME;
        delete process.env.NVM_SYMLINK;
        delete process.env.npm_config_prefix;
        Object.defineProperty(process, 'platform', { value: 'win32' });
    });
    afterEach(() => {
        Object.defineProperty(process, 'platform', { value: originalPlatform });
        process.env.HOME = originalHome;
        if (originalUserProfile === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = originalUserProfile;
        if (originalAppData === undefined) delete process.env.APPDATA; else process.env.APPDATA = originalAppData;
        if (originalLocalAppData === undefined) delete process.env.LOCALAPPDATA; else process.env.LOCALAPPDATA = originalLocalAppData;
        process.env.PATH = originalPath;
        if (originalCodebuddyPath !== undefined) process.env.CODEBUDDY_PATH = originalCodebuddyPath;
        fs.rmSync(tempDir, { recursive: true, force: true });
    });

    it('APPDATA 为空仍能找到 %USERPROFILE%\\AppData\\Roaming\\npm\\codebuddy.cmd', () => {
        expect(resolveCodebuddyPath('')).toBe(
            path.join(tempDir, 'AppData', 'Roaming', 'npm', 'codebuddy.cmd'),
        );
    });
});

describe('probeLogin（2.9.2 真实探测）', () => {
    afterEach(() => { jest.restoreAllMocks(); });

    it('选免费模型并返回探测结果 ok', async () => {
        const api = new BuddyBridgeAPI();
        jest.spyOn(api, 'refreshModelCatalog').mockResolvedValue([
            { id: 'paid', name: 'Paid', free: false },
            { id: 'free', name: 'Free', free: true },
        ]);
        const probe = jest.spyOn(AcpSessionManager.prototype, 'probePrompt').mockResolvedValue('ok');
        await expect(api.probeLogin()).resolves.toBe('ok');
        expect(probe).toHaveBeenCalledTimes(1);
    });

    it('没有免费模型 → unknown（不发 prompt）', async () => {
        const api = new BuddyBridgeAPI();
        jest.spyOn(api, 'refreshModelCatalog').mockResolvedValue([
            { id: 'paid', name: 'Paid', free: false },
        ]);
        const probe = jest.spyOn(AcpSessionManager.prototype, 'probePrompt').mockResolvedValue('ok');
        await expect(api.probeLogin()).resolves.toBe('unknown');
        expect(probe).not.toHaveBeenCalled();
    });

    it('并发调用共享 in-flight，只探测一次', async () => {
        const api = new BuddyBridgeAPI();
        let resolveProbe!: (v: 'ok' | 'auth' | 'unknown') => void;
        jest.spyOn(api, 'refreshModelCatalog').mockResolvedValue([
            { id: 'free', name: 'Free', free: true },
        ]);
        const probe = jest.spyOn(AcpSessionManager.prototype, 'probePrompt')
            .mockImplementation(() => new Promise((r) => { resolveProbe = r; }));
        const p1 = api.probeLogin();
        const p2 = api.probeLogin();
        // 等 refreshModelCatalog 的 mock 解析、probePrompt 真正被调用后再放行
        await new Promise((r) => setTimeout(r, 0));
        resolveProbe('auth');
        await expect(Promise.all([p1, p2])).resolves.toEqual(['auth', 'auth']);
        expect(probe).toHaveBeenCalledTimes(1);
    });
});
