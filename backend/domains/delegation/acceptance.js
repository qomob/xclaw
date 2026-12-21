// 委托验收纯函数（V5 提案 §4.3）
//
// 设计约束：
//   - 零 IO：不读系统时间、不调用模型、不访问数据库；
//   - 所有时间来自 snapshot/facts/asOf，且统一按 UTC 毫秒计算；
//   - 结论只用「客户系统记录」作为事实来源，Agent 自述不进入本函数；
//   - 同一输入永远产生同一输出，便于 100 张历史单回放与异议复核。
//
// evaluate(snapshot, facts, asOf) → {
//   outcome: 'qualified' | 'unqualified' | 'pending' | 'excluded' | 'review',
//   reason, evidence_refs, rule_version, mode, would_qualify?
// }

export const ACCEPTANCE_RULE_VERSION = 'attributed_change_and_ack_v1';

const DEFAULT_ACCEPT_WITHIN_SECONDS = 900;
const DEFAULT_RETURN_WINDOW_SECONDS = 86400;

function toMs(value) {
  if (value instanceof Date) return value.getTime();
  if (typeof value === 'number') return Number.isFinite(value) ? value : NaN;
  if (typeof value === 'string' && value.trim()) return Date.parse(value);
  return NaN;
}

function validSnapshot(snapshot) {
  return Boolean(
    snapshot
    && typeof snapshot === 'object'
    && snapshot.source_id
    && snapshot.object_ref
    && snapshot.episode !== undefined && snapshot.episode !== null
    && Number.isFinite(toMs(snapshot.t0))
  );
}

function nonEmpty(v) {
  return v !== undefined && v !== null && String(v).length > 0;
}

function same(a, b) {
  if (a === undefined || a === null || b === undefined || b === null) return false;
  return String(a) === String(b);
}

function eventTime(ev) {
  return toMs(ev?.occurred_at);
}

function sortedEvents(facts) {
  const events = Array.isArray(facts?.events) ? facts.events.slice() : [];
  return events
    .map((ev, index) => ({ ev, index, ms: eventTime(ev) }))
    .sort((a, b) => {
      if (Number.isFinite(a.ms) && Number.isFinite(b.ms) && a.ms !== b.ms) return a.ms - b.ms;
      if (Number.isFinite(a.ms) !== Number.isFinite(b.ms)) return Number.isFinite(a.ms) ? -1 : 1;
      return a.index - b.index;
    });
}

function refOf(ev, fallback) {
  return String(ev?.id ?? ev?.event_id ?? fallback);
}

function isSameObject(snapshot, ev) {
  if (nonEmpty(ev.source_id) && !same(ev.source_id, snapshot.source_id)) return false;
  if (nonEmpty(ev.object_ref) && !same(ev.object_ref, snapshot.object_ref)) return false;
  if (nonEmpty(ev.episode) && !same(ev.episode, snapshot.episode)) return false;
  return true;
}

function isAttributedChange(snapshot, ev) {
  if (ev.kind !== 'change_applied') return false;
  if (!isSameObject(snapshot, ev)) return false;
  // 必须能归因到本次请求：请求号、源对象版本、变更号、执行主体都应匹配
  if (!nonEmpty(ev.change_ref)) return false;
  if (nonEmpty(snapshot.request_id) && !same(ev.request_id, snapshot.request_id)) return false;
  if (!nonEmpty(ev.request_id)) return false;
  if (nonEmpty(snapshot.source_version) && !same(ev.original_version ?? ev.source_version, snapshot.source_version)) return false;
  if (!nonEmpty(ev.original_version ?? ev.source_version)) return false;
  if (nonEmpty(snapshot.target) && !same(ev.target, snapshot.target)) return false;
  return true;
}

function isConflictingChange(snapshot, ev) {
  if (ev.kind !== 'change_applied') return false;
  if (!isSameObject(snapshot, ev)) return false;
  // 同对象上的变更若不能归因到本请求（请求号/版本/目标不符）就是外部完成或冲突
  return !isAttributedChange(snapshot, ev);
}

function isExternalChange(snapshot, ev) {
  if (!isConflictingChange(snapshot, ev)) return false;
  // 明确由他人请求生效，且本请求没有生效：算外部完成
  return nonEmpty(ev.request_id) && nonEmpty(snapshot.request_id) && !same(ev.request_id, snapshot.request_id)
    && (!nonEmpty(snapshot.target) || !same(ev.target, snapshot.target) || nonEmpty(ev.external));
}

function coverageTo(facts) {
  let max = -Infinity;
  let refs = [];
  for (const { ev, ms } of sortedEvents(facts)) {
    if (ev.kind === 'coverage' && Number.isFinite(ms)) {
      const toMsValue = toMs(ev.coverage_to);
      if (Number.isFinite(toMsValue) && toMsValue > max) {
        max = toMsValue;
        refs = [refOf(ev, refs.length)];
      } else if (Number.isFinite(toMsValue) && toMsValue === max && toMsValue > -Infinity) {
        refs.push(refOf(ev, refs.length));
      }
    }
  }
  return { max, refs };
}

function result(snapshot, outcome, reason, refs, extra = {}) {
  const base = {
    outcome,
    reason,
    evidence_refs: Array.from(new Set(refs.filter((r) => r !== undefined && r !== null && r !== ''))).map(String).sort(),
    rule_version: ACCEPTANCE_RULE_VERSION,
    mode: snapshot?.mode === 'controlled' ? 'controlled' : 'shadow',
  };
  if (base.mode === 'shadow') {
    base.would_qualify = outcome === 'qualified';
  }
  return { ...base, ...extra };
}

export function evaluate(snapshot, facts, asOf) {
  const asOfMs = toMs(asOf);
  if (!Number.isFinite(asOfMs)) {
    return result(snapshot, 'review', 'invalid_as_of', []);
  }
  if (!validSnapshot(snapshot)) {
    return result(snapshot, 'review', 'invalid_snapshot', []);
  }

  const t0 = toMs(snapshot.t0);
  const acceptWithin = Number.isFinite(Number(snapshot.accept_within_seconds))
    ? Number(snapshot.accept_within_seconds)
    : DEFAULT_ACCEPT_WITHIN_SECONDS;
  const returnWindow = Number.isFinite(Number(snapshot.return_window_seconds))
    ? Number(snapshot.return_window_seconds)
    : DEFAULT_RETURN_WINDOW_SECONDS;
  const maxLag = Number.isFinite(Number(snapshot.max_evidence_lag_seconds))
    ? Number(snapshot.max_evidence_lag_seconds)
    : 3600;
  const deadline = t0 + acceptWithin * 1000;

  const ordered = sortedEvents(facts);
  const refs = [];

  // 先找出所有关键事件并校验
  let applied = null;
  let conflict = null;
  let absent = null;
  let external = null;
  let ack = null;
  let invalidAck = [];
  let returned = null;

  for (const entry of ordered) {
    const ev = entry.ev;
    const ms = entry.ms;
    const ref = refOf(ev, entry.index);

    // 时间不可解析或晚于 asOf（未来事件）：进入待核，不自动判定
    if (ev.kind === 'change_applied' || ev.kind === 'acknowledged' || ev.kind === 'misroute_returned') {
      if (!Number.isFinite(ms)) {
        refs.push(ref);
        return result(snapshot, 'review', 'unparseable_event_time', refs);
      }
      if (ms > asOfMs) {
        refs.push(ref);
        return result(snapshot, 'review', 'future_event', refs);
      }
    }

    if (ev.kind === 'change_applied') {
      if (isAttributedChange(snapshot, ev)) {
        if (!applied) {
          applied = { ev, ms, ref };
          refs.push(ref);
        } else if (applied.ev.change_ref !== ev.change_ref) {
          refs.push(ref);
          return result(snapshot, 'review', 'multiple_changes', refs);
        }
      } else if (isExternalChange(snapshot, ev)) {
        external = { ev, ms, ref };
        refs.push(ref);
      } else if (isSameObject(snapshot, ev)) {
        if (!conflict) conflict = { ev, ms, ref };
        refs.push(ref);
      }
    }

    if (ev.kind === 'change_conflict' || ev.kind === 'source_mismatch') {
      refs.push(ref);
      return result(snapshot, 'review', ev.kind, refs);
    }

    if (ev.kind === 'change_absent') {
      if (!absent) absent = { ev, ms, ref };
      refs.push(ref);
    }

    if (ev.kind === 'misroute_returned') {
      if (!returned) returned = { ev, ms, ref };
      refs.push(ref);
    }

    if (ev.kind === 'acknowledged') {
      if (!isSameObject(snapshot, ev)) continue;
      const ackMs = ms;
      const eligible = ev.roster_eligible !== false;
      const matchesTarget = nonEmpty(ev.acknowledged_by) && same(ev.acknowledged_by, ev.target ?? ev.acknowledged_by)
        && (!nonEmpty(snapshot.target) || same(ev.acknowledged_by, snapshot.target));
      // ack 事件必须指向已归因的变更号；与目标/资格一起校验
      if (eligible && matchesTarget && nonEmpty(ev.change_ref) && (applied ? same(ev.change_ref, applied.ev.change_ref) : true)) {
        const ackTimeOk = applied
          ? (t0 <= applied.ms && applied.ms <= ackMs && ackMs <= deadline)
          : (t0 <= ackMs && ackMs <= deadline);
        if (ackTimeOk && !ack) ack = { ev, ms: ackMs, ref };
        else invalidAck.push({ ev, ref });
      } else {
        invalidAck.push({ ev, ref });
      }
    }
  }

  // 任何来源字段冲突优先进入人工核查，不自动通过
  if (conflict) {
    return result(snapshot, 'review', 'conflicting_change', refs);
  }

  // 未拿到归因的写入：区分外部完成/未执行/待定
  if (!applied) {
    if (external) {
      return result(snapshot, 'excluded', 'external_completion', refs, { execution: 'external' });
    }
    if (absent && absent.ev.terminal === true) {
      return result(snapshot, 'unqualified', 'not_applied', refs, { execution: 'not_applied' });
    }
    const cov = coverageTo(facts);
    refs.push(...cov.refs);
    if (asOfMs >= deadline && cov.max >= deadline) {
      return result(snapshot, 'unqualified', 'write_timeout', refs, { execution: 'none' });
    }
    return result(snapshot, 'pending', 'awaiting_change', refs, { execution: 'none' });
  }

  const changeMs = applied.ms;
  if (changeMs < t0) {
    return result(snapshot, 'review', 'change_before_t0', refs);
  }
  if (changeMs > deadline) {
    // 超过截止时刻才生效：不计合格
    return result(snapshot, 'unqualified', 'changed_after_deadline', refs, { execution: 'applied' });
  }

  // 有归因写入但没有有效接手：到截止且覆盖完整则超时
  if (!ack) {
    refs.push(...invalidAck.map((a) => a.ref));
    const cov = coverageTo(facts);
    refs.push(...cov.refs);
    if (asOfMs >= deadline && cov.max >= deadline) {
      return result(snapshot, 'unqualified', 'ack_timeout', refs, { execution: 'applied' });
    }
    if (asOfMs >= deadline + maxLag * 1000 && cov.max < deadline) {
      return result(snapshot, 'review', 'missing_coverage', refs, { execution: 'applied' });
    }
    return result(snapshot, 'pending', 'awaiting_ack', refs, { execution: 'applied' });
  }

  const ackMs = ack.ms;
  refs.push(ack.ref);
  if (ackMs < changeMs) {
    return result(snapshot, 'review', 'ack_before_change', refs, { execution: 'applied' });
  }
  if (ackMs > deadline) {
    return result(snapshot, 'unqualified', 'ack_after_deadline', refs, { execution: 'applied' });
  }

  // 观察窗 [A, A+return_window)，左闭右开
  const windowEnd = ackMs + returnWindow * 1000;
  if (returned && returned.ms >= ackMs && returned.ms < windowEnd) {
    return result(snapshot, 'unqualified', 'misroute_returned', refs, { execution: 'applied' });
  }

  const cov = coverageTo(facts);
  refs.push(...cov.refs);
  if (asOfMs < windowEnd) {
    return result(snapshot, 'pending', 'observing', refs, { execution: 'applied' });
  }
  if (cov.max < windowEnd) {
    // 超过应覆盖时刻仍无完整覆盖：进入核查（需要客户原系统补齐 coverage）
    return result(snapshot, 'review', 'observation_coverage_missing', refs, { execution: 'applied' });
  }

  return result(snapshot, 'qualified', 'attributed_and_acknowledged', refs, { execution: 'applied' });
}

// 生成确定性摘要（供回执/约定使用；canonical JSON 排序键）
export function canonicalize(value) {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value && typeof value === 'object') {
    const out = {};
    for (const key of Object.keys(value).sort()) {
      if (value[key] === undefined) continue;
      out[key] = canonicalize(value[key]);
    }
    return out;
  }
  return value;
}
