import type {
  ExpenseDTO,
  LedgerSnapshotDTO,
  ParsedDraftDTO,
  ParsedRoomSetupDTO,
  RoomMetaDTO,
  RoomSummaryDTO,
  SettlementDTO,
} from '@shared/schema';
import { apiUrl } from './base';

export class ApiError extends Error {
  status: number;
  code?: string;
  pinRequired?: boolean;
  adminRequired?: boolean;
  fallbackManual?: boolean;
  retryAfterSeconds?: number;
  isNetworkOrTimeout: boolean;

  constructor(
    message: string,
    status: number,
    extra?: {
      pinRequired?: boolean;
      adminRequired?: boolean;
      fallbackManual?: boolean;
      retryAfterSeconds?: number;
      isNetworkOrTimeout?: boolean;
    },
  ) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.pinRequired = extra?.pinRequired;
    this.adminRequired = extra?.adminRequired;
    this.fallbackManual = extra?.fallbackManual;
    this.retryAfterSeconds = extra?.retryAfterSeconds;
    this.isNetworkOrTimeout = Boolean(extra?.isNetworkOrTimeout);
  }
}

export function generateClientRequestId(prefix = 'req'): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `${prefix}_${crypto.randomUUID()}`;
  }
  return `${prefix}_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
}

async function requestJson<T>(
  url: string,
  init: RequestInit & { timeoutMs?: number } = {},
): Promise<T> {
  const { timeoutMs = 10_000, ...rest } = init;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(apiUrl(url), {
      ...rest,
      credentials: 'same-origin',
      signal: controller.signal,
      headers: {
        'content-type': 'application/json',
        ...(rest.headers ?? {}),
      },
    });
    const text = await res.text();
    let data: Record<string, unknown> = {};
    if (text) {
      try {
        data = JSON.parse(text) as Record<string, unknown>;
      } catch {
        data = { error: text };
      }
    }
    if (!res.ok) {
      throw new ApiError(
        typeof data.error === 'string' ? data.error : `请求失败 (${res.status})`,
        res.status,
        {
          pinRequired: data.pinRequired === true,
          adminRequired: data.adminRequired === true,
          fallbackManual: data.fallbackManual === true,
          retryAfterSeconds:
            typeof data.retryAfterSeconds === 'number' ? data.retryAfterSeconds : undefined,
        },
      );
    }
    return data as T;
  } catch (err) {
    if (err instanceof ApiError) throw err;
    const isAbort = err instanceof DOMException && err.name === 'AbortError';
    throw new ApiError(
      isAbort ? '网络请求超时，请检查网络后重试' : '网络连接中断，请检查网络后重试',
      0,
      { isNetworkOrTimeout: true },
    );
  } finally {
    clearTimeout(timer);
  }
}

export const api = {
  getRoomSummaries(ids: string[]) {
    return requestJson<{ rooms: RoomSummaryDTO[] }>('/api/rooms/summaries', {
      method: 'POST',
      body: JSON.stringify({ ids }),
    });
  },

  getAdminStatus() {
    return requestJson<{ configured: boolean; authenticated: boolean }>('/api/admin/status');
  },

  setupAdmin(passcode: string) {
    return requestJson<{ ok: boolean; configured: boolean; authenticated: boolean }>(
      '/api/admin/setup',
      {
        method: 'POST',
        body: JSON.stringify({ passcode }),
      },
    );
  },

  loginAdmin(passcode: string) {
    return requestJson<{ ok: boolean; configured: boolean; authenticated: boolean }>(
      '/api/admin/login',
      {
        method: 'POST',
        body: JSON.stringify({ passcode }),
      },
    );
  },

  changeAdminPasscode(passcode: string) {
    return requestJson<{ ok: boolean }>('/api/admin/change-passcode', {
      method: 'POST',
      body: JSON.stringify({ passcode }),
    });
  },

  logoutAdmin() {
    return requestJson<{ ok: boolean }>('/api/admin/logout', { method: 'POST' });
  },

  getAdminRooms() {
    return requestJson<{ rooms: RoomSummaryDTO[] }>('/api/admin/rooms');
  },

  createRoom(payload: {
    name: string;
    baseCurrency: string;
    commonCurrencies: string[];
    defaultCurrency: string;
    members: Array<{ name: string; aliases: string[] }>;
    pin?: string;
  }) {
    return requestJson<{ room: RoomMetaDTO }>('/api/rooms', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  },

  parseRoomSetup(payload: { text: string; defaultSelfName?: string }) {
    return requestJson<{ setup: ParsedRoomSetupDTO }>('/api/rooms/parse-setup', {
      method: 'POST',
      body: JSON.stringify(payload),
      timeoutMs: 16_000,
    });
  },

  getRoomMeta(token: string) {
    return requestJson<{ room: RoomMetaDTO }>(`/api/rooms/${encodeURIComponent(token)}/meta`);
  },

  verifyPin(token: string, pin: string) {
    return requestJson<{ ok: boolean; room: RoomMetaDTO }>(
      `/api/rooms/${encodeURIComponent(token)}/verify-pin`,
      {
        method: 'POST',
        body: JSON.stringify({ pin }),
      },
    );
  },

  getLedger(token: string) {
    return requestJson<LedgerSnapshotDTO>(`/api/rooms/${encodeURIComponent(token)}/ledger`);
  },

  updateSettings(token: string, payload: Record<string, unknown>) {
    return requestJson<{ room: RoomMetaDTO }>(
      `/api/rooms/${encodeURIComponent(token)}/settings`,
      {
        method: 'PATCH',
        body: JSON.stringify(payload),
      },
    );
  },

  parseText(
    token: string,
    payload: { text: string; actorMemberId: string; clientDate: string },
  ) {
    return requestJson<{ draft: ParsedDraftDTO }>(
      `/api/rooms/${encodeURIComponent(token)}/parse`,
      {
        method: 'POST',
        body: JSON.stringify(payload),
        timeoutMs: 16_000,
      },
    );
  },

  createExpense(token: string, payload: Record<string, unknown>) {
    return requestJson<{ expense: ExpenseDTO; duplicate: boolean; snapshot: LedgerSnapshotDTO }>(
      `/api/rooms/${encodeURIComponent(token)}/expenses`,
      {
        method: 'POST',
        body: JSON.stringify(payload),
      },
    );
  },

  updateExpense(token: string, expenseId: string, payload: Record<string, unknown>) {
    return requestJson<{ expense: ExpenseDTO; snapshot: LedgerSnapshotDTO }>(
      `/api/rooms/${encodeURIComponent(token)}/expenses/${encodeURIComponent(expenseId)}`,
      {
        method: 'PUT',
        body: JSON.stringify(payload),
      },
    );
  },

  deleteExpense(token: string, expenseId: string) {
    return requestJson<{ ok: boolean; snapshot: LedgerSnapshotDTO }>(
      `/api/rooms/${encodeURIComponent(token)}/expenses/${encodeURIComponent(expenseId)}`,
      {
        method: 'DELETE',
      },
    );
  },

  createSettlement(token: string, payload: Record<string, unknown>) {
    return requestJson<{
      settlement: SettlementDTO;
      duplicate: boolean;
      snapshot: LedgerSnapshotDTO;
    }>(`/api/rooms/${encodeURIComponent(token)}/settlements`, {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  },

  deleteSettlement(token: string, settlementId: string) {
    return requestJson<{ ok: boolean; snapshot: LedgerSnapshotDTO }>(
      `/api/rooms/${encodeURIComponent(token)}/settlements/${encodeURIComponent(settlementId)}`,
      {
        method: 'DELETE',
      },
    );
  },

  getAiConfig() {
    return requestJson<{
      config: {
        configured: boolean;
        provider: 'deepseek' | 'qwen' | 'custom';
        baseUrl: string;
        model: string;
        maskedKey: string | null;
        source: 'ui' | 'env' | 'none';
      };
    }>('/api/ai-config');
  },

  saveAndTestAiConfig(payload: {
    provider: 'deepseek' | 'qwen' | 'custom';
    apiKey?: string;
    baseUrl?: string;
    model?: string;
  }) {
    return requestJson<{
      ok: boolean;
      saved: boolean;
      error?: string;
      config: {
        configured: boolean;
        provider: 'deepseek' | 'qwen' | 'custom';
        baseUrl: string;
        model: string;
        maskedKey: string | null;
        source: 'ui' | 'env' | 'none';
      };
    }>('/api/ai-config/test-save', {
      method: 'POST',
      body: JSON.stringify(payload),
      timeoutMs: 15_000,
    });
  },

  clearAiConfig() {
    return requestJson<{
      ok: boolean;
      config: {
        configured: boolean;
        provider: 'deepseek' | 'qwen' | 'custom';
        baseUrl: string;
        model: string;
        maskedKey: string | null;
        source: 'ui' | 'env' | 'none';
      };
    }>('/api/ai-config', {
      method: 'DELETE',
    });
  },
};
