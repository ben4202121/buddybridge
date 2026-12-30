# Changelog

## 2.9.3 — 终止维护 / End of maintenance

经官方客服核实：通过第三方工具调用 CodeBuddy CLI、或经中转/代理转发，属于未获官方授权的接入方式；平台已对相关账号执行风控。为避免用户账号继续承担风险，BuddyBridge 在 2.9.3 停止维护，并在传输层断开连接。

Per the official support response: calling the CodeBuddy CLI through third-party tools, or relaying/proxying requests, is an unauthorised access method. The platform has already applied risk control to affected accounts. To avoid putting users' accounts at further risk, BuddyBridge ends maintenance at 2.9.3 and disconnects the transport.

- 本版本**不包含新功能**，只加入停止维护说明与插件内一次性提示；
- 本版本已在传输层**硬断开**：不再启动 CodeBuddy CLI，也不再发起任何 CodeBuddy / WorkBuddy 请求；聊天历史只保留查看功能；
- 建议在 Obsidian 的第三方插件设置中关闭并卸载本插件；
- 旧版本仅作历史参考保留；不要用真实 CodeBuddy / WorkBuddy 账号测试，研究代码只用 mock CLI。

- This release contains **no new features**; it only adds the end-of-maintenance notice and an in-plugin one-time notice.
- This final version **hard-disconnects the transport**: it will not start the CodeBuddy CLI or send any CodeBuddy / WorkBuddy requests. Chat history remains view-only.
- We suggest disabling and uninstalling the plugin in Obsidian's plugin settings.
- The old versions are kept for historical reference only. Do not test them with a real CodeBuddy / WorkBuddy account; use a mock CLI for code study.

Previous releases are available on GitHub Releases.