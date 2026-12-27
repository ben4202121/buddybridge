import {
    buildAppleScript,
    buildCliLaunchCommand,
    buildWindowsLoginLauncherFile,
    buildCommandFileContent,
    buildPosixCommand,
    buildWindowsInvocation,
    detectWindowsTerminal,
    findLoginEnvOverrides,
    isBundledCli,
    quotePosixPath,
    quoteWindowsPath,
    stripLoginEnv,
} from '../src/login-assist';

// 需求来源（开发侧 7 条）：GUI 终端不继承 PATH，必须用完整路径；Windows 引号不能多套 ^；
// 路径含空格/括号/&/^/中文都要正确；macOS 优先 .command + open；环境凭据变量要提示并剥离。

describe('引号工具', () => {
    it.each([
        ['C:\\Program Files\\nodejs\\codebuddy.cmd'],
        ['C:\\Program Files (x86)\\Tencent\\codebuddy.cmd'],
        ['C:\\tools\\a&b\\codebuddy.cmd'],
        ['C:\\tools\\a^b\\codebuddy.cmd'],
        ['C:\\工具\\中文 路径\\codebuddy.cmd'],
    ])('Windows：只在外面加双引号，不做 ^ 转义 → %s', (p) => {
        expect(quoteWindowsPath(p)).toBe(`"${p}"`);
    });

    it('POSIX：单引号包裹，内部单引号转义', () => {
        expect(quotePosixPath('/Users/a b/工具/cli')).toBe(`'/Users/a b/工具/cli'`);
        expect(quotePosixPath("/Users/o'brien/cli")).toBe(`'/Users/o'\\''brien/cli'`);
    });
});

describe('buildCliLaunchCommand（复刻三分支）', () => {
    it('.cmd / .exe → 直接执行完整路径（不裸 codebuddy）', () => {
        const cmd = buildCliLaunchCommand('C:\\Program Files\\nodejs\\codebuddy.cmd', undefined, 'win32');
        expect(cmd).toEqual({
            argv: ['C:\\Program Files\\nodejs\\codebuddy.cmd'],
            display: '"C:\\Program Files\\nodejs\\codebuddy.cmd"',
            viaNode: false,
        });
        const exe = buildCliLaunchCommand('C:\\tools\\codebuddy.exe', undefined, 'win32');
        expect(exe?.viaNode).toBe(false);
        expect(exe?.argv).toEqual(['C:\\tools\\codebuddy.exe']);
    });

    it('裸脚本（无扩展名）→ node 完整路径 + 脚本', () => {
        const launch = buildCliLaunchCommand(
            '/Users/u/.codebuddy-cli/bin/codebuddy',
            '/Users/u/.workbuddy/binaries/node/versions/22/bin/node',
            'darwin',
        );
        expect(launch).toEqual({
            argv: ['/Users/u/.workbuddy/binaries/node/versions/22/bin/node', '/Users/u/.codebuddy-cli/bin/codebuddy'],
            display: "'/Users/u/.workbuddy/binaries/node/versions/22/bin/node' '/Users/u/.codebuddy-cli/bin/codebuddy'",
            viaNode: true,
        });
    });

    it('裸 codebuddy / 相对路径 / 控制字符 → 拒绝（GUI 终端没有 PATH；防注入）', () => {
        expect(buildCliLaunchCommand('codebuddy', undefined, 'win32')).toBeNull();
        expect(buildCliLaunchCommand('tools/codebuddy', '/usr/bin/node', 'darwin')).toBeNull();
        expect(buildCliLaunchCommand('', undefined, 'darwin')).toBeNull();
        expect(buildCliLaunchCommand('/tmp/a\nb/codebuddy', '/usr/bin/node', 'darwin')).toBeNull();
        expect(buildCliLaunchCommand('/tmp/a\0b/codebuddy', '/usr/bin/node', 'darwin')).toBeNull();
    });

    it('裸 node（PATH 依赖）→ 拒绝', () => {
        expect(buildCliLaunchCommand('/opt/cli/codebuddy', 'node', 'darwin')).toBeNull();
    });
});

describe('buildWindowsInvocation', () => {
    const launch = buildCliLaunchCommand('C:\\Program Files\\cli\\codebuddy.cmd', undefined, 'win32')!;

    it('有 Windows Terminal → wt.exe cmd.exe /k <raw argv>', () => {
        expect(buildWindowsInvocation(launch, true)).toEqual({
            file: 'wt.exe',
            args: ['cmd.exe', '/k', 'C:\\Program Files\\cli\\codebuddy.cmd'],
            display: 'wt.exe cmd.exe /k "C:\\Program Files\\cli\\codebuddy.cmd"',
        });
    });

    it('无 Windows Terminal → cmd.exe /c start "" cmd.exe /k <raw argv>', () => {
        expect(buildWindowsInvocation(launch, false)).toEqual({
            file: 'cmd.exe',
            args: ['/c', 'start', '', 'cmd.exe', '/k', 'C:\\Program Files\\cli\\codebuddy.cmd'],
            display: 'cmd.exe /c start "" cmd.exe /k "C:\\Program Files\\cli\\codebuddy.cmd"',
        });
    });

    it('参数含空格/括号/&/^/中文时 argv 保持原样（由 spawn 引号处理，不再套 ^）', () => {
        const weird = buildCliLaunchCommand('C:\\工具 & (x86)^\\a b\\codebuddy.cmd', undefined, 'win32')!;
        const inv = buildWindowsInvocation(weird, false);
        expect(inv.args[inv.args.length - 1]).toBe('C:\\工具 & (x86)^\\a b\\codebuddy.cmd');
        expect(inv.display).toContain('"C:\\工具 & (x86)^\\a b\\codebuddy.cmd"');
        expect(inv.display).not.toContain('^&');
    });
});

describe('macOS / POSIX 启动', () => {
    const argv = ['/Users/u/My Tools/node', "/Users/u/.codebuddy-cli/bin/codebuddy"];

    it('buildPosixCommand 正确转义空格/引号', () => {
        expect(buildPosixCommand(argv)).toBe(
            `'/Users/u/My Tools/node' '/Users/u/.codebuddy-cli/bin/codebuddy'`,
        );
    });

    it('.command 文件含 shebang + 显式 unset 环境变量 + 可执行命令（open 方式不触发 TCC）', () => {
        const content = buildCommandFileContent(argv);
        expect(content.startsWith('#!/bin/sh\n')).toBe(true);
        expect(content).toContain('unset CODEBUDDY_API_KEY CODEBUDDY_AUTH_TOKEN CODEBUDDY_CONFIG_DIR WORKBUDDY_CONFIG_DIR');
        expect(content).toContain(buildPosixCommand(argv));
    });

    it('AppleScript 备选：转义反斜杠与双引号，并在命令前 unset 环境变量', () => {
        const script = buildAppleScript(['/Users/u/a"b/node', '/Users/u/cli']);
        expect(script).toContain('tell application "Terminal"');
        expect(script).toContain('do script');
        expect(script).toContain('a\\"b');
        expect(script).toContain('unset CODEBUDDY_API_KEY');
    });
});

describe('detectWindowsTerminal', () => {
    it('LOCALAPPDATA 下的 WindowsApps\\wt.exe 存在 → true', () => {
        const env = { LOCALAPPDATA: 'C:\\Users\\u\\AppData\\Local' };
        expect(detectWindowsTerminal(env, (p) => p.endsWith('WindowsApps\\wt.exe'))).toBe(true);
    });

    it('缺失/不存在 → false', () => {
        expect(detectWindowsTerminal({}, () => true)).toBe(false);
        expect(detectWindowsTerminal({ LOCALAPPDATA: 'C:\\x' }, () => false)).toBe(false);
    });
});

describe('登录环境变量（第 7 条）', () => {
    it('进程环境与 settings.json 的 env 都会被识别，含配置目录污染（中风险 2）', () => {
        const env = {
            CODEBUDDY_API_KEY: 'k',
            CODEBUDDY_AUTH_TOKEN: 't',
            CODEBUDDY_CONFIG_DIR: 'C:\\Users\\u\\.workbuddy',
        };
        const settings = {
            env: {
                CODEBUDDY_API_KEY: 'sk',
                CODEBUDDY_CONFIG_DIR: '/Users/u/.workbuddy',
            },
        };
        expect(findLoginEnvOverrides(env, settings)).toEqual([
            'CODEBUDDY_API_KEY',
            'CODEBUDDY_AUTH_TOKEN',
            'CODEBUDDY_CONFIG_DIR（指向 .workbuddy）',
            'CODEBUDDY_API_KEY（settings.json）',
            'CODEBUDDY_CONFIG_DIR（settings.json，指向 .workbuddy）',
        ]);
    });

    it('配置目录不是 .workbuddy → 不重复警告（自定义配置目录允许）', () => {
        expect(findLoginEnvOverrides({ CODEBUDDY_CONFIG_DIR: '/Users/u/.codebuddy' }, null)).toEqual([]);
    });

    it('空值/无配置 → []', () => {
        expect(findLoginEnvOverrides({ CODEBUDDY_API_KEY: '' }, { env: { CODEBUDDY_API_KEY: '  ' } })).toEqual([]);
        expect(findLoginEnvOverrides({}, null)).toEqual([]);
    });

    it('stripLoginEnv 只删除凭据/配置目录变量，且不修改原对象', () => {
        const env = {
            PATH: '/usr/bin',
            CODEBUDDY_API_KEY: 'k',
            CODEBUDDY_AUTH_TOKEN: 't',
            CODEBUDDY_CONFIG_DIR: '/x/.workbuddy',
            WORKBUDDY_CONFIG_DIR: '/x/.workbuddy',
            HOME: '/Users/u',
        };
        const stripped = stripLoginEnv(env);
        expect(stripped).toEqual({ PATH: '/usr/bin', HOME: '/Users/u' });
        expect(env.CODEBUDDY_API_KEY).toBe('k');
    });
});

describe('isBundledCli（第 2 条：内置 CLI 不给登录向导）', () => {
    it('bundled 路径 → true；官方/未知 → false', () => {
        expect(isBundledCli('C:\\Users\\u\\AppData\\Local\\Programs\\WorkBuddy\\resources\\app.asar.unpacked\\cli\\bin\\codebuddy.exe')).toBe(true);
        expect(isBundledCli('/Applications/WorkBuddy.app/Contents/Resources/app.asar.unpacked/cli/bin/codebuddy')).toBe(true);
        expect(isBundledCli('C:\\Users\\u\\AppData\\Roaming\\npm\\codebuddy.cmd')).toBe(false);
        expect(isBundledCli('/Users/u/.codebuddy-cli/bin/codebuddy')).toBe(false);
        expect(isBundledCli('C:\\custom\\codebuddy.exe')).toBe(false);
    });
});
// 用户实测反馈：向导只打开窗口、不自动输入 /login，普通用户看到 401 英文仍不会操作。
// Windows 启动器在窗口里给出中文提示，并在约 4–5 秒后尝试自动输入 /login + 回车。
describe('buildWindowsLoginLauncherFile（自动输入 /login）', () => {
    it('包含标题、中文提示、约 5 秒后 SendKeys /login{ENTER}、完整路径命令', () => {
        const content = buildWindowsLoginLauncherFile([
            'C:\\Program Files\\nodejs\\node.exe',
            'C:\\工具 & (x86)^\\cli.js',
        ]);
        expect(content).toContain('title BuddyBridge Login');
        expect(content).toContain('自动确认信任提示并输入 /login');
        expect(content).toContain('AppActivate($t)');
        expect(content).toContain('if(-not $ok){exit}'); // 安全守护：焦点不在登录窗口时绝不打字
        expect(content).toContain("SendKeys('{ENTER}')");
        expect(content).toContain("SendKeys('/login{ENTER}')");
        expect(content).toContain('"C:\\Program Files\\nodejs\\node.exe" "C:\\工具 & (x86)^\\cli.js"');
        expect(content).toContain('\r\n');
        expect(content).not.toContain('^&');
    });

    it('批处理里 % 需要双写，避免变量展开', () => {
        const content = buildWindowsLoginLauncherFile(['C:\\100%\\node.exe']);
        expect(content).toContain('C:\\100%%\\node.exe');
    });
});
