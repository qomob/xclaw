// 连接器一致性测试（V5 §4.4 准入）
//
// 对任意实现了 5 方法契约的连接器跑一组行为断言：
//   - manifest 完整；
//   - 读对象/值班表/时间线返回可用结构；
//   - 条件写入按 request_id 幂等：重放返回同一 change_ref 且不重复变更；
//   - 携带过期 source_version 的条件写入必须被拒绝（不得盲写）。
import { assertConnector } from './sdk.js';

function fail(name, detail) {
  return { name, ok: false, detail };
}
function pass(name, detail = null) {
  return { name, ok: true, ...(detail ? { detail } : {}) };
}

export async function runConformance(connector, opts = {}) {
  const results = [];
  try {
    assertConnector(connector);
    results.push(pass('manifest', connector.manifest()));
  } catch (error) {
    results.push(fail('manifest', error.message));
    return results;
  }

  const queue = opts.queue || 'L2';
  const objectRef = opts.objectRef || 'CONFORMANCE-T-1';
  const target = opts.target || 'U17';
  const requestId = opts.requestId || `conf-${Date.now()}`;

  const initial = await connector.readTicket(objectRef);
  results.push(initial && (initial.object_ref === objectRef || initial.ticket_id === objectRef)
    ? pass('readTicket', { source_version: initial.source_version })
    : fail('readTicket', '返回对象缺少 object_ref/ticket_id'));
  const sourceVersion = initial.source_version ?? initial.version;

  const roster = await connector.readRoster(queue);
  results.push(Array.isArray(roster?.members ?? roster)
    ? pass('readRoster')
    : fail('readRoster', '返回值应为数组或 {members:[]}'));

  const condition = { request_id: requestId, target, source_version: sourceVersion, epoch: opts.epoch ?? 1 };
  const first = await connector.applyConditional(objectRef, condition);
  const okFirst = first && (first.applied === true || first.status === 'applied') && first.change_ref;
  results.push(okFirst ? pass('applyConditional first write', { change_ref: first.change_ref }) : fail('applyConditional first write', JSON.stringify(first)));

  const replay = await connector.applyConditional(objectRef, condition);
  results.push(replay && replay.change_ref === first?.change_ref
    ? pass('applyConditional idempotent replay')
    : fail('applyConditional idempotent replay', JSON.stringify(replay)));

  const lookup = await connector.lookupRequest(requestId);
  results.push(lookup && lookup.change_ref === first?.change_ref
    ? pass('lookupRequest')
    : fail('lookupRequest', JSON.stringify(lookup)));

  // 过期版本必须被拒绝：用旧 source_version 再发一个新请求号
  let staleRejected = false;
  try {
    await connector.applyConditional(objectRef, {
      request_id: `${requestId}-stale`,
      target,
      source_version: sourceVersion,
      epoch: opts.epoch ?? 1,
    });
  } catch (_error) {
    staleRejected = true;
  }
  results.push(staleRejected ? pass('stale source_version rejected') : fail('stale source_version rejected', '过期版本被接受'));

  const timeline = await connector.readTimeline(objectRef);
  const covers = timeline && (timeline.coverage_to || (Array.isArray(timeline.events) && timeline.events.length > 0));
  results.push(covers ? pass('readTimeline coverage') : fail('readTimeline coverage', '缺少 coverage_to/events'));

  return results;
}

export function conformancePassed(results) {
  return Array.isArray(results) && results.length > 0 && results.every((r) => r.ok);
}
