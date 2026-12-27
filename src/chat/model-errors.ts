// ==================== 模型类错误识别 ====================
//
// 目标：模型不可用/无权限/积分不足/第三方模型配置缺失时，错误卡要告诉用户
// 「去哪切换模型」，而不是丢一段英文。
//
// 与订阅类（CodingPlan）和登录类错误分开：
// - subscription（service-errors.ts）→ 续订入口
// - auth（auth.ts）→ 登录向导
// - 本模块 → 打开模型设置 / 第三方模型配置提示 / 短暂繁忙重试

/** 当前账号无法使用所选模型（换模型能解决）。 */
const MODEL_SWITCH_PATTERNS: RegExp[] = [
    /model[^\n]{0,80}(?:not available|unavailable|not found|not supported|no access|not allowed|permission denied)/i,
    /(?:no|without)\s+(?:permission|access)\s+to\s+(?:the\s+)?model/i,
    /insufficient\s+(?:credits?|quota|balance)/i,
    /(?:credits?|quota|balance)[^\n]{0,40}(?:insufficient|exhausted|not enough|empty)/i,
    /(?:does not|do not|don't|doesn't)\s+have\s+(?:permission|access)\s+to\s+(?:use\s+)?(?:the\s+)?model/i,
    /模型[^\n]{0,40}(?:不可用|不存在|未开通|无权限|积分不足|余额不足)/,
    /(?:无权|未开通|不可用|积分不足|余额不足)[^\n]{0,20}模型/,
];

/** 第三方模型配置不完整（models.json / 4100 / 缺 URL 或 API Key）。 */
const THIRD_PARTY_CONFIG_PATTERNS: RegExp[] = [
    /models\.json/i,
    /前往配置/,
    /缺少\s*(?:接口地址|API\s*Key|api key|endpoint)/i,
    /missing\s+(?:url|endpoint|api[\s_-]?key)/i,
];

/** 模型/服务短暂繁忙（换模型或稍后重试）。 */
const MODEL_BUSY_PATTERNS: RegExp[] = [
    /\boverloaded\b/i,
    /\brate\s*limit(?:ed)?\b/i,
    /\btoo\s+many\s+requests\b/i,
    /\b429\b/,
    /系统繁忙|模型繁忙|请求过多|限流/,
];

function matches(patterns: RegExp[], text: string): boolean {
    return patterns.some((p) => p.test(text));
}

/** 模型不可用/无权限/积分不足 → 建议切换模型（按钮打开模型设置）。 */
export function isModelSwitchRecommendedMessage(text: string | null | undefined): boolean {
    if (!text) return false;
    return matches(MODEL_SWITCH_PATTERNS, text);
}

/** 第三方模型配置缺失（models.json / 缺 URL / 缺 API Key）→ 引导修配置或换回官方模型。 */
export function isThirdPartyModelConfigMessage(text: string | null | undefined): boolean {
    if (!text) return false;
    if (!matches(THIRD_PARTY_CONFIG_PATTERNS, text)) return false;
    // 单独的 models.json 字样也视为相关；4100 需与配置语义同时出现
    return true;
}

/** 模型/服务繁忙（429 / overloaded）→ 先重试，仍失败再换模型。 */
export function isModelBusyMessage(text: string | null | undefined): boolean {
    if (!text) return false;
    return matches(MODEL_BUSY_PATTERNS, text);
}