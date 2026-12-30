// 真实 CLI 冒烟（默认跳过；`BB_REAL_CLI=1` 或 `node scripts/smoke.mjs --real` 启用）。
// 只依赖本机已安装的官方 CLI；模型额度：仅使用当前账号的免费模型，每次 1 条极短请求。
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { BuddyBridgeAPI, resolveCodebuddyPath, type StreamChunk } from '../src/api';
import { setDiscontinuedTransportForTests } from '../src/lifecycle';
import type { ModelInfo } from '../src/models';

const describeReal = process.env.BB_REAL_CLI === '1' ? describe : describe.skip;

// 2.9.3 生产环境硬断开 CLI；真实冒烟测试临时恢复
beforeEach(() => setDiscontinuedTransportForTests(false));

jest.setTimeout(180_000);

async function drain(api: BuddyBridgeAPI, text: string): Promise<StreamChunk[]> {
    const chunks: StreamChunk[] = [];
    for await (const c of api.sendMessage('bb-smoke-' + Date.now(), text, os.tmpdir())) {
        chunks.push(c);
    }
    return chunks;
}

async function freeModelOrSkip(api: BuddyBridgeAPI): Promise<ModelInfo | null> {
    try {
        const models = await api.refreshModelCatalog(os.tmpdir());
        const free = (models ?? []).find((m) => m.free);
        if (!free) {
            console.warn('[smoke] 当前账号没有免费模型，跳过真实请求');
            return null;
        }
        return free;
    } catch (e) {
        console.warn('[smoke] 无法获取模型目录，跳过真实请求:', e);
        return null;
    }
}

describeReal('真实 CLI 冒烟', () => {
    const cli = resolveCodebuddyPath('');
    const usable = cli !== 'codebuddy' && fs.existsSync(cli);

    it('能自动探测到已安装的 CLI', () => {
        if (!usable) {
            console.warn('[smoke] 未探测到 CLI，跳过');
            return;
        }
        expect(fs.existsSync(cli)).toBe(true);
    });

    it('print 传输：免费模型正常回复', async () => {
        if (!usable) return;
        const api = new BuddyBridgeAPI(60_000);
        api.setCodebuddyPath(cli);
        const free = await freeModelOrSkip(api);
        if (!free) return;
        api.setAcpModel(free.id);
        // 定向 print：每条消息新进程
        api.setTransportMode('print');
        const chunks = await drain(api, '只回复两个字：正常');
        expect(chunks.some((c) => c.type === 'error')).toBe(false);
        expect(chunks.filter((c) => c.type === 'text').map((c) => c.content).join('')).toContain('正常');
    });

    it('ACP 传输：免费模型正常回复 + 交付 done', async () => {
        if (!usable) return;
        const api = new BuddyBridgeAPI(60_000);
        api.setCodebuddyPath(cli);
        const free = await freeModelOrSkip(api);
        if (!free) return;
        api.setTransportMode('acp');
        api.setAcpPermissionMode('acceptEdits');
        api.setAcpModel(free.id);
        const chunks = await drain(api, '只回复两个字：正常');
        expect(chunks.some((c) => c.type === 'error')).toBe(false);
        expect(chunks.some((c) => c.type === 'done')).toBe(true);
        expect(chunks.filter((c) => c.type === 'text').map((c) => c.content).join('')).toContain('正常');
        api.disposeAcp();
    });
});