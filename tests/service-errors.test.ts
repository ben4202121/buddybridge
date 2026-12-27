import {
    DEFAULT_CODING_PLAN_URL,
    extractFirstUrl,
    isSubscriptionFailureMessage,
    safeSubscriptionUrl,
} from '../src/chat/service-errors';

// 实测报错（2026-12-27）：模型服务订阅过期，不是 CLI 登录问题。
const REAL_ERROR =
    'Internal error: turn failed: Your account (2104184190) does not have a valid CodingPlan subscription, '
    + 'or your subscription has expired. Please visit '
    + 'https://console.volcengine.com/ark/region:ark+cn-beijing/openManagement?OpenModelVisible=false&tab=CodingPlan '
    + 'to review your subscription status or complete the subscription or renewal process. Request id: 02179834';

describe('isSubscriptionFailureMessage', () => {
    it('识别实测的 CodingPlan 订阅失效错误', () => {
        expect(isSubscriptionFailureMessage(REAL_ERROR)).toBe(true);
    });

    it.each([
        ['CodingPlan keyword', 'This model requires CodingPlan'],
        ['no valid subscription', 'Your account does not have a valid subscription'],
        ['subscription expired', 'Your subscription has expired'],
        ['renewal process', 'complete the subscription or renewal process'],
        ['volcengine console', 'see https://console.volcengine.com/ark/x'],
    ])('识别 %s', (_label, text) => {
        expect(isSubscriptionFailureMessage(text)).toBe(true);
    });

    it.each([
        ['登录失效', 'Authentication required. Please use /login'],
        ['普通错误', 'command not found'],
        ['模型不可用', 'model xyz is not available'],
        ['空', ''],
        ['null', null],
    ])('不误判：%s', (_label, text) => {
        expect(isSubscriptionFailureMessage(text)).toBe(false);
    });
});

describe('extractFirstUrl', () => {
    it('从报错中提取续订控制台 URL', () => {
        expect(extractFirstUrl(REAL_ERROR)).toBe(
            'https://console.volcengine.com/ark/region:ark+cn-beijing/openManagement?OpenModelVisible=false&tab=CodingPlan',
        );
    });

    it('无 URL → null；兜底 URL 存在', () => {
        expect(extractFirstUrl('no url here')).toBeNull();
        expect(DEFAULT_CODING_PLAN_URL).toContain('console.volcengine.com/ark');
    });
});
describe('safeSubscriptionUrl（只允许 volcengine.com，防钓鱼）', () => {
    it('volcengine 域名（含子域）允许', () => {
        expect(safeSubscriptionUrl(REAL_ERROR)).toContain('console.volcengine.com/ark');
        expect(safeSubscriptionUrl('see https://volcengine.com/x')).toContain('https://volcengine.com/x');
    });

    it('其他域名 / http / 非法 URL → 回退固定入口', () => {
        expect(safeSubscriptionUrl('see https://evil.example.com/login')).toBe(DEFAULT_CODING_PLAN_URL);
        expect(safeSubscriptionUrl('see https://volcengine.com.evil.example/x')).toBe(DEFAULT_CODING_PLAN_URL);
        expect(safeSubscriptionUrl('see http://console.volcengine.com/x')).toBe(DEFAULT_CODING_PLAN_URL);
        expect(safeSubscriptionUrl('no url')).toBe(DEFAULT_CODING_PLAN_URL);
    });
});
