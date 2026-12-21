import { getToken } from '../utils/api';

const API_BASE_URL = import.meta.env.VITE_API_URL || '';

export interface ConsoleResponse<T = unknown> {
  data: T;
  etag: string | null;
  status: number;
}

export class ConsoleApiError extends Error {
  status: number;
  code: string;
  constructor(message: string, status: number, code = 'request_failed') {
    super(message);
    this.name = 'ConsoleApiError';
    this.status = status;
    this.code = code;
  }
}

export async function consoleRequest<T = unknown>(
  path: string,
  options: { method?: string; body?: unknown; headers?: Record<string, string> } = {},
): Promise<ConsoleResponse<T>> {
  const token = getToken();
  const response = await fetch(`${API_BASE_URL}${path}`, {
    method: options.method || 'GET',
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(options.headers || {}),
    },
    body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
  });
  const text = await response.text();
  let payload: any = null;
  try { payload = text ? JSON.parse(text) : null; } catch { payload = { message: text }; }
  if (!response.ok) {
    const message = payload?.message || payload?.error || `HTTP ${response.status}`;
    throw new ConsoleApiError(message, response.status, payload?.code || 'request_failed');
  }
  return { data: payload as T, etag: response.headers.get('etag'), status: response.status };
}

export function newIdempotencyKey(prefix = 'ui') {
  const random = typeof crypto !== 'undefined' && 'randomUUID' in crypto
    ? crypto.randomUUID()
    : Math.random().toString(36).slice(2);
  return `${prefix}-${Date.now()}-${random}`;
}

export function formatTime(value?: string | null) {
  if (!value) return '—';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return String(value);
  return date.toLocaleString();
}

export interface Delegation {
  id: string;
  agreement_id: string;
  revision: number;
  object_ref: string;
  source_id: string;
  episode: string;
  source_version: string;
  version: number;
  mode: 'shadow' | 'controlled';
  phase: string;
  execution: string;
  outcome: string;
  dispute: string;
  t0: string;
  deadline: string;
  allowed_commands: string[];
  intent_version?: number;
  target?: string;
  proposed_reason?: string;
  revoked_at?: string;
}

export interface ReceiptBody {
  delegation_id: string;
  revision: number;
  outcome: string;
  reason: string;
  evidence_refs: string[];
  digest: string;
  issued_at: string;
  would_qualify?: boolean;
}

export interface ReceiptEnvelope {
  body: ReceiptBody;
  digest: string;
  dispute: string;
  current: boolean;
}

export interface StatementLine {
  id: string;
  delegation_id: string;
  receipt_revision: number;
  units: number;
  reason: string;
}

export interface Statement {
  id: string;
  agreement_id: string;
  revision: number;
  period_start: string;
  period_end: string;
  version: number;
  state: string;
  digest: string;
  lines: StatementLine[];
  created_at?: string;
  updated_at?: string;
}

export interface Agreement {
  agreement_id: string;
  revision: number;
  customer_org: string;
  provider_org: string;
  workflow: string;
  source_id: string;
  queue: string | null;
  rules: Record<string, unknown>;
  mode: string;
  digest: string;
  enabled: boolean;
  epoch: number;
}
