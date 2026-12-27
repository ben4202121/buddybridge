import { isGatewayEmptyStream, isTimeoutFailureMessage } from '../src/chat/failure';

describe('isGatewayEmptyStream', () => {
    it('detects the actual Empty stream gateway failure text', () => {
        const msg = 'Empty stream: upstream gateway sent only placeholder chunks without any model output (chunks=1, bytes=734)';
        expect(isGatewayEmptyStream(msg)).toBe(true);
    });

    it('detects with leading whitespace and linebreak variants', () => {
        expect(isGatewayEmptyStream('  Empty stream\nupstream gateway sent only placeholder chunks')).toBe(true);
    });

    it('detects alternative placeholder phrasing', () => {
        expect(isGatewayEmptyStream('placeholder chunks received from gateway')).toBe(true);
        expect(isGatewayEmptyStream('upstream gateway sent only placeholder chunks')).toBe(true);
    });

    it('rejects when thinking or tool parts exist (real model output)', () => {
        expect(isGatewayEmptyStream('Empty stream: upstream gateway...', 5, 0)).toBe(false);
        expect(isGatewayEmptyStream('Empty stream: upstream gateway...', 0, 1)).toBe(false);
    });

    it('rejects empty / whitespace-only replies', () => {
        expect(isGatewayEmptyStream('')).toBe(false);
        expect(isGatewayEmptyStream('   ')).toBe(false);
    });

    it('rejects a normal reply that merely mentions the phrase mid-sentence', () => {
        expect(isGatewayEmptyStream('I fixed the empty stream issue in your code.')).toBe(false);
        expect(isGatewayEmptyStream('说明：upstream gateway 只在超时时回占位 chunk，请稍后重试。')).toBe(false);
    });
});

describe('isTimeoutFailureMessage（整轮零输出 + 超时 → 旧会话可能失效）', () => {
    it.each([
        ['print/ACP 中文', '请求超时（连续 60 秒无响应），请检查 CodeBuddy CLI 是否正常运行或尝试重试'],
        ['英文', 'request timed out'],
        ['英文 2', 'timed out after 60s'],
    ])('识别 %s', (_label, text) => {
        expect(isTimeoutFailureMessage(text)).toBe(true);
    });

    it('无关错误 → false', () => {
        expect(isTimeoutFailureMessage('command not found')).toBe(false);
        expect(isTimeoutFailureMessage('')).toBe(false);
        expect(isTimeoutFailureMessage(null)).toBe(false);
    });
});
