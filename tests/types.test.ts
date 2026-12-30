import { DEFAULT_SETTINGS, migrateSettings, isObject, getString, getNumber, getErrorMessage, normalizePersistedData, normalizeConversation, DATA_VERSION, type Conversation } from '../src/types';

describe('DEFAULT_SETTINGS', () => {
    it('should accept empty codebuddyPath', () => {
        expect(DEFAULT_SETTINGS.codebuddyPath).toBe('');
    });
    it('should have sensible maxConversations', () => {
        expect(DEFAULT_SETTINGS.maxConversations).toBeGreaterThan(0);
    });
    it('should default timeoutSeconds to 60', () => {
        expect(DEFAULT_SETTINGS.timeoutSeconds).toBe(60);
    });
    it('should default fontSize to 14', () => {
        expect(DEFAULT_SETTINGS.fontSize).toBe(14);
    });
    it('should default contextWindowSize to 200000 (P2.5)', () => {
        expect(DEFAULT_SETTINGS.contextWindowSize).toBe(200000);
    });
});

describe('migrateSettings', () => {
    it('should return defaults for null', () => {
        const r = migrateSettings(null);
        expect(r.codebuddyPath).toBe('');
        expect(r.maxConversations).toBe(DEFAULT_SETTINGS.maxConversations);
        expect(r.version).toBe(DEFAULT_SETTINGS.version);
    });

    it('should return defaults for non-object values', () => {
        expect(migrateSettings('string')).toEqual(DEFAULT_SETTINGS);
        expect(migrateSettings(123)).toEqual(DEFAULT_SETTINGS);
    });

    it('should merge stored values', () => {
        const r = migrateSettings({ codebuddyPath: '/custom/codebuddy', maxConversations: 10 });
        expect(r.codebuddyPath).toBe('/custom/codebuddy');
        expect(r.maxConversations).toBe(10);
    });

    it('should ignore invalid maxConversations', () => {
        expect(migrateSettings({ maxConversations: 0 }).maxConversations).toBe(DEFAULT_SETTINGS.maxConversations);
        expect(migrateSettings({ maxConversations: -5 }).maxConversations).toBe(DEFAULT_SETTINGS.maxConversations);
        expect(migrateSettings({ maxConversations: '20' }).maxConversations).toBe(DEFAULT_SETTINGS.maxConversations);
    });

    it('should reset version to current', () => {
        const r = migrateSettings({ version: 1 });
        expect(r.version).toBe(DEFAULT_SETTINGS.version);
    });

    it('should migrate v1.0.20 shape to v2.0 with timeoutSeconds default (P0.7)', () => {
        // v1.0.20 存储结构：无 timeoutSeconds、version 为 1
        const r = migrateSettings({
            codebuddyPath: 'C:\\old\\codebuddy',
            maxConversations: 7,
            primaryColor: '#ff0000',
            version: 1
        });
        expect(r.codebuddyPath).toBe('C:\\old\\codebuddy');
        expect(r.maxConversations).toBe(7);
        expect(r.primaryColor).toBe('#ff0000');
        expect(r.timeoutSeconds).toBe(60); // 新字段回落默认
        expect(r.fontSize).toBe(14); // v8 新增字段回落默认
        expect(r.version).toBe(DEFAULT_SETTINGS.version);
    });

    it('should preserve timeoutSeconds when present and valid', () => {
        expect(migrateSettings({ timeoutSeconds: 60 }).timeoutSeconds).toBe(60);
        expect(migrateSettings({ timeoutSeconds: 0 }).timeoutSeconds).toBe(60);
        expect(migrateSettings({ timeoutSeconds: -1 }).timeoutSeconds).toBe(60);
        expect(migrateSettings({ timeoutSeconds: '300' }).timeoutSeconds).toBe(60);
    });

    it('should preserve fontSize when present and within bounds', () => {
        expect(migrateSettings({ fontSize: 12 }).fontSize).toBe(12);
        expect(migrateSettings({ fontSize: 18 }).fontSize).toBe(18);
        expect(migrateSettings({ fontSize: 16 }).fontSize).toBe(16);
    });

    it('should fall back to default fontSize when missing or invalid', () => {
        expect(migrateSettings({}).fontSize).toBe(14);
        expect(migrateSettings({ fontSize: 5 }).fontSize).toBe(14);  // 低于下限
        expect(migrateSettings({ fontSize: 99 }).fontSize).toBe(14); // 高于上限
        expect(migrateSettings({ fontSize: '14' }).fontSize).toBe(14); // 非数字
    });

    it('should preserve contextWindowSize when present and within bounds (P2.5)', () => {
        expect(migrateSettings({ contextWindowSize: 1000 }).contextWindowSize).toBe(1000);
        expect(migrateSettings({ contextWindowSize: 1000000 }).contextWindowSize).toBe(1000000);
        expect(migrateSettings({ contextWindowSize: 128000 }).contextWindowSize).toBe(128000);
    });

    it('should fall back to default contextWindowSize when missing or invalid (P2.5)', () => {
        expect(migrateSettings({}).contextWindowSize).toBe(200000);
        expect(migrateSettings({ contextWindowSize: 999 }).contextWindowSize).toBe(200000);   // 低于下限
        expect(migrateSettings({ contextWindowSize: 1000001 }).contextWindowSize).toBe(200000); // 高于上限
        expect(migrateSettings({ contextWindowSize: '200000' }).contextWindowSize).toBe(200000); // 非数字
        expect(migrateSettings({ contextWindowSize: 0 }).contextWindowSize).toBe(200000);
    });

    it('should migrate nodePath from stored value', () => {
        expect(migrateSettings({ nodePath: 'C:\\node.exe' }).nodePath).toBe('C:\\node.exe');
    });

    it('should default new toggles correctly', () => {
        const r = migrateSettings({});
        expect(r.nodePath).toBe('');
        expect(r.noteLinkInjection).toBe(true);
        expect(r.vaultContextInjection).toBe(false);
    });

    it('should preserve boolean toggle values', () => {
        expect(migrateSettings({ noteLinkInjection: false }).noteLinkInjection).toBe(false);
        expect(migrateSettings({ vaultContextInjection: true }).vaultContextInjection).toBe(true);
    });

    it('should treat non-boolean toggles as defaults', () => {
        expect(migrateSettings({ noteLinkInjection: 'yes' }).noteLinkInjection).toBe(true);
        expect(migrateSettings({ vaultContextInjection: 1 }).vaultContextInjection).toBe(false);
    });

    it('should default enabledSkills to empty when missing (P2.8)', () => {
        expect(migrateSettings({}).enabledSkills).toEqual([]);
    });

    it('should preserve enabledSkills while filtering invalid entries and trimming (P2.8)', () => {
        const r = migrateSettings({ enabledSkills: ['pdf', 42, '', ' docx '] });
        expect(r.enabledSkills).toEqual(['pdf', 'docx']);
    });

    it('should fall back to empty when enabledSkills is not an array (P2.8)', () => {
        expect(migrateSettings({ enabledSkills: 'pdf' }).enabledSkills).toEqual([]);
    });

    it('should default transportMode to print and acpPermissionMode to acceptEdits when missing (P1)', () => {
        const r = migrateSettings({});
        expect(r.transportMode).toBe('print');
        expect(r.acpPermissionMode).toBe('acceptEdits');
    });

    it('should preserve transportMode when valid, fall back to print otherwise (P1)', () => {
        expect(migrateSettings({ transportMode: 'acp' }).transportMode).toBe('acp');
        expect(migrateSettings({ transportMode: 'print' }).transportMode).toBe('print');
        expect(migrateSettings({ transportMode: 'weird' }).transportMode).toBe('print');
        expect(migrateSettings({ transportMode: 1 }).transportMode).toBe('print');
    });

    it('should preserve acpPermissionMode when present (P1)', () => {
        expect(migrateSettings({ acpPermissionMode: 'dontAsk' }).acpPermissionMode).toBe('dontAsk');
        expect(migrateSettings({ acpPermissionMode: '' }).acpPermissionMode).toBe('acceptEdits');
    });

    it('should default defaultModel to auto when missing (v2.6.0)', () => {
        expect(migrateSettings({}).defaultModel).toBe('auto');
        expect(migrateSettings({ transportMode: 'acp' }).defaultModel).toBe('auto');
    });

    it('should preserve defaultModel when valid string', () => {
        expect(migrateSettings({ defaultModel: 'hy3' }).defaultModel).toBe('hy3');
        expect(migrateSettings({ defaultModel: 'deepseek-v4-flash' }).defaultModel).toBe('deepseek-v4-flash');
    });

    it('should fall back to auto when defaultModel is blank / invalid', () => {
        expect(migrateSettings({ defaultModel: '' }).defaultModel).toBe('auto');
        expect(migrateSettings({ defaultModel: '   ' }).defaultModel).toBe('auto');
        expect(migrateSettings({ defaultModel: 42 }).defaultModel).toBe('auto');
    });

    it('should default llmWikiEnabled to false when missing (P3)', () => {
        expect(migrateSettings({}).llmWikiEnabled).toBe(false);
    });

    it('should preserve llmWikiEnabled boolean (P3)', () => {
        expect(migrateSettings({ llmWikiEnabled: true }).llmWikiEnabled).toBe(true);
        expect(migrateSettings({ llmWikiEnabled: false }).llmWikiEnabled).toBe(false);
    });

    it('should treat non-boolean llmWikiEnabled as default false (P3)', () => {
        expect(migrateSettings({ llmWikiEnabled: 'yes' }).llmWikiEnabled).toBe(false);
        expect(migrateSettings({ llmWikiEnabled: 1 }).llmWikiEnabled).toBe(false);
    });
});

describe('type helpers', () => {
    describe('isObject', () => {
        it('returns true for plain objects', () => {
            expect(isObject({})).toBe(true);
            expect(isObject({ a: 1 })).toBe(true);
        });

        it('returns false for arrays, null, and primitives', () => {
            expect(isObject(null)).toBe(false);
            expect(isObject([])).toBe(false);
            expect(isObject('string')).toBe(false);
            expect(isObject(123)).toBe(false);
        });
    });

    describe('getString', () => {
        it('returns string values', () => {
            expect(getString({ key: 'value' }, 'key')).toBe('value');
        });

        it('returns undefined for non-strings', () => {
            expect(getString({ key: 123 }, 'key')).toBeUndefined();
            expect(getString({}, 'missing')).toBeUndefined();
        });
    });

    describe('getNumber', () => {
        it('returns number values', () => {
            expect(getNumber({ key: 42 }, 'key')).toBe(42);
        });

        it('returns undefined for non-numbers', () => {
            expect(getNumber({ key: '42' }, 'key')).toBeUndefined();
            expect(getNumber({}, 'missing')).toBeUndefined();
        });
    });

    describe('getErrorMessage', () => {
        it('extracts Error message', () => {
            expect(getErrorMessage(new Error('boom'))).toBe('boom');
        });

        it('returns string as-is', () => {
            expect(getErrorMessage('plain string')).toBe('plain string');
        });

        it('falls back to default for unknown values', () => {
            expect(getErrorMessage(null)).toBe('未知错误');
            expect(getErrorMessage({})).toBe('未知错误');
        });
    });

    describe('normalizePersistedData', () => {
        it('returns dataVersion for invalid input', () => {
            expect(normalizePersistedData(null)).toEqual({ dataVersion: DATA_VERSION });
            expect(normalizePersistedData('string')).toEqual({ dataVersion: DATA_VERSION });
        });

        it('preserves conversations array and stamps dataVersion', () => {
            const conversations: Conversation[] = [{ id: '1', title: 't', sessionId: '', messages: [], createdAt: 0, updatedAt: 0, attachedFiles: [] }];
            expect(normalizePersistedData({ conversations })).toEqual({ dataVersion: DATA_VERSION, conversations });
        });

        it('normalizes settings object', () => {
            const result = normalizePersistedData({ settings: { codebuddyPath: '/path' } });
            expect(result.settings?.codebuddyPath).toBe('/path');
            expect(result.settings?.version).toBe(DEFAULT_SETTINGS.version);
        });

        it('keeps existing dataVersion', () => {
            const result = normalizePersistedData({ dataVersion: 9, conversations: [] });
            expect(result.dataVersion).toBe(9);
        });

        it('filters out invalid conversation entries (P0.7)', () => {
            const result = normalizePersistedData({ conversations: [null, 'x', 42] });
            expect(result.conversations).toEqual([]);
        });
    });

    describe('normalizeConversation', () => {
        it('fills missing fields with defaults', () => {
            const conv = normalizeConversation({ id: 'abc' });
            expect(conv).not.toBeNull();
            expect(conv!.id).toBe('abc');
            expect(conv!.title).toBe('新对话');
            expect(conv!.sessionId).toBe('');
            expect(conv!.messages).toEqual([]);
            expect(typeof conv!.createdAt).toBe('number');
            expect(conv!.updatedAt).toBe(conv!.createdAt);
        });

        it('keeps provided values intact', () => {
            const conv = normalizeConversation({
                id: '1', title: 't', sessionId: 'uuid', messages: [{ id: 'm', role: 'user', content: 'hi', timestamp: 1 }], createdAt: 100, updatedAt: 200
            });
            expect(conv!.sessionId).toBe('uuid');
            expect(conv!.messages).toHaveLength(1);
            expect(conv!.updatedAt).toBe(200);
        });

        it('returns null for invalid input', () => {
            expect(normalizeConversation(null)).toBeNull();
            expect(normalizeConversation('x')).toBeNull();
            expect(normalizeConversation([])).toBeNull();
        });

        it('keeps message parts intact (thinking/tool persistence)', () => {
            const conv = normalizeConversation({
                id: '1', title: 't', sessionId: 's',
                messages: [{ id: 'm', role: 'assistant', content: '', timestamp: 1, parts: [{ kind: 'thinking', content: 'x' }] }],
                createdAt: 0, updatedAt: 0
            });
            expect(conv!.messages[0].parts).toEqual([{ kind: 'thinking', content: 'x' }]);
        });

        it('defaults attachedFiles to empty when missing (P2.4)', () => {
            const conv = normalizeConversation({ id: 'abc' });
            expect(conv!.attachedFiles).toEqual([]);
        });

        it('normalizes attachedFiles: keeps valid strings, drops invalid (P2.4)', () => {
            const conv = normalizeConversation({
                id: '1', title: 't', sessionId: 's', messages: [], createdAt: 0, updatedAt: 0,
                attachedFiles: ['a.md', 42, 'b.md', '', 'c.md'] as unknown[]
            });
            expect(conv!.attachedFiles).toEqual(['a.md', 'b.md', 'c.md']);
        });
    });
});

describe('migrateSettings v15 终止维护提示', () => {
    it('缺失/非布尔 → false', () => {
        expect(migrateSettings({ version: 14 }).deprecationNoticeDismissed).toBe(false);
        expect(migrateSettings({ deprecationNoticeDismissed: 'yes' }).deprecationNoticeDismissed).toBe(false);
    });

    it('true 保留（用户已点过「知道了」）', () => {
        expect(migrateSettings({ deprecationNoticeDismissed: true }).deprecationNoticeDismissed).toBe(true);
    });
});

describe('migrateSettings P4 实时模型目录（v14）', () => {
    it('归一化持久化的 modelCatalog，并保留 updatedAt', () => {
        const r = migrateSettings({
            modelCatalog: [
                { id: 'hy4flash-free', name: 'Hy4 flash', credits: 0, free: false, source: 'acp' },
                { id: 'hy4std', name: 'Hy4', credits: 'x0.29 credits', source: 'acp' },
                { id: 'hy4flash-free', name: 'dup' },
                null,
            ],
            modelCatalogUpdatedAt: 1764000000000,
            version: 13,
        });
        expect(r.modelCatalog).toEqual([
            { id: 'hy4flash-free', name: 'Hy4 flash', free: true, credits: 0, source: 'acp' },
            { id: 'hy4std', name: 'Hy4', free: false, credits: 0.29, source: 'acp' },
        ]);
        expect(r.modelCatalogUpdatedAt).toBe(1764000000000);
        expect(r.version).toBe(DEFAULT_SETTINGS.version);
    });

    it('缺失/非法值 → 空目录 + 0', () => {
        const r = migrateSettings({ version: 13 });
        expect(r.modelCatalog).toEqual([]);
        expect(r.modelCatalogUpdatedAt).toBe(0);
        expect(r.version).toBe(DEFAULT_SETTINGS.version);
    });

    it('modelCatalog 非数组 → 空目录', () => {
        expect(migrateSettings({ modelCatalog: 'oops' }).modelCatalog).toEqual([]);
        expect(migrateSettings({ modelCatalog: {} }).modelCatalog).toEqual([]);
    });
});
