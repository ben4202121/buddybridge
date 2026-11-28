// ==================== 登录态失效识别（2026-11） ====================
//
// 场景：CodeBuddy CLI 的登录 token 有有效期，用户长时间不用（数天/数周）后会失效。
// 此时插件看到的往往不是一条明确的错误，而是：
// - print 路径：CLI 只往 stderr 打一行 "Authentication required / Please use /login" 后**以 0 退出**，
//   或直接挂起不输出 → 插件按「正常结束」处理，聊天里只剩一句「无响应」；
// - ACP 路径：握手/首轮无事件 → 空闲超时，同样表现为「无响应」。
// 用户因此完全不知道是登录过期了，只会反复重试。
//
// 本模块只做**文本匹配**（不读 token、不探测账号内容，守既有安全边界），供两处共用：
// - api.ts 传输层：把这类文本转成 error chunk，而不是吞掉/当作正文；
// - views/chat.ts：错误卡据此给出「重新登录」引导（而不是「重新配置 CLI」）。
//
// 注意：这里不做「主动探测登录是否有效」——CLI 不落盘可读的过期时间，任何主动 spawn
// 探测都会制造幽灵进程/额外计费；失效只能在真实请求失败时识别。

/** 登录失效/未登录的文本特征（英文 CLI 输出 + 中文 Windows 下的中文提示）。 */
const AUTH_FAILURE_PATTERNS: RegExp[] = [
    // 英文 CLI（init-prompt 的已知陷阱里实测会报这句）
    /authentication\s*required/i,
    /authenticationrequired/i,
    /authentication\s+failed/i,
    /please\s+(?:use|run)\s+\/?login/i,
    /\bnot\s+(?:logged|signed)\s+in\b/i,
    /\blogin\s+(?:required|expired|has\s+expired|timed?\s*out)\b/i,
    /\bunauthori[sz]ed\b/i,
    // CLI 2.172 实测的内部错误码/类名（headless 包内字符串）
    /\btokenexpirederror\b/i,
    /\bjwt\s+expired\b/i,
    /\bauth_expired\b/i,
    // 401 只在 HTTP/状态码语境里算（避免「第 401 行报错」这类正文误判）
    /(?:http|status|code|错误|状态码)\D{0,4}401\b/i,
    /\b(?:access\s+)?token\s+(?:has\s+)?expired\b/i,
    /\brefresh\s+token\s+(?:is\s+)?(?:expired|invalid|missing|failed)\b/i,
    /\binvalid\s+(?:api[\s_-]?key|access[\s_-]?token|credentials|token)\b/i,
    // 中文 CLI / 中文 Windows 提示
    /(?:登录|登陆)(?:状态)?(?:已)?(?:失效|过期|超时)/,
    /(?:未登录|请重新登录|需要重新登录|重新登录|认证失败|鉴权失败)/,
    /(?:凭证|凭据)(?:已)?(?:过期|失效)/,
];

/**
 * 文本是否表示「CLI 登录态失效 / 未登录」。
 * 空串返回 false；大小写不敏感（英文特征全部带 i 标志）。
 */
export function isAuthFailureMessage(text: string | null | undefined): boolean {
    if (!text) return false;
    return AUTH_FAILURE_PATTERNS.some((p) => p.test(text));
}

/**
 * CLI 2.172 实测：登录过期时还会把 "401 Unauthorized" 当成**普通正文**先吐一条
 * （assistant 信封的 text block，随后 result 才带 is_error）。该轮最终会被 result 错误覆盖；
 * 本函数是兜底：整条回复恰好只有这句时，也按错误处理，避免渲染成正常回答。
 */
export function isAuthFailureText(text: string | null | undefined): boolean {
    if (!text) return false;
    return /^401\s+unauthorized\.?$/i.test(text.trim());
}