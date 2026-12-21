// 委托域服务：纯校验/命令白名单测试（不依赖数据库）
import { describe, test, expect } from '@jest/globals';
import {
  validateCreateDelegation,
  allowedCommandsFor,
  serializeDelegation,
  etagForVersion,
} from '../../domains/delegation/service.js';

const validInput = {
  agreement_id: 'agr-a-s',
  revision: 1,
  source_id: 'helpdesk-a',
  event_id: 'EV-1',
  object_ref: 'T-1042',
  episode: '3',
  occurred_at: '2026-12-01T09:00:00Z',
  sequence: 1,
  source_version: 'v36',
};

describe('delegation service helpers', () => {
  test('create validation accepts canonical payload and rejects missing fields', () => {
    expect(validateCreateDelegation(validInput).ok).toBe(true);
    expect(validateCreateDelegation({ ...validInput, source_id: '' }).ok).toBe(false);
    expect(validateCreateDelegation({ ...validInput, revision: 0 }).ok).toBe(false);
    expect(validateCreateDelegation({ ...validInput, sequence: 2 }).ok).toBe(false);
    expect(validateCreateDelegation({ ...validInput, occurred_at: 'not-a-date' }).ok).toBe(false);
  });

  test('allowed commands follow phase machine', () => {
    expect(allowedCommandsFor({ phase: 'collecting' })).toEqual(['propose', 'revoke']);
    expect(allowedCommandsFor({ phase: 'awaiting_approval' })).toEqual(['approve', 'reject', 'revoke']);
    expect(allowedCommandsFor({ phase: 'queued' })).toEqual(['revoke']);
    expect(allowedCommandsFor({ phase: 'review' })).toEqual(['resolve_execution', 'revoke']);
    expect(allowedCommandsFor({ phase: 'closed' })).toEqual([]);
  });

  test('serializeDelegation returns stable public shape', () => {
    const row = {
      id: '11111111-1111-4111-8111-111111111111',
      agreement_id: 'agr-a-s', revision: 1, object_ref: 'T-1042', source_id: 'helpdesk-a',
      episode: '3', source_version: 'v36', version: 2, mode: 'shadow', phase: 'collecting',
      execution: 'none', outcome: 'pending', dispute: 'none',
      t0: '2026-12-01T09:00:00Z', deadline: '2026-12-01T09:15:00Z',
      intent_version: 1, target: 'U17', proposed_reason: '值班表',
    };
    const result = serializeDelegation(row);
    expect(result.phase).toBe('collecting');
    expect(result.allowed_commands).toContain('propose');
    expect(result.target).toBe('U17');
    expect(result.t0).toBe('2026-12-01T09:00:00.000Z');
    expect(etagForVersion(2)).toBe('"2"');
  });
});
