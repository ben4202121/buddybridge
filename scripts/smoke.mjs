#!/usr/bin/env node
// 本地冒烟脚本：类型检查 → 单测 → 生产构建（可选：真实 CLI 探测）。
// 用法：
//   node scripts/smoke.mjs          # 离线三件套
//   node scripts/smoke.mjs --real   # 额外跑真实 CLI（目录/print/ACP，免费模型）
//
// 说明：CI 只用前 3 步；--real 需要本机已安装并登录 CodeBuddy CLI，且会发少量免费模型请求。

import { spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const node = process.execPath;
const wantReal = process.argv.includes('--real');

function run(label, args, extraEnv = {}) {
    console.log(`\n=== ${label} ===`);
    const started = Date.now();
    const res = spawnSync(node, args, {
        cwd: root,
        stdio: 'inherit',
        env: { ...process.env, ...extraEnv },
    });
    const ms = Date.now() - started;
    if (res.status !== 0) {
        console.error(`\n[smoke] ${label} FAILED (${ms}ms, exit ${res.status ?? res.signal})`);
        process.exit(res.status || 1);
    }
    console.log(`[smoke] ${label} ok (${ms}ms)`);
}

run('typecheck', [join(root, 'node_modules/typescript/bin/tsc'), '-noEmit', '-skipLibCheck']);
run('tests', [join(root, 'node_modules/jest/bin/jest.js'), '--runInBand']);
run('build', [join(root, 'esbuild.config.mjs'), 'production']);

if (wantReal) {
    run('real CLI probes', [join(root, 'node_modules/jest/bin/jest.js'), '--runInBand', 'tests/real-cli.test.ts'], {
        BB_REAL_CLI: '1',
    });
}

console.log('\n[smoke] all checks passed');