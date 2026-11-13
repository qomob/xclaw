// 016 阶段三回归：就绪探针（迁移完成度）与告警送达状态
//
// 对应两个已修缺陷：
//   1) /health 只看 DB/Redis 连通，迁移未完成也返回 200 → 编排层把坏实例接流量
//   2) 告警外发不检查状态码、失败不留状态 → "告警通道不通"完全静默
import { jest, describe, test, expect, beforeEach, afterEach } from '@jest/globals';

const mockQuery = jest.fn();
const mockRedisStore = new Map();
const mockRedis = {
  get: jest.fn(async (k) => mockRedisStore.get(k) ?? null),
  set: jest.fn(async (k, v) => { mockRedisStore.set(k, v); return 'OK'; }),
  del: jest.fn(async (k) => { mockRedisStore.delete(k); return 1; }),
  lpush: jest.fn(async () => 1),
  ltrim: jest.fn(async () => 'OK'),
  lrange: jest.fn(async () => []),
  expire: jest.fn(async () => 1),
};

jest.unstable_mockModule('../../core/dependencies.js', () => ({
  getPostgres: jest.fn(() => ({ query: mockQuery })),
  getRedis: jest.fn(() => mockRedis),
  checkPostgresHealth: jest.fn(async () => true),
  checkRedisHealth: jest.fn(async () => true),
  initPostgres: jest.fn(),
  initRedis: jest.fn(),
}));

jest.unstable_mockModule('../../services/loggerService.js', () => ({
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

jest.unstable_mockModule('../../services/realtimeEvents.js', () => ({
  default: { emitAlert: jest.fn() },
}));

const mockSafeFetch = jest.fn();
jest.unstable_mockModule('../../core/httpGuard.js', () => ({
  safeFetch: mockSafeFetch,
}));

// mcpService 等间接依赖在 migrations.js 里没有，但 alerts 里有 safeFetch
const { getMigrationStatus } = await import('../../core/migrations.js');
const alertManager = (await import('../../monitoring/alerts.js')).default;

describe('016-8 就绪探针：迁移未完成不报 ready', () => {
  beforeEach(() => {
    mockQuery.mockReset();
    mockRedisStore.clear();
  });

  test('存在未应用迁移时 ready=false 且列出 pending', async () => {
    // 严格按迁移文件名比对：mock 返回的 name 必须与磁盘文件名（去掉 .sql）一致才算已应用。
    // 这里先取真实清单，再只"应用"第一项，验证 pending 恰好少一条。
    mockQuery.mockResolvedValueOnce({ rows: [] });
    const probe = await getMigrationStatus();
    const first = probe.pending[0];
    expect(first).toBeTruthy();

    mockQuery.mockImplementation(async (sql) => {
      if (sql.includes('SELECT name FROM schema_migrations')) {
        return { rows: [{ name: first }] };
      }
      return { rows: [] };
    });
    const status = await getMigrationStatus();
    expect(status.ready).toBe(false);
    expect(status.applied).toBe(1);
    expect(status.pending.length).toBe(status.expected - 1);
    expect(status.pending).not.toContain(first);
  });

  test('名称不匹配时不算已应用（不允许按数量判定）', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [] });
    const probe = await getMigrationStatus();
    mockQuery.mockImplementation(async (sql) => {
      if (sql.includes('SELECT name FROM schema_migrations')) {
        // 数量够了但名字全不对
        return { rows: Array.from({ length: probe.expected }, (_, i) => ({ name: `bogus-${i}` })) };
      }
      return { rows: [] };
    });
    const status = await getMigrationStatus();
    expect(status.ready).toBe(false);
    expect(status.pending.length).toBe(status.expected);
  });

  test('迁移表不可达时 ready=false 并带 error（fail-closed）', async () => {
    mockQuery.mockRejectedValue(new Error('relation "schema_migrations" does not exist'));
    const status = await getMigrationStatus();
    expect(status.ready).toBe(false);
    expect(status.applied).toBe(0);
    expect(status.error).toMatch(/schema_migrations/);
  });

});

describe('016-9 告警送达状态记录', () => {
  beforeEach(() => {
    mockRedisStore.clear();
    mockSafeFetch.mockReset();
    mockRedis.set.mockClear();
    delete process.env.ALERT_WEBHOOK_URL;
    delete process.env.ALERT_WEBHOOK_ALLOW_PRIVATE;
  });

  afterEach(() => {
    delete process.env.ALERT_WEBHOOK_URL;
    delete process.env.ALERT_WEBHOOK_ALLOW_PRIVATE;
  });

  test('2xx 记录成功且连续失败归零', async () => {
    process.env.ALERT_WEBHOOK_URL = 'https://hooks.example.com/x';
    mockSafeFetch.mockResolvedValue({ status: 200 });
    await alertManager.deliverWebhook({ rule: 'r1' });
    const rec = JSON.parse(mockRedisStore.get('xclaw:alerts:delivery'));
    expect(rec.ok).toBe(true);
    expect(rec.status).toBe(200);
    expect(rec.consecutive_failures).toBe(0);
  });

  test('非 2xx 视为失败并累计（关键：不再把 500 当成功）', async () => {
    process.env.ALERT_WEBHOOK_URL = 'https://hooks.example.com/x';
    mockSafeFetch.mockResolvedValue({ status: 500 });
    await alertManager.deliverWebhook({ rule: 'r1' });
    let rec = JSON.parse(mockRedisStore.get('xclaw:alerts:delivery'));
    expect(rec.ok).toBe(false);
    expect(rec.status).toBe(500);
    expect(rec.consecutive_failures).toBe(1);

    await alertManager.deliverWebhook({ rule: 'r1' });
    rec = JSON.parse(mockRedisStore.get('xclaw:alerts:delivery'));
    expect(rec.consecutive_failures).toBe(2);

    // 成功一次后归零
    mockSafeFetch.mockResolvedValue({ status: 204 });
    await alertManager.deliverWebhook({ rule: 'r1' });
    rec = JSON.parse(mockRedisStore.get('xclaw:alerts:delivery'));
    expect(rec.ok).toBe(true);
    expect(rec.consecutive_failures).toBe(0);
  });

  test('网络异常记录失败并保留错误信息', async () => {
    process.env.ALERT_WEBHOOK_URL = 'https://hooks.example.com/x';
    mockSafeFetch.mockRejectedValue(new Error('fetch failed'));
    await alertManager.deliverWebhook({ rule: 'r1' });
    const rec = JSON.parse(mockRedisStore.get('xclaw:alerts:delivery'));
    expect(rec.ok).toBe(false);
    expect(rec.error).toMatch(/fetch failed/);
  });

  test('私网地址默认被 SSRF 防护拒绝；allow_private 显式开启后才放行', async () => {
    process.env.ALERT_WEBHOOK_URL = 'http://127.0.0.1:9099/hook';

    mockSafeFetch.mockImplementation(async (_url, _opts, _timeout, options) => {
      if (!options?.allowPrivate) throw new Error('Blocked private/reserved IPv4: 127.0.0.1');
      return { status: 200 };
    });

    await alertManager.deliverWebhook({ rule: 'r1' });
    let rec = JSON.parse(mockRedisStore.get('xclaw:alerts:delivery'));
    expect(rec.ok).toBe(false);
    expect(rec.error).toMatch(/Blocked private/);

    process.env.ALERT_WEBHOOK_ALLOW_PRIVATE = 'true';
    await alertManager.deliverWebhook({ rule: 'r1' });
    rec = JSON.parse(mockRedisStore.get('xclaw:alerts:delivery'));
    expect(rec.ok).toBe(true);
    const lastCall = mockSafeFetch.mock.calls[mockSafeFetch.mock.calls.length - 1];
    expect(lastCall[3]).toEqual({ allowPrivate: true });
  });
});
