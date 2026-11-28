import { isAuthFailureMessage, isAuthFailureText } from '../src/chat/auth';

// 登录态失效识别（2026-11）：CLI 长时间未使用后 token 过期，报错文本可能是英文或中文；
// 该纯函数同时被 api 传输层（决定是否产出 error chunk）与 chat 视图（决定给哪条引导）使用。

describe('isAuthFailureMessage', () => {
    it.each([
        ['English CLI, authentication required', 'Authentication required. Please use /login.'],
        ['no space variant', 'AuthenticationRequired'],
        ['please use /login only', 'Please use /login to continue'],
        ['not logged in', 'Error: not logged in'],
        ['login expired', 'login has expired'],
        ['unauthorized', 'Unauthorized'],
        ['authentication failed', 'Authentication failed. Please use /login command to sign in'],
        ['token expired class', 'TokenExpiredError'],
        ['jwt expired', 'jwt expired'],
        ['auth_expired code', 'auth_expired'],
        ['http 401', 'HTTP 401 Unauthorized'],
        ['status code 401', 'request failed with status code 401'],
        ['access token expired', 'The access token has expired'],
        ['refresh token invalid', 'refresh token is invalid'],
        ['invalid api key', 'invalid API key'],
        ['中文：登录已失效', '登录已失效，请重新登录'],
        ['中文：登录状态已过期', '登录状态已过期'],
        ['中文：请重新登录', '请重新登录'],
        ['中文：认证失败', '认证失败'],
        ['中文：凭证已过期', '凭证已过期'],
    ])('detects %s', (_label, text) => {
        expect(isAuthFailureMessage(text)).toBe(true);
    });

    it.each([
        ['empty string', ''],
        ['null', null],
        ['undefined', undefined],
        ['ordinary startup banner', 'Working directory: /vault'],
        ['ordinary tool output', 'tool_call Read sample.txt'],
        ['model/credit error (not auth)', 'model kimi-k3 is not available for your account'],
        ['plain server error', 'request failed: 500'],
        ['line number containing 401', '第401行解析失败'],
        ['ordinary chat text', 'please retry later'],
    ])('ignores %s', (_label, text) => {
        expect(isAuthFailureMessage(text)).toBe(false);
    });
});

describe('isAuthFailureText（整条回复就是登录失败的兜底）', () => {
    it('matches the CLI 2.172 plain-text reply', () => {
        expect(isAuthFailureText('401 Unauthorized')).toBe(true);
        expect(isAuthFailureText('  401 Unauthorized.  ')).toBe(true);
    });

    it('does not match normal answers that merely mention 401', () => {
        expect(isAuthFailureText('401 Unauthorized means your token expired; here is how to fix it')).toBe(false);
        expect(isAuthFailureText('')).toBe(false);
        expect(isAuthFailureText(null)).toBe(false);
    });
});