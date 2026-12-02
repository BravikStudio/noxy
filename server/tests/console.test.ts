import { describe, expect, test } from 'bun:test';
import { createConsoleToken, normalizeStats, verifyConsoleToken } from '../lib/console-ws';

const key = 'test_only_signing_key_32_bytes_minimum';

describe('console token', () => {
  test('round-trip with matching server/user', () => {
    const token = createConsoleToken({ serverId: 'srv_1', userId: 'usr_1', exp: Date.now() + 60_000 }, key);
    const payload = verifyConsoleToken(token, key);
    expect(payload?.serverId).toBe('srv_1');
    expect(payload?.userId).toBe('usr_1');
  });

  test('rejects tampered and expired tokens', () => {
    const token = createConsoleToken({ serverId: 'srv_1', userId: 'usr_1', exp: Date.now() + 60_000 }, key);
    expect(verifyConsoleToken(`${token}x`, key)).toBeNull();
    expect(verifyConsoleToken(token, 'another_key')).toBeNull();
    const expired = createConsoleToken({ serverId: 'srv_1', userId: 'usr_1', exp: Date.now() - 1 }, key);
    expect(verifyConsoleToken(expired, key)).toBeNull();
  });
});

describe('normalizeStats', () => {
  test('maps agent payload to the shape used by the console UI', () => {
    const stats = normalizeStats(
      {
        state: 'running',
        usage: { cpuPercent: 12.5, memoryBytes: 1024, diskBytes: 2048, networkRxBytes: 10, networkTxBytes: 20 },
      },
      { memoryMb: 512, status: 'running' }
    );
    expect(stats.state).toBe('running');
    expect(stats.cpu_absolute).toBe(12.5);
    expect(stats.memory_bytes).toBe(1024);
    expect(stats.memory_limit_bytes).toBe(512 * 1024 * 1024);
    expect(stats.network).toEqual({ rx_bytes: 10, tx_bytes: 20 });
  });
});
