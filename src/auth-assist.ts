// ==================== P3 LLM Wiki 授权辅助 ====================
//
// 对应 workbuddy/llm-wiki-auth-prompt.txt 的一次性授权，产品化为「一键授权」：
// 把 Vault 路径写入 CodeBuddy 全局配置 ~/.codebuddy/settings.json 的
// trustedDirectories + permissions.allow，让模型（ACP 常驻进程）有权限读/写 Vault。
//
// 设计要点（不可变 + 幂等）：
// - 只「打补丁」，绝不覆盖用户已有配置（保留 trustedDirectories 已有项、allow 已有项、其余字段）；
// - 已授权时返回 null（无需改动），调用方据此提示「已授权」；
// - Windows 路径规范化成正斜杠（CLI 配置约定）。
// 所有 fs 函数允许注入 homeDir 以便 jest 单测。

import { homedir } from 'os';
import { join } from 'path';
import { statSync } from 'fs';
import { readFile, readdir, mkdir, stat, writeFile } from 'fs/promises';
import { LLM_WIKI_PERMISSIONS } from './llm-wiki';

/** CLI 全局配置文件路径（~/.codebuddy/settings.json）。 */
export function cliSettingsPath(homeDir: string = homedir()): string {
    return join(homeDir, '.codebuddy', 'settings.json');
}

/** Windows 路径规范化为正斜杠（CLI 配置约定）。 */
export function normalizeVaultPath(vaultPath: string): string {
    return vaultPath.replace(/\\/g, '/');
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function stringArray(value: unknown): string[] {
    return Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : [];
}

/** 取 settings 中的 trustedDirectories（规范化后的字符串数组，缺失回退 []）。 */
function trustedDirs(settings: Record<string, unknown>): string[] {
    return stringArray(settings['trustedDirectories']).map(normalizeVaultPath);
}

/** 取 settings 中的 permissions.allow（字符串数组，缺失回退 []）。 */
function allowedPerms(settings: Record<string, unknown>): string[] {
    const permissions = settings['permissions'];
    if (!isRecord(permissions)) return [];
    return stringArray(permissions['allow']);
}

/** Vault 是否已完全授权（已信任 + 权限齐全）。 */
export function isVaultAuthorized(settings: unknown, vaultPath: string): boolean {
    if (!isRecord(settings)) return false;
    const vault = normalizeVaultPath(vaultPath);
    const dirs = new Set(trustedDirs(settings));
    const allow = new Set(allowedPerms(settings));
    if (!dirs.has(vault)) return false;
    return LLM_WIKI_PERMISSIONS.every((p) => allow.has(p));
}

/**
 * 生成打补丁后的 settings（不可变，返回新对象；原对象不改动）。
 * - settings 非对象（配置文件不存在）→ 返回新建完整结构；
 * - 已完全授权 → 返回 null（无需改动）。
 */
export function buildAuthorizedSettings(
    settings: unknown,
    vaultPath: string,
): Record<string, unknown> | null {
    const vault = normalizeVaultPath(vaultPath);

    // 文件不存在 → 新建
    if (!isRecord(settings)) {
        return {
            trustedDirectories: [vault],
            permissions: { allow: [...LLM_WIKI_PERMISSIONS] },
        };
    }

    const dirs = trustedDirs(settings);
    const allow = allowedPerms(settings);
    const needDirs = !dirs.includes(vault);
    const missingPerms = LLM_WIKI_PERMISSIONS.filter((p) => !allow.includes(p));

    // 已完全授权 → 无需改动
    if (!needDirs && missingPerms.length === 0) return null;

    const nextDirs = needDirs ? [...dirs, vault] : dirs;
    const nextAllow = missingPerms.length > 0 ? [...allow, ...missingPerms] : allow;
    const permissions = isRecord(settings['permissions']) ? settings['permissions'] : {};
    return {
        ...settings,
        trustedDirectories: nextDirs,
        permissions: { ...permissions, allow: nextAllow },
    };
}

/** 授权结果（供 UI 提示 + 单测断言）。 */
export interface AuthApplyResult {
    /** already：已授权未改动；added：补打补丁写回；created：新建配置文件 */
    status: 'already' | 'added' | 'created';
    path: string;
}

/**
 * 应用授权补丁：读 → 补 → 写 ~/.codebuddy/settings.json（不存在则建目录+文件）。
 * 幂等：已授权时直接返回 already，不改写文件。
 */
/** 读 `~/.codebuddy/settings.json`（文件不存在/为空/解析失败 → null）。 */
export async function readCliSettings(homeDir: string = homedir()): Promise<unknown> {
    let raw: string;
    try {
        raw = await readFile(cliSettingsPath(homeDir), 'utf-8');
    } catch {
        return null;
    }
    if (!raw.trim()) return null;
    try {
        return JSON.parse(raw);
    } catch {
        return null;
    }
}

/**
 * 是否存在「CodeBuddy CLI 已登录/已初始化的迹象」（只探测存在性，不读内容，守安全边界）。
 * settings.json 只是配置，登录态真正落在 ~/.codebuddy 下的 local_storage / sessions / user-state.json。
 * 有的机器 settings.json 缺失或空，但登录早已完成——只凭 settings.json 判「未就绪」会误报（引导条无法收起）。
 * 任一登录迹象存在即视为已初始化，用于「重新检测」引导条的收起判定。
 */
export function hasCliLoginTraces(homeDir: string = homedir()): boolean {
    const base = join(homeDir, '.codebuddy');
    const markers = ['local_storage', 'sessions', 'user-state.json', 'settings.json'];
    for (const m of markers) {
        try {
            const st = statSync(join(base, m));
            if (st) return true;
        } catch {
            /* 该标记不存在，继续看下一个 */
        }
    }
    return false;
}

// ==================== 登录成功检测（P2 引导式登录）====================

/**
 * CLI 登录成功时的日志行（实测 2026-11-26）：
 *   `[2026/11/26 22:12:19.961] [Info] ... userId changed:  -> <uuid>`
 * `<init> -> <empty>` 这类不是有效登录，UUID 校验会排除。
 */
const LOGIN_LINE_PREFIX = /^\[(\d{4})\/(\d{1,2})\/(\d{1,2})[ T](\d{1,2}):(\d{2}):(\d{2})(?:\.(\d{1,3}))?\]/;

/**
 * 登录成功标记：**只接受** `userId changed: -> <uuid>`。
 * 不再接受 auth_success/认证成功——CLI 启动时带着本地缓存但被服务器拒绝的 token
 * 也会写这类事件，单独出现不能证明登录可用（2.9.2 修复假成功）。
 */
const LOGIN_MARKERS: RegExp[] = [
    /userId changed:.*->\s*[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}\s*$/i,
];

/**
 * sinceMs 之后**最新**一次真实登录事件的时间戳（无则 null）。
 * 只作为「触发一次真实探测」的信号，本身不直接判定登录成功。
 */
export async function findLatestLoginEventSince(
    sinceMs: number,
    homeDir: string = homedir(),
): Promise<number | null> {
    const logsRoot = join(homeDir, '.codebuddy', 'logs');
    let days: string[];
    try {
        days = (await readdir(logsRoot, { withFileTypes: true }))
            .filter((e) => e.isDirectory() && /^\d{4}-\d{2}-\d{2}$/.test(e.name))
            .map((e) => e.name)
            .sort()
            .slice(-2);
    } catch {
        return null;
    }

    let latest: number | null = null;
    for (const day of days) {
        const dir = join(logsRoot, day);
        let files: string[];
        try {
            files = (await readdir(dir)).filter((f) => f.endsWith('.log'));
        } catch {
            continue;
        }
        for (const f of files) {
            const filePath = join(dir, f);
            try {
                const st = await stat(filePath);
                if (st.mtimeMs < sinceMs - 5 * 60_000) continue;
                const text = await readFile(filePath, 'utf-8');
                for (const raw of text.split('\n')) {
                    const trimmed = raw.trim();
                    const prefix = LOGIN_LINE_PREFIX.exec(trimmed);
                    if (!prefix) continue;
                    if (!LOGIN_MARKERS.some((marker) => marker.test(trimmed))) continue;
                    const ts = new Date(
                        Number(prefix[1]),
                        Number(prefix[2]) - 1,
                        Number(prefix[3]),
                        Number(prefix[4]),
                        Number(prefix[5]),
                        Number(prefix[6]),
                        Number(prefix[7] ?? '0'),
                    ).getTime();
                    if (!Number.isFinite(ts)) continue;
                    if (ts >= sinceMs - 5_000 && (latest === null || ts > latest)) {
                        latest = ts;
                    }
                }
            } catch { /* 文件被删/无权限：忽略 */ }
        }
    }
    return latest;
}

/** sinceMs 之后是否出现过登录标记（仅触发探测用；不代表登录真的可用）。 */
export async function hasLoginEventSince(
    sinceMs: number,
    homeDir: string = homedir(),
): Promise<boolean> {
    return (await findLatestLoginEventSince(sinceMs, homeDir)) !== null;
}

export async function applyVaultAuth(
    vaultPath: string,
    homeDir: string = homedir(),
): Promise<AuthApplyResult> {
    const path = cliSettingsPath(homeDir);
    const settings = await readCliSettings(homeDir);
    const existed = isRecord(settings);
    const patched = buildAuthorizedSettings(settings, vaultPath);
    if (patched === null) {
        return { status: 'already', path };
    }

    await mkdir(join(homeDir, '.codebuddy'), { recursive: true });
    await writeFile(path, JSON.stringify(patched, null, 2) + '\n', 'utf-8');
    return { status: existed ? 'added' : 'created', path };
}