import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { readFile } from 'fs/promises';
import {
    cliSettingsPath,
    normalizeVaultPath,
    isVaultAuthorized,
    buildAuthorizedSettings,
    applyVaultAuth,
    readCliSettings,
    hasLoginEventSince,
    findLatestLoginEventSince,
} from '../src/auth-assist';
import { LLM_WIKI_PERMISSIONS } from '../src/llm-wiki';

describe('cliSettingsPath', () => {
    it('homeDir + .codebuddy/settings.json', () => {
        expect(cliSettingsPath('/home/u')).toBe(join('/home/u', '.codebuddy', 'settings.json'));
    });
});

describe('normalizeVaultPath', () => {
    it('反斜杠转正斜杠', () => {
        expect(normalizeVaultPath('H:\\obsidian\\vault')).toBe('H:/obsidian/vault');
    });
    it('已是正斜杠则不变', () => {
        expect(normalizeVaultPath('/home/u/vault')).toBe('/home/u/vault');
    });
});

describe('isVaultAuthorized', () => {
    it('settings 非对象 → false', () => {
        expect(isVaultAuthorized(null, '/v')).toBe(false);
    });

    it('已信任但缺权限 → false', () => {
        expect(isVaultAuthorized({ trustedDirectories: ['/v'] }, '/v')).toBe(false);
    });

    it('权限齐全但未信任 → false', () => {
        expect(isVaultAuthorized({ permissions: { allow: [...LLM_WIKI_PERMISSIONS] } }, '/v')).toBe(false);
    });

    it('信任 + 全权限 → true', () => {
        const s = { trustedDirectories: ['/v'], permissions: { allow: [...LLM_WIKI_PERMISSIONS] } };
        expect(isVaultAuthorized(s, '/v')).toBe(true);
    });

    it('Windows 路径规范化后匹配', () => {
        const s = { trustedDirectories: ['H:/obsidian/vault'], permissions: { allow: [...LLM_WIKI_PERMISSIONS] } };
        expect(isVaultAuthorized(s, 'H:\\obsidian\\vault')).toBe(true);
    });
});

describe('buildAuthorizedSettings', () => {
    it('settings 非对象（文件不存在）→ 新建完整结构', () => {
        const r = buildAuthorizedSettings(null, 'H:\\v')!;
        expect(r.trustedDirectories).toEqual(['H:/v']);
        expect((r.permissions as { allow: string[] }).allow).toEqual([...LLM_WIKI_PERMISSIONS]);
    });

    it('已有其他路径 → 补 vault 且保留现有路径', () => {
        const s = { trustedDirectories: ['/other'], foo: 'bar' };
        const r = buildAuthorizedSettings(s, '/v')!;
        expect(r.trustedDirectories).toEqual(['/other', '/v']);
        expect(r.foo).toBe('bar');
    });

    it('缺个别权限 → 补 allow（并集）', () => {
        const s = { trustedDirectories: ['/v'], permissions: { allow: ['Write', 'Read'] } };
        const r = buildAuthorizedSettings(s, '/v')!;
        const allow = (r.permissions as { allow: string[] }).allow;
        expect(new Set(allow)).toEqual(new Set(LLM_WIKI_PERMISSIONS));
    });

    it('已完全授权 → null（无需改动）', () => {
        const s = { trustedDirectories: ['/v'], permissions: { allow: [...LLM_WIKI_PERMISSIONS] } };
        expect(buildAuthorizedSettings(s, '/v')).toBeNull();
    });

    it('不可变：原对象不被改动', () => {
        const s = { trustedDirectories: ['/other'] };
        buildAuthorizedSettings(s, '/v');
        expect(s.trustedDirectories).toEqual(['/other']);
    });
});

describe('applyVaultAuth (集成，tmpdir)', () => {
    let dir: string;
    beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'bb-auth-')); });
    afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

    it('首次 → created 写文件，二次 → already 幂等', async () => {
        const r1 = await applyVaultAuth('H:\\v', dir);
        expect(r1.status).toBe('created');
        const parsed = JSON.parse(await readFile(join(dir, '.codebuddy', 'settings.json'), 'utf-8'));
        expect(parsed.trustedDirectories).toContain('H:/v');

        const r2 = await applyVaultAuth('H:\\v', dir);
        expect(r2.status).toBe('already');
    });

    it('已有其他配置 → added，保留现有字段', async () => {
        const codebuddyDir = join(dir, '.codebuddy');
        mkdirSync(codebuddyDir, { recursive: true });
        writeFileSync(join(codebuddyDir, 'settings.json'), JSON.stringify({ trustedDirectories: ['/other'], custom: 1 }), 'utf-8');

        const r = await applyVaultAuth('/v', dir);
        expect(r.status).toBe('added');
        const parsed = JSON.parse(await readFile(join(codebuddyDir, 'settings.json'), 'utf-8'));
        expect(parsed.trustedDirectories).toEqual(['/other', '/v']);
        expect(parsed.custom).toBe(1);
    });
});

describe('readCliSettings', () => {
    it('文件不存在 → null；正常 → 解析；损坏 → null', async () => {
        const d = mkdtempSync(join(tmpdir(), 'bb-readcli-'));
        try {
            expect(await readCliSettings(d)).toBeNull();
            const cb = join(d, '.codebuddy');
            mkdirSync(cb, { recursive: true });
            writeFileSync(join(cb, 'settings.json'), JSON.stringify({ a: 1 }), 'utf-8');
            expect(await readCliSettings(d)).toEqual({ a: 1 });
            writeFileSync(join(cb, 'settings.json'), '{bad', 'utf-8');
            expect(await readCliSettings(d)).toBeNull();
        } finally {
            rmSync(d, { recursive: true, force: true });
        }
    });
});
// P2 引导式登录：只读 CLI 日志里的 `userId changed: -> <uuid>`，判断登录是否真的恢复。
describe('hasLoginEventSince（登录成功日志检测）', () => {
    const uuid = '11111111-1111-4111-8111-111111111111';
    let dir: string;

    function dayName(d: Date): string {
        const p = (n: number) => String(n).padStart(2, '0');
        return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
    }
    function stamp(d: Date): string {
        const p = (n: number) => String(n).padStart(2, '0');
        return `${d.getFullYear()}/${d.getMonth() + 1}/${d.getDate()} `
            + `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}.${String(d.getMilliseconds()).padStart(3, '0')}`;
    }
    function writeLog(ts: Date, line: string): void {
        const dayDir = join(dir, '.codebuddy', 'logs', dayName(ts));
        mkdirSync(dayDir, { recursive: true });
        writeFileSync(join(dayDir, 'proj__test.log'), `[${stamp(ts)}] [Info] [pid=1] ${line}\n`, 'utf-8');
    }

    beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'bb-login-log-')); });
    afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

    it('since 之后出现 userId changed -> uuid → true', async () => {
        writeLog(new Date(Date.now() - 60_000), `userId changed:  -> ${uuid}`);
        await expect(hasLoginEventSince(Date.now() - 120_000, dir)).resolves.toBe(true);
    });

    it('事件早于 since → false', async () => {
        writeLog(new Date(Date.now() - 600_000), `userId changed:  -> ${uuid}`);
        await expect(hasLoginEventSince(Date.now() - 60_000, dir)).resolves.toBe(false);
    });

    it('忽略 `<init> -> <empty>` 这类非登录行', async () => {
        writeLog(new Date(), 'userId changed: <init> -> <empty>');
        await expect(hasLoginEventSince(Date.now() - 60_000, dir)).resolves.toBe(false);
    });

    it('日志目录不存在 → false（不抛错）', async () => {
        await expect(hasLoginEventSince(Date.now() - 60_000, join(dir, 'missing'))).resolves.toBe(false);
    });
});

describe('hasLoginEventSince：多版本登录标记', () => {
    let dir: string;
    function dayName(d: Date): string {
        const p = (n: number) => String(n).padStart(2, '0');
        return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
    }
    function stamp(d: Date): string {
        const p = (n: number) => String(n).padStart(2, '0');
        return `${d.getFullYear()}/${d.getMonth() + 1}/${d.getDate()} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}.${String(d.getMilliseconds()).padStart(3, '0')}`;
    }
    beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'bb-login-mark-')); });
    afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

    it('auth_success / 认证成功 单独出现不算登录成功（2.9.2 窄化为只认 userId changed）', async () => {
        const ts = new Date(Date.now() - 30_000);
        const dayDir = join(dir, '.codebuddy', 'logs', dayName(ts));
        mkdirSync(dayDir, { recursive: true });
        writeFileSync(join(dayDir, 'proj__test.log'), `[${stamp(ts)}] [Info] [AuthenticationSessionListener] [auth_success: user] 认证成功\n`, 'utf-8');
        await expect(findLatestLoginEventSince(Date.now() - 60_000, dir)).resolves.toBeNull();
        await expect(hasLoginEventSince(Date.now() - 60_000, dir)).resolves.toBe(false);
    });

    it('返回最新的 userId changed -> uuid 时间戳（触发真实探测用）', async () => {
        const older = new Date(Date.now() - 90_000);
        const newer = new Date(Date.now() - 20_000);
        const uuid = '22222222-2222-4222-8222-222222222222';
        for (const [ts, tag] of [[older, 'a'], [newer, 'b']] as Array<[Date, string]>) {
            const dayDir = join(dir, '.codebuddy', 'logs', dayName(ts));
            mkdirSync(dayDir, { recursive: true });
            writeFileSync(
                join(dayDir, `proj__${tag}.log`),
                `[${stamp(ts)}] [Info] [pid=1] userId changed:  -> ${uuid}\n`,
                'utf-8',
            );
        }
        await expect(findLatestLoginEventSince(Date.now() - 120_000, dir)).resolves.toBe(newer.getTime());
    });
});
