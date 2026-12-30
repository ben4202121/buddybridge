// ==================== 2.9.3 终止维护硬开关 ====================
//
// 官方客服确认：通过第三方工具调用 CodeBuddy CLI 属于非官方接入，可能影响账号。
// 因此最终版在传输层直接断开：不 spawn CLI、不拉模型目录、不做登录探测。
// 这不是可配置项，也不要在生产环境中重新打开。
//
// 既有的传输/解析单测需要真实调用路径，测试通过 setDiscontinuedTransportForTests(false)
// 临时关闭；插件代码本身从不调用该 setter。

let discontinuedTransport = true;

/** 是否已停止维护并硬断开 CLI 通道（生产环境恒为 true）。 */
export function isDiscontinuedTransport(): boolean {
    return discontinuedTransport;
}

/**
 * 仅供单元测试：临时恢复传输路径以验证解析/协议逻辑。
 * 插件运行时代码不得调用；生产构建中默认值为 true。
 */
export function setDiscontinuedTransportForTests(value: boolean): void {
    discontinuedTransport = value;
}

/** 硬断开时返回给聊天视图的错误文本（中英双语，避免依赖 i18n 初始化顺序）。 */
export const DISCONTINUED_MESSAGE = [
    'BuddyBridge 已停止维护，不再连接 CodeBuddy / WorkBuddy。请关闭并卸载本插件，改用官方客户端。',
    'BuddyBridge is no longer maintained and will not connect to CodeBuddy / WorkBuddy. Please disable and uninstall it and use the official clients.',
].join('\n');