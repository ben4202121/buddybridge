import {
    isModelBusyMessage,
    isModelSwitchRecommendedMessage,
    isThirdPartyModelConfigMessage,
} from '../src/chat/model-errors';

describe('isModelSwitchRecommendedMessage', () => {
    it.each([
        ['unavailable', 'model kimi-k3-1 is not available for your account'],
        ['no permission', 'You do not have permission to use model glm-5.3'],
        ['no access', 'Your account does not have access to the model'],
        ['insufficient credits', 'Insufficient credits for this model'],
        ['quota exhausted', 'model quota exhausted'],
        ['中文不可用', '模型 glm-5.3 不可用'],
        ['中文无权限', '当前账号无权限使用该模型'],
        ['中文积分不足', '积分不足，无法使用模型'],
    ])('识别 %s', (_label, text) => {
        expect(isModelSwitchRecommendedMessage(text)).toBe(true);
    });

    it.each([
        ['登录失效', 'Authentication required. Please use /login'],
        ['订阅过期（由 subscription 模块处理）', 'does not have a valid CodingPlan subscription'],
        ['普通错误', 'command not found'],
        ['空', ''],
    ])('不误判：%s', (_label, text) => {
        expect(isModelSwitchRecommendedMessage(text)).toBe(false);
    });
});

describe('isThirdPartyModelConfigMessage', () => {
    it.each([
        ['models.json', '自定义模型配置错误，请检查 ~/.codebuddy/models.json'],
        ['缺少接口地址', '自定义模型缺少接口地址'],
        ['缺 API Key', 'missing api key for custom model'],
        ['前往配置', '错误码 4100：前往配置'],
    ])('识别 %s', (_label, text) => {
        expect(isThirdPartyModelConfigMessage(text)).toBe(true);
    });

    it('无关错误 → false', () => {
        expect(isThirdPartyModelConfigMessage('Authentication required')).toBe(false);
        expect(isThirdPartyModelConfigMessage('model not available')).toBe(false);
    });
});

describe('isModelBusyMessage', () => {
    it.each([
        ['429', '429 Too Many Requests'],
        ['overloaded', 'model is overloaded'],
        ['rate limit', 'rate limit exceeded'],
        ['中文', '系统繁忙，请稍后再试'],
    ])('识别 %s', (_label, text) => {
        expect(isModelBusyMessage(text)).toBe(true);
    });

    it('无关错误 → false', () => {
        expect(isModelBusyMessage('command not found')).toBe(false);
    });
});