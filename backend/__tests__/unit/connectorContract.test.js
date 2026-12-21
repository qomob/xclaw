// 连接器契约与一致性测试
import { describe, test, expect, beforeAll, afterAll } from '@jest/globals';
import { createHttpConnector, validateManifest, assertConnector, CONNECTOR_METHODS } from '../../domains/connectors/sdk.js';
import { runConformance, conformancePassed } from '../../domains/connectors/conformance.js';
import { createMockConnectorServer } from '../../domains/connectors/mockTicketSystem.js';

let mock;
let connector;

beforeAll(async () => {
  mock = await createMockConnectorServer({ token: 'test-token' }).listen(0);
  connector = createHttpConnector({ baseUrl: mock.url, apiKey: 'test-token' });
});

afterAll(async () => {
  await mock.close();
});

describe('connector SDK contract', () => {
  test('manifest validates and includes all 5 methods/capabilities', () => {
    const manifest = connector.manifest();
    expect(manifest.methods).toEqual(expect.arrayContaining(CONNECTOR_METHODS));
    expect(validateManifest(manifest)).toEqual([]);
    expect(assertConnector(connector)).toBe(true);
  });

  test('invalid manifest is rejected', () => {
    expect(validateManifest({}).length).toBeGreaterThan(0);
    expect(() => assertConnector({ manifest: () => ({}) })).toThrow();
  });

  test('conformance suite passes against mock system', async () => {
    const results = await runConformance(connector, { queue: 'L2', objectRef: 'CONFORMANCE-T-1', target: 'U17', requestId: 'conf-1' });
    expect(conformancePassed(results)).toBe(true);
    expect(results.map((r) => r.name)).toEqual(expect.arrayContaining([
      'manifest', 'readTicket', 'readRoster', 'applyConditional first write',
      'applyConditional idempotent replay', 'lookupRequest', 'stale source_version rejected', 'readTimeline coverage',
    ]));
  });

  test('same request with different payload is rejected', async () => {
    await connector.applyConditional('T-1042', { request_id: 'conf-2', target: 'U17', source_version: 'v36', epoch: 1 });
    await expect(connector.applyConditional('T-1042', { request_id: 'conf-2', target: 'U18', source_version: 'v36', epoch: 1 }))
      .rejects.toMatchObject({ status: 409 });
  });

  test('mutations are not duplicated on replay', async () => {
    const before = mock.tickets.get('CONFORMANCE-T-1').history.length;
    await connector.applyConditional('CONFORMANCE-T-1', { request_id: 'conf-replay-1', target: 'U18', source_version: 'v37', epoch: 1 });
    const afterFirst = mock.tickets.get('CONFORMANCE-T-1').history.length;
    const replay = await connector.applyConditional('CONFORMANCE-T-1', { request_id: 'conf-replay-1', target: 'U18', source_version: 'v37', epoch: 1 });
    expect(replay.replayed).toBe(true);
    expect(mock.tickets.get('CONFORMANCE-T-1').history.length).toBe(afterFirst);
    expect(afterFirst).toBe(before + 1);
  });
});
