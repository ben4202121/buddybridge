# BuddyBridge is deprecated / BuddyBridge 已停止维护

## English

Per the official support response: calling the CodeBuddy CLI through third-party tools, or relaying/proxying requests, is an unauthorised access method. The platform has already applied risk control to affected accounts. To avoid putting users' accounts at further risk, BuddyBridge ends maintenance at 2.9.3 and disconnects the transport.

This final version hard-disconnects the transport: it will not start the CodeBuddy CLI or send any CodeBuddy / WorkBuddy requests. Chat history remains view-only.

- **Do not use this plugin to call CodeBuddy / WorkBuddy** (including reads, searches, or bulk edits). Use the official WorkBuddy / CodeBuddy clients instead.
- The project is **no longer maintained**: no new features, no updates, and no guarantee that an existing setup will keep working.
- If it is already installed, **disable and uninstall it** in Obsidian's plugin settings.

The code is kept for historical reference only. Never test it with a real CodeBuddy / WorkBuddy account; if you study the code, use a mock CLI only.

## 中文

经官方客服核实：通过第三方工具调用 CodeBuddy CLI、或经中转/代理转发，属于未获官方授权的接入方式；平台已对相关账号执行风控。为避免用户账号继续承担风险，BuddyBridge 在 2.9.3 停止维护，并在传输层断开连接。

本版本已在传输层**硬断开**：不会再启动 CodeBuddy CLI，也不会发起任何 CodeBuddy / WorkBuddy 请求；聊天历史只保留查看功能。

- **不要再通过本插件调用 CodeBuddy / WorkBuddy**（包括读写、搜索、批量修改等）。请改用官方 WorkBuddy / CodeBuddy 客户端。
- 本项目自本条起**不再维护**：不再增加功能，不再跟进更新，也不保证现有配置以后还能正常工作。
- 已经安装的同学，建议在 Obsidian 的第三方插件设置中**关闭并卸载**本插件。

代码仅作历史/参考保留。切勿用真实 CodeBuddy / WorkBuddy 账号测试；如需研究代码，请只使用 mock CLI。