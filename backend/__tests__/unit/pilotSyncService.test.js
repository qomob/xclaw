import { jest, test, expect } from '@jest/globals';

const recoverStaleCalls = jest.fn(async () => ({ success: true }));
const syncFromAutoloop = jest.fn(async () => ({ synced: 0 }));
const on = jest.fn();
jest.unstable_mockModule('../../services/gatewayService.js', () => ({ recoverStaleCalls }));
jest.unstable_mockModule('../../services/pilotTicketService.js', () => ({
  syncFromAutoloop,
}));
jest.unstable_mockModule('../../services/eventBus.js', () => ({ default: { on } }));
jest.unstable_mockModule('../../services/loggerService.js', () => ({ default: { info: jest.fn(), warn: jest.fn() } }));

const { start, stop, flush } = await import('../../services/pilotSyncService.js');

test('工单试点关闭时，Gateway 仍在启动及每个扫描周期恢复中断调用', async () => {
  const env = jest.replaceProperty(process, 'env', {
    ...process.env,
    PILOT_TICKET_ENABLED: 'false',
    GATEWAY_RECOVERY_SWEEP_MS: '12000',
    PILOT_SYNC_INTERVAL_MS: '5000',
  });
  jest.useFakeTimers();
  try {
    start();
    start();
    await flush();
    expect(recoverStaleCalls).toHaveBeenCalledTimes(1);

    await jest.advanceTimersByTimeAsync(11999);
    expect(recoverStaleCalls).toHaveBeenCalledTimes(1);
    await jest.advanceTimersByTimeAsync(1);
    await flush();
    expect(recoverStaleCalls).toHaveBeenCalledTimes(2);
    expect(syncFromAutoloop).not.toHaveBeenCalled();
    expect(on).not.toHaveBeenCalled();

    stop();
    await jest.advanceTimersByTimeAsync(12000);
    expect(recoverStaleCalls).toHaveBeenCalledTimes(2);
  } finally {
    stop();
    jest.useRealTimers();
    env.restore();
  }
});

test('试点开启时按配置周期同步，停止后不再同步', async () => {
  const env = jest.replaceProperty(process, 'env', {
    ...process.env,
    PILOT_TICKET_ENABLED: 'true',
    PILOT_SYNC_INTERVAL_MS: '2000',
  });
  jest.useFakeTimers();
  try {
    start();
    await jest.advanceTimersByTimeAsync(1999);
    expect(syncFromAutoloop).not.toHaveBeenCalled();
    await jest.advanceTimersByTimeAsync(1);
    expect(syncFromAutoloop).toHaveBeenCalledTimes(1);
    expect(on).toHaveBeenCalledWith('gateway.call.completed', expect.any(Function));

    stop();
    await jest.advanceTimersByTimeAsync(2000);
    expect(syncFromAutoloop).toHaveBeenCalledTimes(1);
  } finally {
    stop();
    jest.useRealTimers();
    env.restore();
  }
});
