// ==================== i18n（P2.7 界面国际化） ====================
//
// 范围铁律（用户明确约定）：
// - 只作用于「插件 UI 表面」与「系统注入标记」（方案 A：标记跟随界面语言）；
// - 用户发出的消息文本永远原样转发（中发中、英发英），绝不翻译；
// - 聊天记录中的既有内容、CLI 输出、日志保持原样。
//
// 语言检测跟随 Obsidian（localStorage['language']，如 'zh-CN' / 'en-US'），
// 以 zh 开头 → 中文，否则英文。

export type Lang = 'zh' | 'en';

/** 当前界面语言：localStorage['language'] 以 zh 开头 → 中文，缺省按 navigator.language 兜底。 */
export function detectLanguage(): Lang {
    try {
        const stored = typeof localStorage !== 'undefined' ? localStorage.getItem('language') : null;
        const raw = stored || (typeof navigator !== 'undefined' ? navigator.language : '') || '';
        return raw.toLowerCase().startsWith('zh') ? 'zh' : 'en';
    } catch {
        return 'zh';
    }
}

// ==================== 词典 ====================

const ZH: Record<string, string> = {
    // 视图标题
    'view.title': 'BuddyBridge 聊天',

    // 命令描述（/command 下拉：仅 CodeBuddy 有效命令 + LLM Wiki 内置命令）
    'cmd.init': '初始化 CodeBuddy 仓库',
    'cmd.summarize': '总结并压缩对话上下文',
    'cmd.rules': '生成代码规范规则',
    'cmd.explain': '解释代码工作原理',
    'cmd.fix': '自动修复代码问题',
    'cmd.tests': '生成单元测试',
    'cmd.cr': '审查代码质量',
    'cmd.wikiInit': '初始化 LLM Wiki 知识库',
    'cmd.wikiIngest': '摄入资料到 LLM Wiki',
    'cmd.wikiQuery': '查询 LLM Wiki 知识库',
    'cmd.wikiLint': '检查 LLM Wiki 健康',
    'cmd.attachCurrentNote': '附加当前笔记到会话',

    // P2.4 附加文件
    'attach.title': '附加文件',
    'attach.remove': '移除',
    'attach.empty': '无附加文件',
    'attach.menu': '附加到 BuddyBridge 会话',
    'attach.notice': '已附加 {n} 个文件到当前会话',
    'attach.invalid': '无法附加：{path}',
    'attach.noActiveNote': '没有打开的笔记，请先在编辑器中打开一个文件',
    'attach.dropHint': '拖入文件以附加到当前会话',
    'attach.truncated': '\n…[内容过长已截断，可让 AI 读取原文件]',
    'attach.truncatedNotice': '部分附加文件内容过长已截断（命令行长度限制），需要全文时请让 AI 直接读取原文件',

    // P2.8 技能
    'tab.heading.skills': '技能（官方）',
    'settings.skillsIntro': '调用 CodeBuddy 官方技能',
    'settings.skillsIntroDesc': '技能调用是 CLI 原生能力：从官方市场安装技能后，在聊天中直接说"用 X 技能处理..."即可触发，无需插件桥接。',
    'settings.installedTitle': '已安装技能',
    'settings.installedDesc': '刷新后勾选要启用的技能；启用后随每条消息注入提示，引导模型优先使用。',
    'settings.refreshBtn': '刷新',
    'settings.installedEmpty': '未检测到已安装技能。从下方官方市场复制安装命令，装完需完全重启 CodeBuddy/WorkBuddy 才生效。',
    'settings.installedScanFail': '技能探测失败：{msg}',
    'settings.installedEnable': '启用',
    'settings.marketTitle': '官方技能市场（{n} 个）',
    'settings.marketSearch': '搜索技能名称...',
    'settings.copyInstall': '复制安装命令',
    'settings.copyInstallDone': '已复制：{cmd}（粘贴到终端执行，装完重启生效）',
    'settings.copyInstallFail': '复制失败，请手动执行：{cmd}',
    'settings.restartHint': '💡 安装技能后需完全退出并重开 CodeBuddy/WorkBuddy（或重启 Obsidian），技能才会出现在 available_skills。',
    'marker.skill': '[系统注入·技能: {name}]',

    // P3 LLM Wiki
    'marker.llmWiki': '[系统注入·LLM Wiki]',
    'settings.llmWikiName': 'LLM Wiki 知识库（内置技能）',
    'settings.llmWikiDesc': '开启后把 LLM Wiki 管理规则注入每条消息，可在聊天中直接发 /wiki-init 初始化、/wiki-ingest 摄入资料、/wiki-query 查询、/wiki-lint 健康检查（模型会读写 Vault 内的 raw/ 与 wiki/ 目录）。',
    'settings.llmWikiAuthName': '文件访问授权',
    'settings.llmWikiAuthDesc': '把 Vault 路径写入 ~/.codebuddy/settings.json 的 trustedDirectories 与 permissions.allow，让模型有权限读写 Vault（仅补充，不覆盖既有配置）。',
    'settings.llmWikiAuthBtn': '一键授权',
    'settings.llmWikiAuthConfirm': '将把 Vault 路径（{path}）写入 CodeBuddy 全局配置 ~/.codebuddy/settings.json，授权模型读写 Vault 的 raw/ 与 wiki/ 目录。是否继续？',
    'settings.llmWikiAuthDone': '授权完成：{path}（建议重启 CodeBuddy 后生效）',
    'settings.llmWikiAuthAlready': '已授权，无需改动',
    'settings.llmWikiAuthFail': '授权失败：{msg}',

    // 标签页 / 新建对话
    'tab.close': '关闭对话',
    'tab.branch': '从这里继续新对话',
    'conv.new': '新建对话',
    'conv.branchSuffix': '（分支）',

    // 输入区
    'input.placeholder': '输入消息... (Shift+Enter 换行，Enter 发送)',
    'input.send': '发送',
    'input.stop': '停止',

    // 空态
    'empty.title': '开始新对话',
    'empty.subtitle': '输入消息开始聊天，或点击 + 新建对话',
    'empty.tips': '💡 提示',
    'tip.enter': 'Shift+Enter 换行，Enter 发送',
    'tip.commands': '输入 / 查看可用命令',
    'tip.context': '多轮对话自动保持上下文',

    // 思考 / 工具 / 错误卡
    'thinking.label': '思考中',
    'thinking.done': '已思考',
    'thinking.inline': '思考中...',
    'tool.title': '工具调用',
    'error.title': '请求失败',
    'error.retry': '重试',
    'error.retryAria': '重试上次发送',
    'error.hintPath': '请在 设置 → BuddyBridge → 连接 里点「自动检测」清空路径；仍找不到时，在终端运行 where codebuddy（Windows）或 which codebuddy（macOS）查看安装位置，把完整的可执行文件路径填进去。',
    'error.hintNode': '请确认 Node.js 已正确安装，或运行环境初始化提示词。',
    'error.hintTimeout': '请求超时，请重试。若刚切换过知识库或长时间未使用，旧会话可能已失效——可点「重试」或新建对话；仍失败再检查登录。',
    'error.hintRelogin': 'CodeBuddy CLI 登录已失效（长时间未使用会过期）。点聊天面板顶部的「打开登录向导」，按 3 步完成（约 1 分钟）。',
    'error.hintSubscription': '这是模型服务订阅问题（如 Volcengine CodingPlan 已过期/无效），不是 CodeBuddy CLI 登录问题。点「打开订阅管理页」续订；不想续订的话，到 设置 → BuddyBridge → 默认模型 → 刷新模型列表，换一个可用的官方模型（带「免费」标记）或选「跟随 CLI 默认」。',
    'error.openSubscription': '打开订阅管理页',
    'error.openModelSettings': '模型设置',
    'error.openPathSettings': '路径设置',
    'error.openSettingsFail': '无法自动打开插件设置，请手动到 设置 → BuddyBridge → 传输 → 默认模型（点「刷新模型列表」后选择可用模型）。',
    'error.hintModelSwitch': '当前账号无法使用这个模型（模型不可用/无权限/积分不足）。点「模型设置」打开 设置 → BuddyBridge → 传输 → 默认模型 → 刷新模型列表，选择带「免费」标记的可用模型，或选「跟随 CLI 默认」。',
    'error.hintThirdPartyModel': '这是第三方模型的配置问题：请在 CLI 的 models.json 里补全 url / apiKey，或让 WorkBuddy 帮你配置；也可以点「模型设置」换回官方模型。',
    'error.hintModelBusy': '模型服务繁忙（限流/过载）。先点「重试」；多次失败再点「模型设置」换一个模型。',
    'error.hintBundledCli': '当前使用的是 WorkBuddy 内置 CLI，它通常无法独立运行或登录。请安装官方独立 CLI：npm install -g @tencent-ai/codebuddy-code，在独立终端启动它并输入 /login 登录，再把它的完整路径填到设置里。',
    'error.hintEnvPolluted': '当前进程继承了 WorkBuddy 的配置目录环境变量（{dir}），CLI 会去错误目录读取登录态——这里报「未登录」多半是假警报。请从系统直接启动 Obsidian（或移除该环境变量）后重试；若登录确实过期，再重新登录。',
    'error.hintNoOutput': 'CLI 没有返回任何内容。可能是登录已失效、进程被中断或网络问题：先重试一次；若仍无回复，点顶部「打开登录向导」重新登录。',
    'error.hintInit': '还需要配置可用的 CodeBuddy CLI（复制配置提示词到 WorkBuddy 执行，安装并完成登录）。',

    // 2.9.3 终止维护（插件内一次性提示）
    'deprecation.bannerTitle': 'BuddyBridge 已停止维护',
    'deprecation.bannerBody': '官方客服确认：通过第三方工具调用 CodeBuddy CLI 属于非官方接入，可能影响账号。本版本已断开传输，不会再启动 CLI 或发起请求。建议关闭并卸载本插件，改用官方客户端。',
    'deprecation.dismiss': '知道了',
    'deprecation.blocked': 'BuddyBridge 已停止维护，不会再连接 CodeBuddy / WorkBuddy。请卸载本插件，改用官方客户端。',
    'deprecation.inputDisabled': '已停止维护，不会连接 CodeBuddy / WorkBuddy；请卸载本插件。',

    // 档 1 无感初始化 · 引导条（独立 CLI 主线）
    'init.bannerTitle': 'BuddyBridge 需要先配置可用的 CodeBuddy CLI',
    'init.bannerDesc': '本插件通过官方 CodeBuddy CLI 调用 AI。请完成一次配置（WorkBuddy 会帮你安装并登录），之后即可正常对话。注意：WorkBuddy 安装包内置的 lite CLI 通常无法独立运行/登录，请使用官方独立 CLI。',
    'init.copyBtn': '复制配置提示词',
    'init.copied': '已复制。请在 WorkBuddy 的对话框中粘贴并发送，按它的指引安装 CodeBuddy CLI 并完成登录，然后完全重启 Obsidian。',
    'init.copyFail': '复制失败，请在插件安装目录或仓库中查看配置提示词。',
    'init.openWorkbuddy': '打开 WorkBuddy',
    'init.retestBtn': '配置完成后重新检测',
    'init.retestOk': '检测通过：CodeBuddy CLI 已就绪且 Vault 已授权，引导条已收起。',
    'init.autoReady': '环境已就绪，引导条已自动收起。',
    'init.retestFail': '仍未检测到 CodeBuddy CLI 登录迹象。请先复制配置提示词到 WorkBuddy 完成初始化与登录。',
    'init.retestAuthMissing': '已检测到登录，但 Vault 尚未授权（模型无法读写笔记）。请点「一键授权」，或到 设置 → 文件访问授权 → 一键授权。',
    'init.authBtn': '一键授权 Vault',
    'init.authVaultMissing': '无法获取 Vault 路径，请在 Obsidian 中打开一个仓库后再试。',
    'init.authAlready': '已授权，无需改动。',
    'init.authDone': '授权完成：已把 Vault 写入 {path}（建议重启 CodeBuddy 后生效）。',
    'init.authFail': '授权失败：{msg}',

    // 登录失效（relogin 模式）
    'init.reloginTitle': 'CodeBuddy CLI 登录已失效',
    'init.reloginDesc': '登录已过期。点「打开登录向导」按 3 步完成（约 1 分钟）：打开登录窗口 → 在窗口里粘贴 /login 回车 → 浏览器授权后自动检测。也可以复制启动命令，自己在独立终端里输入 /login。',
    'init.reloginGuideBtn': '打开登录向导',
    'loginGuide.title': '重新登录 CodeBuddy CLI',
    'loginGuide.intro': 'CodeBuddy 的登录已过期。按下面 3 步操作，约 1 分钟完成。',
    'loginGuide.envWarn': '检测到 {keys}：它们会覆盖交互登录，可能导致登录看似成功但实际无效。请先在终端环境或 CLI 配置中移除，再重新登录。',
    'loginGuide.step1Title': '① 打开登录窗口',
    'loginGuide.openBtn': '打开登录窗口',
    'loginGuide.openOk': '登录窗口已打开，几秒后会自动确认信任提示并输入 /login。若没有自动登录，请在窗口里粘贴 /login 并回车。',
    'loginGuide.openOkCopyFail': '登录窗口已打开；自动复制 /login 失败。若几秒后没有自动登录，请手动输入 /login 后回车。',
    'loginGuide.openFail': '没能自动打开窗口：{msg}。请复制下面的启动命令，自己打开命令行窗口粘贴运行。',
    'loginGuide.noLaunch': '无法构造完整启动命令（没有解析到 CLI 或 Node 的完整路径）。请检查设置页的 CodeBuddy 路径 / Node 路径。',
    'loginGuide.commandLabel': '启动命令（备用，可复制）',
    'loginGuide.copyCommandBtn': '复制启动命令',
    'loginGuide.commandCopied': '启动命令已复制。',
    'loginGuide.step2Title': '② 在窗口里输入 /login',
    'loginGuide.step2Detail': '窗口会自动确认信任提示并尝试输入 /login；若没有出现，请在窗口里粘贴 /login 后回车。若 CLI 询问 “Do you trust the files in this folder?”，直接按回车（默认信任当前文件夹）。浏览器会弹出授权页，请在 5 分钟内完成；窗口先不要关。',
    'loginGuide.copyLoginBtn': '复制 /login',
    'loginGuide.loginCopied': '已复制 /login。请粘贴到 CLI 窗口后回车。',
    'loginGuide.step3Title': '③ 完成浏览器授权后，点这里检测',
    'loginGuide.detectBtn': '检测登录',
    'loginGuide.detected': '检测到登录成功，CodeBuddy CLI 已恢复。',
    'loginGuide.notDetected': '还没检测到登录成功。请确认已粘贴 /login 并回车、浏览器授权已完成、窗口没有关闭。',
    'loginGuide.probeAuthFail': '仍未登录：CLI 返回 401。请确认终端里已完成 /login 和浏览器授权（5 分钟窗口），然后重新检测。',
    'loginGuide.probeUnknown': '无法自动验证登录状态（可能没有可用的免费模型，或 CLI 无响应）。请在终端完成登录后直接发送一条消息测试。',
    'loginGuide.waiting': '等待浏览器授权完成…（保持窗口打开）',
    'loginGuide.openFailWin': '无法启动 cmd/wt.exe。请改用下面的复制命令。',
    'loginGuide.openFailMac': '无法启动 Terminal（open/AppleScript 都失败）。请改用下面的复制命令。',
    'loginGuide.openFailLinux': '未找到可用终端。请改用下面的复制命令。',
    'init.reloginCopyBtn': '复制登录启动命令',
    'init.reloginCopied': '已复制：{cmd}　运行它进入 CLI 界面，输入 /login 回车，完成浏览器授权后点「重新检测」。',
    'init.reloginRetestBtn': '重新检测登录状态',
    'init.reloginDetected': '检测到新的登录成功记录：CodeBuddy CLI 登录已恢复。',
    'init.reloginNotFound': '还没检测到登录成功的记录。请确认：① 已在独立终端运行上面的启动命令；② 在 CLI 界面里输入了 /login 并回车；③ 浏览器授权在 5 分钟内完成（超时需重来）。完成后点「重新检测」。',

    // 消息占位 / 前缀
    'msg.stopped': '（已停止）',
    'msg.noResponse': '（无响应：CLI 没有返回任何内容）',
    'msg.errorPrefix': '错误: ',
    'role.user': '用户',
    'role.assistant': '助手',

    // 通知
    'notice.convFull': '对话已满（最多 {max} 个），请先删除旧对话再新建',
    'notice.requestFail': '请求失败: {msg}',
    'notice.sessionResetTimeout': '该会话超时且没有任何输出（常见于旧会话来自其他知识库/已失效）。已自动重置会话并保留近期对话，请重试。',
    'notice.gatewayEmpty': '上游网关无输出（Empty stream），已重置会话，请重试',
    'notice.permissionDenied': '工具「{name}」需要审批，当前版本尚未提供交互审批，已自动拒绝。可在设置里改权限模式（acceptEdits / bypassPermissions）。',

    // 队列
    'queue.delete': '删除该条',

    // 用量条（P2.5）
    'usage.label': '上下文 {tokens} / {window} ({pct}%)',

    // 系统注入标记（方案 A：跟随界面语言）
    'marker.currentNote': '[系统注入·当前笔记: {path}]',
    'marker.noNote': '[系统注入·当前笔记: 无]',
    'marker.vault': '[系统注入·Vault: {path}]',
    'marker.attachedFile': '[系统注入·附加文件: {path}]',
    'marker.attachedCount': '[系统注入·已附加 {n} 个文件，请逐一阅读并全部纳入参考]',
    'marker.forkTranscript': '[系统注入·分支上下文] 以下是你与此用户此前的对话（截至分支点），仅作背景参考：',
    'marker.sessionReset': '[系统注入·会话重置] 以下是你与此用户此前的对话（会话已因网关故障重置），仅作背景参考：',

    // 设置页
    'tab.heading.connection': '连接配置',
    'settings.pathName': 'CodeBuddy 路径',
    'settings.pathDesc': '留空即自动检测（推荐）。自动检测优先选择官方独立 CLI（npm 全局安装、~/.codebuddy-cli 等）；如需手动指定，请填 codebuddy 可执行文件的完整路径。⚠️ 不要填 WorkBuddy 内置的 resources\\app.asar.unpacked\\cli\\bin 路径——那是 lite 构建，通常无法独立运行/登录。',
    'settings.pathPlaceholder': '留空自动检测（推荐）',
    'settings.pathClearTooltip': '清空路径，改为自动检测',
    'settings.pathCleared': '已清空路径，改为自动检测（下一条消息生效）',
    'settings.pathResolved': '当前解析：{path}',
    'settings.pathUnresolved': '自动探测失败：未找到 codebuddy。请点「自动检测」重试，或填写完整路径（可先在终端运行 where codebuddy / which codebuddy）。',
    'settings.nodeName': 'Node 路径（可选）',
    'settings.nodeDesc': '留空自动检测。仅当以纯脚本方式启动 codebuddy（非 .exe/.cmd）时使用。',
    'settings.autoDetect': '自动检测',
    'settings.timeoutName': 'CLI 空闲超时（秒）',
    'settings.timeoutDesc': '连续该时长无任何输出即判定卡死并终止（默认 60 秒）',
    'tab.heading.transport': '传输',
    'settings.transportName': '传输方式',
    'settings.transportDesc': 'ACP 常驻进程支持持久会话、进程内多轮上下文与工具授权交互；print 为旧路径（每条消息新进程）。变更对下一轮生效。',
    'settings.transportPrint': 'print（每条消息新进程）',
    'settings.transportAcp': 'ACP 常驻进程（持久会话）',
    'settings.permissionName': 'ACP 权限模式',
    'settings.permissionDesc': 'acceptEdits：文件编辑免确认，需授权的工具调用在对话中等待授权；dontAsk：自动执行全部工具；bypassPermissions：绕过所有权限。',
    'settings.permissionDefault': 'default（请求确认）',
    'settings.permissionAcceptEdits': 'acceptEdits（文件编辑免确认）',
    'settings.permissionDontAsk': 'dontAsk（自动执行）',
    'settings.permissionBypass': 'bypassPermissions（绕过全部）',
    'settings.modelName': '默认模型',
    'settings.modelOpen': '点击打开模型设置（传输 → 默认模型）',
    'settings.modelDesc': 'print 与 ACP 传输均生效（print 随每条消息传 --model；ACP 优先热切换、失败时重建并续接上下文）。「跟随 CLI 默认」则不传 --model。列表与「免费」标记优先来自 CLI 实时握手（可点右侧刷新），未获取到时回退本地缓存。',
    'settings.modelAuto': '跟随 CLI 默认',
    'settings.modelFree': '免费',
    'settings.modelRefreshBtn': '刷新模型列表',
    'settings.modelRefreshTooltip': '通过 ACP 握手拉取当前账号的实时模型目录（不消耗模型额度）',
    'settings.modelRefreshed': '已刷新模型列表（{n} 个模型）',
    'settings.modelRefreshEmpty': '未获取到模型目录，请确认 CLI 已安装并可用',
    'settings.modelRefreshFail': '刷新模型列表失败: {msg}',
    'tab.heading.injection': '上下文注入',
    'settings.noteLinkName': '注入当前笔记链接',
    'settings.noteLinkDesc': '发送消息时自动在消息前附加 {marker}，让 AI 知道你在看哪个笔记（默认开启）',
    'settings.vaultName': '注入 Vault 上下文',
    'settings.vaultDesc': '额外附加 {marker}，帮助 AI 理解笔记所在的仓库（默认关闭）',
    'settings.pathExample': '路径',
    'tab.heading.appearance': '外观',
    'settings.colorName': '主色调',
    'settings.colorDesc': '聊天面板的主题色。留空使用 Obsidian 默认强调色。',
    'settings.fontName': '字体大小',
    'settings.fontDesc': '聊天面板（消息气泡、Markdown 内容与输入框）的文字大小',
    'tab.heading.usage': '上下文用量',
    'settings.windowName': '上下文窗口大小',
    'settings.windowDesc': '用量显示的分母（token）。当对话消耗接近该值时会给出预警。默认 {default}',
    'tab.heading.manage': '管理',
    'settings.maxConvName': '最大对话数',
    'settings.maxConvDesc': '最多保留多少个对话（超出部分自动删除）',
    'settings.exportName': '导出设置（含聊天记录）',
    'settings.exportDesc': '将全部设置与聊天记录导出为带版本号的 JSON 文件，用于备份或迁移',
    'settings.exportBtn': '导出',
    'settings.importName': '导入设置（含聊天记录）',
    'settings.importDesc': '从 JSON 文件恢复设置与聊天记录（会覆盖当前数据，需二次确认）',
    'settings.importBtn': '导入',
    'settings.resetName': '重置为默认',
    'settings.resetDesc': '将所有设置恢复为默认值（不会删除聊天记录，需二次确认）',
    'settings.resetBtn': '重置',
    'settings.resetConfirm': '确认将所有设置恢复为默认值？聊天记录将保留。',
    'settings.resetDone': '设置已重置为默认'
};

const EN: Record<string, string> = {
    'view.title': 'BuddyBridge Chat',

    'cmd.init': 'Initialize CodeBuddy repo',
    'cmd.summarize': 'Summarize and compact conversation context',
    'cmd.rules': 'Generate coding rules',
    'cmd.explain': 'Explain how the code works',
    'cmd.fix': 'Auto-fix code issues',
    'cmd.tests': 'Generate unit tests',
    'cmd.cr': 'Review code quality',
    'cmd.wikiInit': 'Initialize the LLM Wiki knowledge base',
    'cmd.wikiIngest': 'Ingest material into the LLM Wiki',
    'cmd.wikiQuery': 'Query the LLM Wiki knowledge base',
    'cmd.wikiLint': 'Health-check the LLM Wiki',
    'cmd.attachCurrentNote': 'Attach current note to conversation',

    // P2.4 Attached files
    'attach.title': 'Attached files',
    'attach.remove': 'Remove',
    'attach.empty': 'No attached files',
    'attach.menu': 'Attach to BuddyBridge conversation',
    'attach.notice': 'Attached {n} file(s) to the current conversation',
    'attach.invalid': 'Cannot attach: {path}',
    'attach.noActiveNote': 'No note is open — open a file in the editor first',
    'attach.dropHint': 'Drop files here to attach to the current conversation',
    'attach.truncated': '\n…[content truncated, ask AI to read the original file]',
    'attach.truncatedNotice': 'Some attached file contents were truncated (command-line length limit); ask AI to read the original file for full text',

    // P2.8 Skills
    'tab.heading.skills': 'Skills (official)',
    'settings.skillsIntro': 'Use CodeBuddy official skills',
    'settings.skillsIntroDesc': 'Skill invocation is native to the CLI: install a skill from the official marketplace, then just say "use the X skill to..." in chat — no bridging needed.',
    'settings.installedTitle': 'Installed skills',
    'settings.installedDesc': 'Refresh, then enable the skills you want. Enabled skills are hinted on every message so the model prefers them.',
    'settings.refreshBtn': 'Refresh',
    'settings.installedEmpty': 'No installed skills detected. Copy an install command from the official marketplace below; fully restart CodeBuddy/WorkBuddy after installing.',
    'settings.installedScanFail': 'Skill scan failed: {msg}',
    'settings.installedEnable': 'Enable',
    'settings.marketTitle': 'Official skill marketplace ({n})',
    'settings.marketSearch': 'Search skill names...',
    'settings.copyInstall': 'Copy install command',
    'settings.copyInstallDone': 'Copied: {cmd} (paste in terminal, restart to apply)',
    'settings.copyInstallFail': 'Copy failed, run manually: {cmd}',
    'settings.restartHint': '💡 After installing, fully quit and reopen CodeBuddy/WorkBuddy (or restart Obsidian) for the skill to appear in available_skills.',
    'marker.skill': '[System injection·Skill: {name}]',

    // P3 LLM Wiki
    'marker.llmWiki': '[System injection·LLM Wiki]',
    'settings.llmWikiName': 'LLM Wiki knowledge base (built-in skill)',
    'settings.llmWikiDesc': 'Enable to inject the LLM Wiki rules into every message: send /wiki-init to initialize, /wiki-ingest to ingest raw material, /wiki-query to ask, /wiki-lint to health-check (the model reads/writes the raw/ and wiki/ folders in your vault).',
    'settings.llmWikiAuthName': 'File access authorization',
    'settings.llmWikiAuthDesc': 'Writes the vault path into ~/.codebuddy/settings.json (trustedDirectories + permissions.allow) so the model can read/write the vault. Only adds missing entries — never overwrites existing config.',
    'settings.llmWikiAuthBtn': 'Authorize',
    'settings.llmWikiAuthConfirm': 'This writes the vault path ({path}) into the CodeBuddy global config ~/.codebuddy/settings.json, authorizing the model to read/write the raw/ and wiki/ folders. Continue?',
    'settings.llmWikiAuthDone': 'Authorized: {path} (restart CodeBuddy to apply)',
    'settings.llmWikiAuthAlready': 'Already authorized, no change needed',
    'settings.llmWikiAuthFail': 'Authorization failed: {msg}',

    'tab.close': 'Close conversation',
    'tab.branch': 'Continue as new conversation from here',
    'conv.new': 'New conversation',
    'conv.branchSuffix': ' (branch)',

    'input.placeholder': 'Type a message... (Shift+Enter for newline, Enter to send)',
    'input.send': 'Send',
    'input.stop': 'Stop',

    'empty.title': 'Start a new conversation',
    'empty.subtitle': 'Type a message to chat, or click + to start a new conversation',
    'empty.tips': '💡 Tips',
    'tip.enter': 'Shift+Enter for newline, Enter to send',
    'tip.commands': 'Type / to see available commands',
    'tip.context': 'Context is kept automatically across turns',

    'thinking.label': 'Thinking',
    'thinking.done': 'Thought',
    'thinking.inline': 'Thinking...',
    'tool.title': 'Tool calls',
    'error.title': 'Request failed',
    'error.retry': 'Retry',
    'error.retryAria': 'Retry last send',
    'error.hintPath': 'In Settings → BuddyBridge → Connection, click “Auto-detect” to clear the path; if it still fails, run where codebuddy (Windows) or which codebuddy (macOS) in a terminal and paste the full executable path.',
    'error.hintNode': 'Confirm Node.js is installed correctly, or run the environment setup prompt.',
    'error.hintTimeout': 'Request timed out, please retry. If you just switched vaults or have not used CodeBuddy for a long time, the old session may be stale — retry or start a new conversation; if it keeps failing, check the login.',
    'error.hintRelogin': 'The CodeBuddy CLI login has expired (it expires after long periods of disuse). Open the “Login guide” at the top of the chat panel and follow the 3 steps (about 1 minute).',
    'error.hintSubscription': 'This is a model-service subscription issue (e.g. Volcengine CodingPlan expired/invalid), not a CodeBuddy CLI login issue. Click “Open subscription page” to renew; if you do not want to renew, go to Settings → BuddyBridge → Default model → Refresh models and pick an available official model (with the “Free” tag) or “Follow CLI default”.',
    'error.openSubscription': 'Open subscription page',
    'error.openModelSettings': 'Model settings',
    'error.openPathSettings': 'Path settings',
    'error.openSettingsFail': 'Could not open plugin settings automatically. Go to Settings → BuddyBridge → Transport → Default model (click “Refresh models”, then pick an available model).',
    'error.hintModelSwitch': 'This account cannot use the selected model (unavailable / no permission / insufficient credits). Click “Model settings” → Settings → BuddyBridge → Transport → Default model → Refresh models, then pick an available model with the “Free” tag, or “Follow CLI default”.',
    'error.hintThirdPartyModel': 'This is a third-party model configuration issue: complete url / apiKey in the CLI’s models.json, or let WorkBuddy configure it; you can also click “Model settings” to switch back to an official model.',
    'error.hintModelBusy': 'The model service is busy (rate limited / overloaded). Click “Retry” first; if it keeps failing, click “Model settings” to switch models.',
    'error.hintBundledCli': 'You are using the CLI bundled inside WorkBuddy, which usually cannot run or sign in on its own. Install the official standalone CLI: npm install -g @tencent-ai/codebuddy-code, open it in a standalone terminal, type /login, then set its full path in settings.',
    'error.hintEnvPolluted': 'This process inherited WorkBuddy’s config-directory environment variable ({dir}), so the CLI reads the wrong login state — the “not signed in” error is probably a false alarm. Start Obsidian directly from the system (or remove that variable) and retry; if the login really expired, sign in again.',
    'error.hintNoOutput': 'The CLI returned nothing. The login may have expired, the process may have been interrupted, or the network failed: retry once; if it still returns nothing, open the “Login guide” at the top of the chat panel.',
    'error.hintInit': 'BuddyBridge needs a usable CodeBuddy CLI configured (paste the setup prompt into WorkBuddy; it installs and signs in for you).',

    // 2.9.3 end of maintenance (in-plugin one-time notice)
    'deprecation.bannerTitle': 'BuddyBridge is no longer maintained',
    'deprecation.bannerBody': 'Official support confirmed that calling the CodeBuddy CLI through third-party tools is unofficial access and may affect your account. This version disconnects the transport and will not start the CLI or send requests. Please disable and uninstall it and use the official clients.',
    'deprecation.dismiss': 'Got it',
    'deprecation.blocked': 'BuddyBridge is no longer maintained and will not connect to CodeBuddy / WorkBuddy. Please uninstall this plugin and use the official clients.',
    'deprecation.inputDisabled': 'Discontinued — will not connect to CodeBuddy / WorkBuddy; please uninstall this plugin.',

    // 档 1 无感初始化 · 引导条 (v1 init banner, standalone-CLI primary)
    'init.bannerTitle': 'BuddyBridge needs a usable CodeBuddy CLI configured',
    'init.bannerDesc': 'This plugin uses the official CodeBuddy CLI for AI. Complete one setup (WorkBuddy will install and sign in for you), then you can chat. Note: the lite CLI bundled inside WorkBuddy usually cannot run or sign in on its own — use the official standalone CLI.',
    'init.copyBtn': 'Copy setup prompt',
    'init.copied': 'Copied. Paste it into the WorkBuddy dialog and send; follow its steps to install CodeBuddy CLI and sign in, then fully restart Obsidian.',
    'init.copyFail': 'Copy failed. Find the setup prompt in the plugin folder or repository.',
    'init.openWorkbuddy': 'Open WorkBuddy',
    'init.retestBtn': 'Re-check after setup',
    'init.retestOk': 'Check passed: CodeBuddy CLI is signed in and the Vault is authorized, banner hidden.',
    'init.autoReady': 'Environment is ready; the banner was hidden automatically.',
    'init.retestFail': 'No CodeBuddy CLI login traces found yet. First copy the setup prompt to WorkBuddy to initialize and sign in.',
    'init.retestAuthMissing': 'Signed in, but the Vault is not authorized yet (the model can’t read/write your notes). Click “Authorize Vault”, or go to Settings → File-Access Authorization → One-click authorize.',
    'init.authBtn': 'Authorize Vault',
    'init.authVaultMissing': 'Could not resolve the Vault path. Open a vault in Obsidian and retry.',
    'init.authAlready': 'Already authorized, no change needed.',
    'init.authDone': 'Authorized: Vault written to {path} (recommend restarting CodeBuddy to take effect).',
    'init.authFail': 'Authorization failed: {msg}',

    // Expired login (relogin mode)
    'init.reloginTitle': 'The CodeBuddy CLI login has expired',
    'init.reloginDesc': 'The login has expired. Click “Open login guide” and follow the 3 steps (about 1 minute): open the login window → paste /login and press Enter → sign in via the browser and the plugin detects it automatically. You can also copy the launch command and type /login yourself in a standalone terminal.',
    'init.reloginGuideBtn': 'Open login guide',
    'loginGuide.title': 'Sign in to CodeBuddy CLI again',
    'loginGuide.intro': 'Your CodeBuddy login has expired. Follow the 3 steps below; it takes about a minute.',
    'loginGuide.envWarn': 'Detected {keys}: they override interactive login, so signing in may appear to work but not take effect. Remove them from the terminal environment or the CLI config, then sign in again.',
    'loginGuide.step1Title': '① Open the login window',
    'loginGuide.openBtn': 'Open login window',
    'loginGuide.openOk': 'The login window is open; after a few seconds it confirms any trust prompt and types /login automatically. If it does not appear, paste /login in the window and press Enter.',
    'loginGuide.openOkCopyFail': 'The login window is open, but copying /login failed. If /login does not appear after a few seconds, type /login and press Enter.',
    'loginGuide.openFail': 'Could not open a window automatically: {msg}. Copy the launch command below and run it in a command-line window yourself.',
    'loginGuide.noLaunch': 'No complete launch command could be built (the full CLI or Node path was not resolved). Check the CodeBuddy path / Node path in settings.',
    'loginGuide.commandLabel': 'Launch command (fallback, copyable)',
    'loginGuide.copyCommandBtn': 'Copy launch command',
    'loginGuide.commandCopied': 'Launch command copied.',
    'loginGuide.step2Title': '② Type /login in the window',
    'loginGuide.step2Detail': 'The window confirms any trust prompt and tries to type /login automatically; if it does not appear, paste /login and press Enter. If the CLI asks “Do you trust the files in this folder?”, just press Enter (trust the current folder). A browser page opens for authorization — finish it within 5 minutes and keep the window open.',
    'loginGuide.copyLoginBtn': 'Copy /login',
    'loginGuide.loginCopied': '/login copied. Paste it into the CLI window and press Enter.',
    'loginGuide.step3Title': '③ After finishing browser authorization, click here',
    'loginGuide.detectBtn': 'Check login',
    'loginGuide.detected': 'Login detected — CodeBuddy CLI is ready again.',
    'loginGuide.notDetected': 'No successful login detected yet. Check that you pasted /login and pressed Enter, finished the browser authorization, and kept the window open.',
    'loginGuide.probeAuthFail': 'Still not signed in: the CLI returned 401. Complete /login and the browser authorization in the terminal (within 5 minutes), then re-check.',
    'loginGuide.probeUnknown': 'Could not verify the login automatically (no free model available or the CLI did not respond). After signing in in the terminal, send a message to test.',
    'loginGuide.waiting': 'Waiting for browser authorization… (keep the window open)',
    'loginGuide.openFailWin': 'Could not start cmd/wt.exe. Use the copy command below instead.',
    'loginGuide.openFailMac': 'Could not start Terminal (both open and AppleScript failed). Use the copy command below instead.',
    'loginGuide.openFailLinux': 'No usable terminal found. Use the copy command below instead.',
    'init.reloginCopyBtn': 'Copy login launch command',
    'init.reloginCopied': 'Copied: {cmd} — run it to open the CLI, type /login, finish the browser sign-in, then click “Re-check”.',
    'init.reloginRetestBtn': 'Re-check login',
    'init.reloginDetected': 'A new successful login was detected: the CodeBuddy CLI login is restored.',
    'init.reloginNotFound': 'No successful login has been detected yet. Check that: ① you ran the launch command above in a standalone terminal; ② you typed /login in the CLI and pressed Enter; ③ the browser authorization finished within 5 minutes (otherwise retry). Then click “Re-check”.',

    'msg.stopped': ' (stopped)',
    'msg.noResponse': ' (no response: the CLI returned nothing)',
    'msg.errorPrefix': 'Error: ',
    'role.user': 'User',
    'role.assistant': 'Assistant',

    'notice.convFull': 'Conversation limit reached (max {max}), delete an old conversation first',
    'notice.requestFail': 'Request failed: {msg}',
    'notice.sessionResetTimeout': 'This conversation timed out with no output (often an old session from another vault or an expired session). The session was reset and recent context kept — please retry.',
    'notice.gatewayEmpty': 'Gateway returned empty stream, session has been reset, please retry',
    'notice.permissionDenied': 'Tool “{name}” needs approval. Interactive approval is not available yet, so it was auto-rejected. Change the permission mode in settings (acceptEdits / bypassPermissions) if needed.',

    'queue.delete': 'Remove this item',

    'usage.label': 'Context {tokens} / {window} ({pct}%)',

    'marker.currentNote': '[System injection·Current note: {path}]',
    'marker.noNote': '[System injection·Current note: none]',
    'marker.vault': '[System injection·Vault: {path}]',
    'marker.attachedFile': '[System injection·Attached file: {path}]',
    'marker.attachedCount': '[System injection·{n} files attached, read each one and consider all of them]',
    'marker.forkTranscript': '[System injection·Fork context] This is your earlier conversation with this user (up to the fork point), provided as background reference only:',
    'marker.sessionReset': '[System injection·Session reset] This is your earlier conversation with this user (the session was reset due to a gateway failure), provided as background reference only:',

    'tab.heading.connection': 'Connection',
    'settings.pathName': 'CodeBuddy path',
    'settings.pathDesc': 'Leave empty to auto-detect (recommended). Auto-detection prefers the official standalone CLI (npm global install, ~/.codebuddy-cli, etc.); fill the full path of the codebuddy executable only if detection fails. ⚠️ Do not use WorkBuddy’s bundled resources\\app.asar.unpacked\\cli\\bin path — that lite build usually cannot run or sign in on its own.',
    'settings.pathPlaceholder': 'Leave empty to auto-detect (recommended)',
    'settings.pathClearTooltip': 'Clear the path and switch back to auto-detection',
    'settings.pathCleared': 'Path cleared; auto-detection will be used for the next message.',
    'settings.pathResolved': 'Resolved: {path}',
    'settings.pathUnresolved': 'Auto-detection failed: codebuddy not found. Click “Auto-detect” to retry, or enter the full path (run where codebuddy / which codebuddy in a terminal to find it).',
    'settings.nodeName': 'Node path (optional)',
    'settings.nodeDesc': 'Leave empty for auto-detection. Only used when codebuddy is launched as a bare script (not .exe/.cmd).',
    'settings.autoDetect': 'Auto-detect',
    'settings.timeoutName': 'CLI idle timeout (seconds)',
    'settings.timeoutDesc': 'Abort a request that produces no output for this long (default 60s)',
    'tab.heading.transport': 'Transport',
    'settings.transportName': 'Transport mode',
    'settings.transportDesc': 'ACP persistent process enables session continuity, in-process multi-turn context and tool approval UX; print keeps the legacy path (new process per message). Takes effect on the next turn.',
    'settings.transportPrint': 'print (new process per message)',
    'settings.transportAcp': 'ACP persistent process (persistent sessions)',
    'settings.permissionName': 'ACP permission mode',
    'settings.permissionDesc': 'acceptEdits: file edits auto-approved, authorized tool calls await in-chat approval; dontAsk: auto-run all tools; bypassPermissions: bypass all permissions.',
    'settings.permissionDefault': 'default (ask for confirmation)',
    'settings.permissionAcceptEdits': 'acceptEdits (file edits auto-approved)',
    'settings.permissionDontAsk': 'dontAsk (auto-run all)',
    'settings.permissionBypass': 'bypassPermissions (bypass all)',
    'settings.modelName': 'Default model',
    'settings.modelOpen': 'Click to open model settings (Transport → Default model)',
    'settings.modelDesc': 'Applies to both print and ACP (print passes --model per message; ACP prefers a hot switch and only restarts when unsupported). "Follow CLI default" passes no --model. The list and free tags come from the live CLI handshake when available (use the refresh button); otherwise the local cache is used.',
    'settings.modelAuto': 'Follow CLI default',
    'settings.modelFree': 'Free',
    'settings.modelRefreshBtn': 'Refresh models',
    'settings.modelRefreshTooltip': 'Fetch the live model catalog for this account via an ACP handshake (no model credits used)',
    'settings.modelRefreshed': 'Model list refreshed ({n} models)',
    'settings.modelRefreshEmpty': 'No model catalog received; check that the CLI is installed and usable',
    'settings.modelRefreshFail': 'Failed to refresh models: {msg}',
    'tab.heading.injection': 'Context injection',
    'settings.noteLinkName': 'Inject current note link',
    'settings.noteLinkDesc': 'Prepend {marker} to messages so the AI knows which note you are viewing (default on)',
    'settings.vaultName': 'Inject Vault context',
    'settings.vaultDesc': 'Additionally append {marker} to help the AI understand the vault root (default off)',
    'settings.pathExample': 'path',
    'tab.heading.appearance': 'Appearance',
    'settings.colorName': 'Accent color',
    'settings.colorDesc': 'Theme color of the chat panel. Leave empty to use the Obsidian default accent.',
    'settings.fontName': 'Font size',
    'settings.fontDesc': 'Text size in the chat panel (message bubbles, markdown content and the input box)',
    'tab.heading.usage': 'Context usage',
    'settings.windowName': 'Context window size',
    'settings.windowDesc': 'Denominator (tokens) for the usage display. A warning appears when conversation usage approaches this value. Default {default}',
    'tab.heading.manage': 'Manage',
    'settings.maxConvName': 'Max conversations',
    'settings.maxConvDesc': 'Maximum number of conversations to keep (older ones are deleted automatically)',
    'settings.exportName': 'Export settings (incl. chats)',
    'settings.exportDesc': 'Export all settings and chat history as a versioned JSON file for backup or migration',
    'settings.exportBtn': 'Export',
    'settings.importName': 'Import settings (incl. chats)',
    'settings.importDesc': 'Restore settings and chat history from a JSON file (overwrites current data, requires confirmation)',
    'settings.importBtn': 'Import',
    'settings.resetName': 'Reset to defaults',
    'settings.resetDesc': 'Reset all settings to defaults (chat history is kept, requires confirmation)',
    'settings.resetBtn': 'Reset',
    'settings.resetConfirm': 'Reset all settings to defaults? Chat history will be kept.',
    'settings.resetDone': 'Settings reset to defaults'
};

/** 按指定语言取词（纯函数，供单测与 t() 复用）；缺词回退 key 本身。 */
export function translate(lang: Lang, key: string): string {
    const dict = lang === 'zh' ? ZH : EN;
    return dict[key] ?? key;
}

/** 当前界面语言取词。 */
export function t(key: string): string {
    return translate(detectLanguage(), key);
}

/** 取词 + {param} 插值（多次出现全部替换）。 */
export function tf(lang: Lang, key: string, params?: Record<string, string | number>): string {
    let s = translate(lang, key);
    if (params) {
        for (const [k, v] of Object.entries(params)) {
            s = s.split(`{${k}}`).join(String(v));
        }
    }
    return s;
}

/** 当前界面语言取词 + 插值。 */
export function tF(key: string, params?: Record<string, string | number>): string {
    return tf(detectLanguage(), key, params);
}
