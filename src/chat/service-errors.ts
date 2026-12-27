// ==================== 模型服务/订阅类错误识别 ====================
//
// 与「CLI 登录失效」不同：这类错误来自模型服务商（如 Volcengine Ark CodingPlan），
// 表现为 subscription expired / CodingPlan / turn failed + 续订控制台链接。
// 登录向导对它无效，必须引导用户续订或切换到别的模型。

const SUBSCRIPTION_PATTERNS: RegExp[] = [
    /CodingPlan/i,
    /does not have a valid\b[^\n]*subscription/i,
    /subscription\s+(?:has\s+)?expired/i,
    /renewal process/i,
    /console\.volcengine\.com\/ark/i,
    /openManagement\?[^\s]*CodingPlan/i,
];

const URL_PATTERN = /https?:\/\/[^\s"'<>)]+/i;

/** 是否为模型服务订阅失效类错误（不是登录问题）。 */
export function isSubscriptionFailureMessage(text: string | null | undefined): boolean {
    if (!text) return false;
    return SUBSCRIPTION_PATTERNS.some((p) => p.test(text));
}

/** 提取错误文本中的第一个 URL（续订控制台等）。 */
export function extractFirstUrl(text: string | null | undefined): string | null {
    if (!text) return null;
    const m = URL_PATTERN.exec(text);
    return m ? m[0] : null;
}

/** 兜底续订入口（错误里没有 URL 时使用）。 */
export const DEFAULT_CODING_PLAN_URL =
    'https://console.volcengine.com/ark/region:ark+cn-beijing/openManagement?OpenModelVisible=false&tab=CodingPlan';