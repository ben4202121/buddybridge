/**
 * 上游网关失败判定：CodeBuddy 网关只回占位 chunk 时（Empty stream / placeholder chunks），
 * 整条回复不是模型输出而是网关报错（如 Tencent Copilot 上下文膨胀后只回占位）。
 * 仅当没有任何思考/工具卡、且正文以该失败签名开头时命中，避免误判正常回复正文。
 */
export function isGatewayEmptyStream(text: string, thinkingLen = 0, partsLen = 0): boolean {
    if (thinkingLen > 0 || partsLen > 0) return false;
    const t = text.trim();
    if (!t) return false;
    return /^empty\s*stream\b|^placeholder\s*chunks\b|upstream\s*gateway\s*sent\s*only/i.test(t);
}

/**
 * 是否为「请求超时」类失败（含 print/ACP 的中英文文案）。
 * 与「有输出后长时间无新输出」不同：调用方应结合“整轮零输出”判断旧会话是否失效。
 */
export function isTimeoutFailureMessage(text: string | null | undefined): boolean {
    if (!text) return false;
    return /请求超时|连续\s*\d+\s*秒无响应|request timed out|timed out after/i.test(text);
}
