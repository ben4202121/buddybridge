import { spawn } from 'child_process';
import { BuddyBridgeAPI, type StreamChunk } from '../src/api';
import {
    isDiscontinuedTransport,
    setDiscontinuedTransportForTests,
    DISCONTINUED_MESSAGE,
} from '../src/lifecycle';

jest.mock('child_process');
const mockedSpawn = spawn as jest.MockedFunction<typeof spawn>;

describe('2.9.3 终止维护硬开关', () => {
    afterEach(() => {
        setDiscontinuedTransportForTests(true);
        mockedSpawn.mockClear();
    });

    it('默认停止连接', () => {
        expect(isDiscontinuedTransport()).toBe(true);
    });

    it('sendMessage 直接返回错误，不 spawn CLI', async () => {
        setDiscontinuedTransportForTests(true);
        const api = new BuddyBridgeAPI();
        const chunks: StreamChunk[] = [];
        for await (const chunk of api.sendMessage('session', 'hi')) {
            chunks.push(chunk);
        }
        expect(chunks).toEqual([{ type: 'error', content: DISCONTINUED_MESSAGE }]);
        expect(mockedSpawn).not.toHaveBeenCalled();
    });

    it('refreshModelCatalog / probeLogin 不 spawn CLI', async () => {
        setDiscontinuedTransportForTests(true);
        const api = new BuddyBridgeAPI();
        await expect(api.refreshModelCatalog()).resolves.toBeNull();
        await expect(api.probeLogin()).resolves.toBe('unknown');
        expect(mockedSpawn).not.toHaveBeenCalled();
    });
});