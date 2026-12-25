import fs from 'node:fs';
import path from 'node:path';
import { Hono, type Context } from 'hono';
import { getCookie, setCookie } from 'hono/cookie';
import { normalizeCurrencyCode } from '../shared/currencies.js';
import {
  LedgerMathError,
  computeExpenseAllocation,
  computeSettlementSummary,
  validateAmountBounds,
} from '../shared/ledger-math.js';
import {
  CreateRoomSchema,
  CreateSettlementSchema,
  ExpenseMutationSchema,
  ParseRequestSchema,
  ParseRoomSetupSchema,
  UpdateExpenseSchema,
  UpdateSettingsSchema,
  VerifyPinSchema,
  type ExpenseCategory,
  type ExpenseDTO,
  type ExpenseSplitDTO,
  type FxSource,
  type LedgerSnapshotDTO,
  type MemberDTO,
  type RoomMetaDTO,
  type RoomSummaryDTO,
  type SettlementDTO,
  type SplitMode,
} from '../shared/schema.js';
import {
  ADMIN_COOKIE_NAME,
  PinRateLimiter,
  ROOM_COOKIE_NAME,
  generateEntityId,
  generateRoomToken,
  hashPin,
  signAdminSession,
  signRoomSession,
  verifyAdminSession,
  verifyPinHash,
  verifyPlainSecret,
  verifyRoomSession,
} from './auth.js';
import { createDatabase, type DbContext } from './db.js';
import { loadServerConfig, type ServerConfig } from './env.js';
import { FxService, type FxUpstreamFetcher } from './fx.js';
import {
  AI_PROVIDER_PRESETS,
  LlmUnavailableError,
  clearStoredAiConfig,
  createDeepSeekCaller,
  createRoomSetupLlmCaller,
  getPublicAiConfig,
  normalizeParsedDraft,
  normalizeParsedRoomSetup,
  probeLlmConnection,
  readStoredAiConfig,
  resolveEffectiveAiConfig,
  saveStoredAiConfig,
  type RawLlmCaller,
  type RawRoomSetupCaller,
} from './llm.js';

interface RoomRow {
  id: string;
  name: string;
  base_currency: string;
  default_currency: string;
  common_currencies_json: string;
  pin_hash: string | null;
  pin_version: number;
  ai_calls_today: number;
  ai_calls_date: string;
  created_at: string;
}

interface MemberRow {
  id: string;
  room_id: string;
  name: string;
  aliases_json: string;
  sort_order: number;
}

interface ExpenseRow {
  id: string;
  room_id: string;
  client_request_id: string;
  title: string;
  occurred_on: string;
  category: string;
  split_mode: string;
  payer_id: string;
  orig_currency: string;
  orig_amount_minor: number;
  fx_rate: number;
  fx_source: string;
  base_amount_minor: number;
  raw_text: string | null;
  note: string;
  created_by_name: string;
  updated_by_name: string;
  version: number;
  created_at: string;
}

interface SplitRow {
  expense_id: string;
  member_id: string;
  orig_share_minor: number;
  base_share_minor: number;
  extra_orig_minor: number;
}

interface SettlementRow {
  id: string;
  room_id: string;
  client_request_id: string;
  from_member_id: string;
  to_member_id: string;
  base_amount_minor: number;
  note: string;
  created_by_name: string;
  created_at: string;
}

export interface AppInstance {
  app: Hono;
  db: DbContext;
  config: ServerConfig;
  fxService: FxService;
  rateLimiter: PinRateLimiter;
}

export interface CreateAppOptions {
  config?: Partial<ServerConfig>;
  llmCaller?: RawLlmCaller;
  roomSetupCaller?: RawRoomSetupCaller;
  fxFetcher?: FxUpstreamFetcher;
  serveDist?: boolean;
}

function getClientIp(c: Context): string {
  const xff = c.req.header('x-forwarded-for');
  if (xff) {
    const first = xff.split(',')[0]?.trim();
    if (first) return first;
  }
  const realIp = c.req.header('x-real-ip')?.trim();
  if (realIp) return realIp;
  return '127.0.0.1';
}

function validateUniqueMemberLabels(
  members: Array<{ name: string; aliases: string[] }>,
): string | null {
  const seen = new Map<string, string>();
  for (const m of members) {
    const cleanName = m.name.trim();
    const normName = cleanName.toLowerCase();
    if (seen.has(normName)) {
      return `成员名称或外号重复：“${cleanName}”`;
    }
    seen.set(normName, cleanName);
    for (const rawAlias of m.aliases) {
      const cleanAlias = rawAlias.trim();
      if (!cleanAlias) continue;
      const normAlias = cleanAlias.toLowerCase();
      if (seen.has(normAlias)) {
        return `成员名称或外号重复：“${cleanAlias}”`;
      }
      seen.set(normAlias, cleanAlias);
    }
  }
  return null;
}

function safeParseStringArray(json: string): string[] {
  try {
    const val: unknown = JSON.parse(json);
    return Array.isArray(val) ? val.filter((v): v is string => typeof v === 'string') : [];
  } catch {
    return [];
  }
}

export function createApp(options: CreateAppOptions = {}): AppInstance {
  const config = loadServerConfig(options.config);
  const db = createDatabase(config.dbPath);
  const { sqlite } = db;
  const fxService = new FxService(sqlite, options.fxFetcher, config.forceFxFallback);
  const llmCaller = options.llmCaller ?? createDeepSeekCaller(config, sqlite);
  const roomSetupCaller = options.roomSetupCaller ?? createRoomSetupLlmCaller(config, sqlite);
  const rateLimiter = new PinRateLimiter(5, 60_000);

  const app = new Hono();

  // Helpers to read room entities cleanly
  const getRoomRow = (roomId: string): RoomRow | undefined =>
    sqlite.prepare('SELECT * FROM rooms WHERE id = ?').get(roomId) as RoomRow | undefined;

  const getRoomMembers = (roomId: string): MemberDTO[] => {
    const rows = sqlite
      .prepare('SELECT * FROM members WHERE room_id = ? ORDER BY sort_order ASC')
      .all(roomId) as MemberRow[];
    return rows.map((r) => ({
      id: r.id,
      name: r.name,
      aliases: safeParseStringArray(r.aliases_json),
      sortOrder: r.sort_order,
    }));
  };

  const getRoomCustomRates = (roomId: string): Record<string, number> => {
    const rows = sqlite
      .prepare('SELECT currency, rate_to_base FROM room_custom_rates WHERE room_id = ?')
      .all(roomId) as Array<{ currency: string; rate_to_base: number }>;
    const out: Record<string, number> = {};
    for (const r of rows) out[r.currency] = r.rate_to_base;
    return out;
  };

  const buildRoomMeta = (room: RoomRow): RoomMetaDTO => {
    const today = new Date().toISOString().slice(0, 10);
    return {
      id: room.id,
      name: room.name,
      baseCurrency: room.base_currency,
      defaultCurrency: room.default_currency,
      commonCurrencies: safeParseStringArray(room.common_currencies_json),
      hasPin: Boolean(room.pin_hash),
      members: getRoomMembers(room.id),
      customRates: getRoomCustomRates(room.id),
      aiCallsToday: room.ai_calls_date === today ? room.ai_calls_today : 0,
      aiDailyLimit: config.aiDailyLimit,
      llmConfigured: Boolean(resolveEffectiveAiConfig(sqlite, config).apiKey || options.llmCaller),
    };
  };

  const getRoomExpenses = (roomId: string): ExpenseDTO[] => {
    const expRows = sqlite
      .prepare(
        `SELECT * FROM expenses WHERE room_id = ?
         ORDER BY occurred_on DESC, created_at DESC`,
      )
      .all(roomId) as ExpenseRow[];

    if (expRows.length === 0) return [];

    const splitRows = sqlite
      .prepare(
        `SELECT es.expense_id, es.member_id, es.orig_share_minor, es.base_share_minor, es.extra_orig_minor
         FROM expense_splits es
         INNER JOIN expenses e ON e.id = es.expense_id
         WHERE e.room_id = ?`,
      )
      .all(roomId) as SplitRow[];

    const splitsByExp = new Map<string, ExpenseSplitDTO[]>();
    for (const s of splitRows) {
      const list = splitsByExp.get(s.expense_id) ?? [];
      list.push({
        memberId: s.member_id,
        origShareMinor: s.orig_share_minor,
        baseShareMinor: s.base_share_minor,
        extraOrigMinor: s.extra_orig_minor,
      });
      splitsByExp.set(s.expense_id, list);
    }

    return expRows.map((r) => ({
      id: r.id,
      roomId: r.room_id,
      clientRequestId: r.client_request_id,
      title: r.title,
      occurredOn: r.occurred_on,
      category: r.category as ExpenseCategory,
      splitMode: r.split_mode as SplitMode,
      payerId: r.payer_id,
      origCurrency: r.orig_currency,
      origAmountMinor: r.orig_amount_minor,
      fxRate: r.fx_rate,
      fxSource: r.fx_source as FxSource,
      baseAmountMinor: r.base_amount_minor,
      rawText: r.raw_text,
      note: r.note,
      createdByName: r.created_by_name,
      updatedByName: r.updated_by_name,
      version: r.version,
      createdAt: r.created_at,
      splits: splitsByExp.get(r.id) ?? [],
    }));
  };

  const getRoomSettlements = (roomId: string): SettlementDTO[] => {
    const rows = sqlite
      .prepare('SELECT * FROM settlements WHERE room_id = ? ORDER BY created_at DESC')
      .all(roomId) as SettlementRow[];
    return rows.map((r) => ({
      id: r.id,
      roomId: r.room_id,
      clientRequestId: r.client_request_id,
      fromMemberId: r.from_member_id,
      toMemberId: r.to_member_id,
      baseAmountMinor: r.base_amount_minor,
      note: r.note,
      createdByName: r.created_by_name,
      createdAt: r.created_at,
    }));
  };

  const buildLedgerSnapshot = async (room: RoomRow): Promise<LedgerSnapshotDTO> => {
    const roomMeta = buildRoomMeta(room);
    const expenses = getRoomExpenses(room.id);
    const settlements = getRoomSettlements(room.id);
    const fx = await fxService.getRatesState(room.base_currency);
    const { balances, transfers } = computeSettlementSummary(
      roomMeta.members,
      expenses,
      settlements,
    );
    return { room: roomMeta, expenses, settlements, fx, balances, transfers };
  };

  const roomCookieName = (roomId: string) => `${ROOM_COOKIE_NAME}_${roomId.slice(0, 10)}`;

  const issueRoomCookie = async (c: Context, roomId: string, pinVersion: number) => {
    const jwt = await signRoomSession(config.sessionSecret, { roomId, pinVersion });
    setCookie(c, roomCookieName(roomId), jwt, {
      httpOnly: true,
      sameSite: 'Lax',
      path: '/',
      maxAge: 60 * 60 * 24 * 30,
    });
  };

  const requireRoomAccess = async (
    c: Context,
    roomId: string,
  ): Promise<{ room: RoomRow } | { response: Response }> => {
    const room = getRoomRow(roomId);
    if (!room) {
      return { response: c.json({ error: '房间不存在或链接有误' }, 404) };
    }
    if (room.pin_hash) {
      const rawCookie = getCookie(c, roomCookieName(roomId));
      const session = rawCookie
        ? await verifyRoomSession(config.sessionSecret, rawCookie)
        : null;
      if (!session || session.roomId !== room.id || session.pinVersion !== room.pin_version) {
        return {
          response: c.json({ pinRequired: true, error: '请输入 4 位房间口令' }, 403),
        };
      }
    }
    return { room };
  };

  // ==================== ADMIN AUTH HELPERS ====================
  interface StoredAdminAuth {
    hash: string;
    version: number;
  }

  const readStoredAdminAuth = (): StoredAdminAuth | null => {
    const row = sqlite
      .prepare('SELECT value FROM system_settings WHERE key = ?')
      .get('admin_auth') as { value: string } | undefined;
    if (!row) return null;
    try {
      const parsed = JSON.parse(row.value) as Partial<StoredAdminAuth>;
      if (typeof parsed.hash === 'string' && typeof parsed.version === 'number') {
        return { hash: parsed.hash, version: parsed.version };
      }
    } catch {
      return null;
    }
    return null;
  };

  const saveStoredAdminAuth = (auth: StoredAdminAuth): void => {
    sqlite
      .prepare(
        `INSERT INTO system_settings (key, value, updated_at)
         VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
      )
      .run('admin_auth', JSON.stringify(auth), new Date().toISOString());
  };

  const getAdminStatus = async (
    c: Context,
  ): Promise<{ configured: boolean; authenticated: boolean; version: number }> => {
    const stored = readStoredAdminAuth();
    const configured = Boolean(stored || config.adminPasscode);
    const expectedVersion = stored ? stored.version : 0;
    if (!configured) {
      return { configured: false, authenticated: false, version: 0 };
    }
    const jwt = getCookie(c, ADMIN_COOKIE_NAME);
    if (!jwt) {
      return { configured: true, authenticated: false, version: expectedVersion };
    }
    const verified = await verifyAdminSession(config.sessionSecret, jwt);
    const ok = Boolean(verified && verified.version === expectedVersion);
    return { configured: true, authenticated: ok, version: expectedVersion };
  };

  const issueAdminCookie = async (c: Context, version: number): Promise<void> => {
    const jwt = await signAdminSession(config.sessionSecret, version);
    setCookie(c, ADMIN_COOKIE_NAME, jwt, {
      httpOnly: true,
      sameSite: 'Lax',
      path: '/',
      maxAge: 60 * 60 * 24 * 30,
    });
  };

  const clearAdminCookie = (c: Context): void => {
    setCookie(c, ADMIN_COOKIE_NAME, '', {
      httpOnly: true,
      sameSite: 'Lax',
      path: '/',
      maxAge: 0,
    });
  };

  const requireAdminIfConfigured = async (c: Context): Promise<Response | null> => {
    const st = await getAdminStatus(c);
    if (st.configured && !st.authenticated) {
      return c.json({ error: '需要房主管理密码认证', adminRequired: true }, 401);
    }
    return null;
  };

  // ==================== ADMIN & CLOUD LEDGER RECOVERY ====================
  app.get('/api/admin/status', async (c) => {
    const st = await getAdminStatus(c);
    return c.json({ configured: st.configured, authenticated: st.authenticated });
  });

  app.post('/api/admin/setup', async (c) => {
    const st = await getAdminStatus(c);
    if (st.configured) {
      return c.json({ error: '房主管理密码已设置，请直接登录验证' }, 409);
    }
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: '请求体 JSON 格式错误' }, 400);
    }
    const raw = typeof (body as Record<string, unknown>)?.passcode === 'string'
      ? ((body as Record<string, unknown>).passcode as string).trim()
      : '';
    if (raw.length < 4 || raw.length > 32) {
      return c.json({ error: '管理密码需为 4–32 位字符' }, 400);
    }
    saveStoredAdminAuth({ hash: hashPin(raw), version: 1 });
    await issueAdminCookie(c, 1);
    return c.json({ ok: true, configured: true, authenticated: true });
  });

  app.post('/api/admin/login', async (c) => {
    const stored = readStoredAdminAuth();
    const configured = Boolean(stored || config.adminPasscode);
    if (!configured) {
      return c.json({ error: '尚未设置房主管理密码' }, 400);
    }
    const ip = getClientIp(c);
    const lock = rateLimiter.checkLock('__admin__', ip);
    if (lock.locked) {
      return c.json(
        {
          error: `管理密码输错过多，请 ${lock.retryAfterSeconds} 秒后再试`,
          retryAfterSeconds: lock.retryAfterSeconds,
        },
        429,
      );
    }
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: '请求体 JSON 格式错误' }, 400);
    }
    const raw = typeof (body as Record<string, unknown>)?.passcode === 'string'
      ? ((body as Record<string, unknown>).passcode as string).trim()
      : '';
    const valid = stored
      ? verifyPinHash(raw, stored.hash)
      : verifyPlainSecret(raw, config.adminPasscode);
    if (!valid) {
      const fail = rateLimiter.recordFailure('__admin__', ip);
      if (fail.locked) {
        return c.json(
          {
            error: `管理密码输错过多，已锁定 ${fail.retryAfterSeconds} 秒`,
            retryAfterSeconds: fail.retryAfterSeconds,
          },
          429,
        );
      }
      return c.json({ error: `管理密码错误（还可重试 ${fail.remaining} 次）` }, 401);
    }
    rateLimiter.reset('__admin__', ip);
    const version = stored ? stored.version : 0;
    await issueAdminCookie(c, version);
    return c.json({ ok: true, configured: true, authenticated: true });
  });

  app.post('/api/admin/change-passcode', async (c) => {
    const st = await getAdminStatus(c);
    if (!st.configured || !st.authenticated) {
      return c.json({ error: '请先验证房主管理密码', adminRequired: true }, 401);
    }
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: '请求体 JSON 格式错误' }, 400);
    }
    const raw = typeof (body as Record<string, unknown>)?.passcode === 'string'
      ? ((body as Record<string, unknown>).passcode as string).trim()
      : '';
    if (raw.length < 4 || raw.length > 32) {
      return c.json({ error: '新管理密码需为 4–32 位字符' }, 400);
    }
    const nextVersion = st.version + 1;
    saveStoredAdminAuth({ hash: hashPin(raw), version: nextVersion });
    await issueAdminCookie(c, nextVersion);
    return c.json({ ok: true });
  });

  app.post('/api/admin/logout', (c) => {
    clearAdminCookie(c);
    return c.json({ ok: true });
  });

  app.get('/api/admin/rooms', async (c) => {
    const st = await getAdminStatus(c);
    if (!st.configured || !st.authenticated) {
      return c.json({ error: '需要房主管理密码才能查看云端全部账本', adminRequired: true }, 401);
    }
    const rows = sqlite
      .prepare(
        `SELECT r.id, r.name, r.base_currency, r.default_currency, r.pin_hash, r.created_at,
                (SELECT COUNT(*) FROM members m WHERE m.room_id = r.id) AS member_count
         FROM rooms r
         ORDER BY r.created_at DESC
         LIMIT 100`,
      )
      .all() as Array<{
      id: string;
      name: string;
      base_currency: string;
      default_currency: string;
      pin_hash: string | null;
      created_at: string;
      member_count: number;
    }>;

    const rooms: RoomSummaryDTO[] = rows.map((r) => ({
      id: r.id,
      name: r.name,
      baseCurrency: r.base_currency,
      defaultCurrency: r.default_currency,
      memberCount: r.member_count,
      hasPin: Boolean(r.pin_hash),
      createdAt: r.created_at,
    }));
    return c.json({ rooms });
  });

  // ==================== HEALTH, AI CONFIG & FX ====================
  app.get('/api/health', (c) => {
    const row = sqlite.prepare('SELECT 1 AS ok').get() as { ok: number } | undefined;
    return c.json({
      status: 'ok',
      db: row?.ok === 1 ? 'ready' : 'error',
      llmConfigured: Boolean(resolveEffectiveAiConfig(sqlite, config).apiKey || options.llmCaller),
    });
  });

  app.get('/api/ai-config', async (c) => {
    const st = await getAdminStatus(c);
    const full = getPublicAiConfig(sqlite, config);
    if (st.configured && !st.authenticated) {
      // Non-admin clients only know whether AI is ready, never maskedKey or custom URL
      return c.json({
        config: {
          configured: full.configured,
          provider: full.provider,
          baseUrl: '',
          model: '',
          maskedKey: null,
          source: full.configured ? 'env' : 'none',
        },
      });
    }
    return c.json({ config: full });
  });

  app.post('/api/ai-config/test-save', async (c) => {
    const denied = await requireAdminIfConfigured(c);
    if (denied) return denied;

    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: '请求体 JSON 格式错误' }, 400);
    }
    const obj = (typeof body === 'object' && body !== null ? body : {}) as Record<string, unknown>;
    const provider =
      obj.provider === 'qwen' || obj.provider === 'custom' ? obj.provider : 'deepseek';
    const rawKey = typeof obj.apiKey === 'string' ? obj.apiKey.trim() : '';

    const preset = provider === 'custom' ? null : AI_PROVIDER_PRESETS[provider];
    const baseUrl =
      provider === 'custom'
        ? (typeof obj.baseUrl === 'string' ? obj.baseUrl.trim() : '')
        : (typeof obj.baseUrl === 'string' && obj.baseUrl.trim()
            ? obj.baseUrl.trim()
            : preset!.baseUrl);
    const model =
      provider === 'custom'
        ? (typeof obj.model === 'string' ? obj.model.trim() : '')
        : (typeof obj.model === 'string' && obj.model.trim()
            ? obj.model.trim()
            : preset!.model);

    if (!baseUrl || !/^https?:\/\/.+/.test(baseUrl)) {
      return c.json({ error: '请填写有效的接口地址（http/https）' }, 400);
    }
    if (!model) {
      return c.json({ error: '请填写模型名称' }, 400);
    }

    // Security (P0): NEVER send an existing stored key to a different provider/baseUrl (prevents SSRF key exfiltration!)
    const effective = resolveEffectiveAiConfig(sqlite, config);
    const sameEndpoint =
      effective.apiKey !== '' &&
      effective.provider === provider &&
      effective.baseUrl.replace(/\/+$/, '') === baseUrl.replace(/\/+$/, '');
    const finalKey = rawKey || (sameEndpoint ? effective.apiKey : '');
    if (!finalKey) {
      return c.json(
        {
          error:
            effective.apiKey && !sameEndpoint
              ? '切换模型服务商或接口地址时，请重新填写对应的 API Key'
              : '请填写 API Key',
        },
        400,
      );
    }

    // Save atomically first, then probe real connectivity (skip network probe only if skipProbe=true in unit tests)
    saveStoredAiConfig(sqlite, { provider, apiKey: finalKey, baseUrl, model });
    const publicCfg = getPublicAiConfig(sqlite, config);

    if (obj.skipProbe === true) {
      return c.json({ ok: true, saved: true, config: publicCfg });
    }

    const probe = await probeLlmConnection({
      apiKey: finalKey,
      baseUrl,
      model,
      timeoutMs: 12_000,
    });
    if (!probe.ok) {
      return c.json({ ok: false, saved: true, error: probe.error, config: publicCfg }, 200);
    }
    return c.json({ ok: true, saved: true, config: publicCfg });
  });

  app.delete('/api/ai-config', async (c) => {
    const denied = await requireAdminIfConfigured(c);
    if (denied) return denied;
    clearStoredAiConfig(sqlite);
    return c.json({ ok: true, config: getPublicAiConfig(sqlite, config) });
  });

  app.get('/api/fx/rates', async (c) => {
    const base = normalizeCurrencyCode(c.req.query('base') ?? 'CNY');
    const fxState = await fxService.getRatesState(base);
    return c.json(fxState);
  });

  // ==================== ROOM SUMMARIES (PRIVACY-SAFE), CREATION & AUTH ====================
  app.post('/api/rooms/summaries', async (c) => {
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: '请求体 JSON 格式错误' }, 400);
    }
    const rawIds = Array.isArray((body as Record<string, unknown>)?.ids)
      ? ((body as Record<string, unknown>).ids as unknown[])
      : [];
    const ids = Array.from(
      new Set(
        rawIds
          .filter((x): x is string => typeof x === 'string' && x.trim().length >= 8 && x.trim().length <= 64)
          .map((x) => x.trim()),
      ),
    ).slice(0, 50);

    if (ids.length === 0) {
      return c.json({ rooms: [] });
    }
    const placeholders = ids.map(() => '?').join(',');
    const rows = sqlite
      .prepare(
        `SELECT r.id, r.name, r.base_currency, r.default_currency, r.pin_hash, r.created_at,
                (SELECT COUNT(*) FROM members m WHERE m.room_id = r.id) AS member_count
         FROM rooms r
         WHERE r.id IN (${placeholders})`,
      )
      .all(...ids) as Array<{
      id: string;
      name: string;
      base_currency: string;
      default_currency: string;
      pin_hash: string | null;
      created_at: string;
      member_count: number;
    }>;

    const byId = new Map<string, RoomSummaryDTO>();
    for (const r of rows) {
      byId.set(r.id, {
        id: r.id,
        name: r.name,
        baseCurrency: r.base_currency,
        defaultCurrency: r.default_currency,
        memberCount: r.member_count,
        hasPin: Boolean(r.pin_hash),
        createdAt: r.created_at,
      });
    }
    const rooms = ids
      .map((id) => byId.get(id))
      .filter((item): item is RoomSummaryDTO => Boolean(item));
    return c.json({ rooms });
  });

  app.post('/api/rooms', async (c) => {
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: '请求体 JSON 格式错误' }, 400);
    }
    const parsed = CreateRoomSchema.safeParse(body);
    if (!parsed.success) {
      return c.json({ error: parsed.error.issues[0]?.message ?? '参数校验失败' }, 400);
    }
    const data = parsed.data;
    const dupErr = validateUniqueMemberLabels(data.members);
    if (dupErr) {
      return c.json({ error: dupErr }, 400);
    }

    const common = Array.from(
      new Set(data.commonCurrencies.filter((code) => code !== data.baseCurrency)),
    );
    const defaultCurrency = data.defaultCurrency ?? (common[0] ?? data.baseCurrency);
    const roomId = generateRoomToken();
    const nowIso = new Date().toISOString();
    const hasPin = Boolean(data.pin && data.pin.length === 4);
    const pinHash = hasPin ? hashPin(data.pin!) : null;
    const pinVersion = hasPin ? 1 : 0;

    const tx = sqlite.transaction(() => {
      sqlite
        .prepare(
          `INSERT INTO rooms (id, name, base_currency, default_currency, common_currencies_json, pin_hash, pin_version, ai_calls_today, ai_calls_date, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, 0, '', ?)`,
        )
        .run(
          roomId,
          data.name,
          data.baseCurrency,
          defaultCurrency,
          JSON.stringify(common),
          pinHash,
          pinVersion,
          nowIso,
        );

      const insertMember = sqlite.prepare(
        `INSERT INTO members (id, room_id, name, aliases_json, sort_order) VALUES (?, ?, ?, ?, ?)`,
      );
      data.members.forEach((m, idx) => {
        const cleanAliases = Array.from(new Set(m.aliases.map((a) => a.trim()).filter(Boolean)));
        insertMember.run(
          generateEntityId('mem'),
          roomId,
          m.name.trim(),
          JSON.stringify(cleanAliases),
          idx,
        );
      });
    });
    tx();

    if (hasPin) {
      await issueRoomCookie(c, roomId, pinVersion);
    }

    const created = getRoomRow(roomId)!;
    return c.json({ room: buildRoomMeta(created) }, 201);
  });

  // ==================== AI ROOM SETUP PARSE ====================
  app.post('/api/rooms/parse-setup', async (c) => {
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: '请求体 JSON 格式错误' }, 400);
    }
    const parsed = ParseRoomSetupSchema.safeParse(body);
    if (!parsed.success) {
      return c.json({ error: parsed.error.issues[0]?.message ?? '输入内容无效' }, 400);
    }

    const ctx = {
      text: parsed.data.text,
      defaultSelfName: parsed.data.defaultSelfName,
    };

    try {
      const raw = await roomSetupCaller(ctx);
      const setup = normalizeParsedRoomSetup(raw, ctx);
      return c.json({ setup });
    } catch (err) {
      const msg =
        err instanceof LlmUnavailableError
          ? err.message
          : 'AI 解析失败或超时，请稍后重试或手动填写';
      console.error('[llm] room-setup parse degraded:', err instanceof Error ? err.message : err);
      return c.json({ error: msg, fallbackManual: true }, 503);
    }
  });

  app.get('/api/rooms/:token/meta', async (c) => {
    const token = c.req.param('token');
    const access = await requireRoomAccess(c, token);
    if ('response' in access) return access.response;
    return c.json({ room: buildRoomMeta(access.room) });
  });

  app.post('/api/rooms/:token/verify-pin', async (c) => {
    const token = c.req.param('token');
    const room = getRoomRow(token);
    if (!room) {
      return c.json({ error: '房间不存在或链接有误' }, 404);
    }
    if (!room.pin_hash) {
      return c.json({ ok: true, room: buildRoomMeta(room) });
    }

    const ip = getClientIp(c);
    const lock = rateLimiter.checkLock(token, ip);
    if (lock.locked) {
      return c.json(
        {
          error: `口令输错次数过多，请 ${lock.retryAfterSeconds} 秒后再试`,
          retryAfterSeconds: lock.retryAfterSeconds,
        },
        429,
      );
    }

    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: '请求体 JSON 格式错误' }, 400);
    }
    const parsed = VerifyPinSchema.safeParse(body);
    if (!parsed.success) {
      return c.json({ error: parsed.error.issues[0]?.message ?? '请输入 4 位数字口令' }, 400);
    }

    const valid = verifyPinHash(parsed.data.pin, room.pin_hash);
    if (!valid) {
      const fail = rateLimiter.recordFailure(token, ip);
      if (fail.locked) {
        return c.json(
          {
            error: `口令连续输错 5 次，已锁定 ${fail.retryAfterSeconds} 秒`,
            retryAfterSeconds: fail.retryAfterSeconds,
          },
          429,
        );
      }
      return c.json(
        {
          error: `口令不正确，还可尝试 ${fail.remaining} 次`,
          remainingAttempts: fail.remaining,
        },
        403,
      );
    }

    rateLimiter.reset(token, ip);
    await issueRoomCookie(c, room.id, room.pin_version);
    return c.json({ ok: true, room: buildRoomMeta(room) });
  });

  // ==================== ROOM SETTINGS ====================
  app.patch('/api/rooms/:token/settings', async (c) => {
    const token = c.req.param('token');
    const access = await requireRoomAccess(c, token);
    if ('response' in access) return access.response;
    const { room } = access;

    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: '请求体 JSON 格式错误' }, 400);
    }
    const parsed = UpdateSettingsSchema.safeParse(body);
    if (!parsed.success) {
      return c.json({ error: parsed.error.issues[0]?.message ?? '设置参数有误' }, 400);
    }
    const data = parsed.data;

    let newPinVersion = room.pin_version;
    let shouldReissueCookie = false;

    try {
      const tx = sqlite.transaction(() => {
        // 1. Validate & reconcile members (RULE-05, RULE-11)
        if (data.members) {
          const dupErr = validateUniqueMemberLabels(data.members);
          if (dupErr) throw new LedgerMathError(dupErr);

          const existing = getRoomMembers(room.id);
          const existingIds = new Set(existing.map((m) => m.id));
          const incomingIds = new Set(
            data.members.map((m) => m.id).filter((id): id is string => Boolean(id)),
          );

          // Check deleted members for active ledger/settlement references
          for (const oldM of existing) {
            if (!incomingIds.has(oldM.id)) {
              const expPayerCnt = (
                sqlite
                  .prepare('SELECT COUNT(*) AS cnt FROM expenses WHERE room_id = ? AND payer_id = ?')
                  .get(room.id, oldM.id) as { cnt: number }
              ).cnt;
              const splitCnt = (
                sqlite
                  .prepare(
                    `SELECT COUNT(*) AS cnt FROM expense_splits es
                     INNER JOIN expenses e ON e.id = es.expense_id
                     WHERE e.room_id = ? AND es.member_id = ?`,
                  )
                  .get(room.id, oldM.id) as { cnt: number }
              ).cnt;
              const settleCnt = (
                sqlite
                  .prepare(
                    'SELECT COUNT(*) AS cnt FROM settlements WHERE room_id = ? AND (from_member_id = ? OR to_member_id = ?)',
                  )
                  .get(room.id, oldM.id, oldM.id) as { cnt: number }
              ).cnt;
              const totalRefs = expPayerCnt + splitCnt + settleCnt;
              if (totalRefs > 0) {
                throw new LedgerMathError(
                  `成员“${oldM.name}”关联了 ${totalRefs} 条账单或还款记录，无法直接删除`,
                );
              }
              sqlite.prepare('DELETE FROM members WHERE id = ? AND room_id = ?').run(oldM.id, room.id);
            }
          }

          const updateMember = sqlite.prepare(
            'UPDATE members SET name = ?, aliases_json = ?, sort_order = ? WHERE id = ? AND room_id = ?',
          );
          const insertMember = sqlite.prepare(
            'INSERT INTO members (id, room_id, name, aliases_json, sort_order) VALUES (?, ?, ?, ?, ?)',
          );

          data.members.forEach((m, idx) => {
            const cleanAliases = Array.from(new Set(m.aliases.map((a) => a.trim()).filter(Boolean)));
            if (m.id && existingIds.has(m.id)) {
              updateMember.run(m.name.trim(), JSON.stringify(cleanAliases), idx, m.id, room.id);
            } else {
              insertMember.run(
                generateEntityId('mem'),
                room.id,
                m.name.trim(),
                JSON.stringify(cleanAliases),
                idx,
              );
            }
          });
        }

        // 2. Room core fields & PIN version rotation (RULE-07)
        let nextPinHash = room.pin_hash;
        if (data.pinAction?.type === 'disable') {
          nextPinHash = null;
          newPinVersion = room.pin_version + 1;
        } else if (data.pinAction?.type === 'set') {
          nextPinHash = hashPin(data.pinAction.pin);
          newPinVersion = room.pin_version + 1;
          shouldReissueCookie = true;
        }

        const nextCommon = data.commonCurrencies
          ? Array.from(new Set(data.commonCurrencies.filter((code) => code !== room.base_currency)))
          : safeParseStringArray(room.common_currencies_json);

        sqlite
          .prepare(
            `UPDATE rooms
             SET name = ?, default_currency = ?, common_currencies_json = ?, pin_hash = ?, pin_version = ?
             WHERE id = ?`,
          )
          .run(
            data.name ?? room.name,
            data.defaultCurrency ?? room.default_currency,
            JSON.stringify(nextCommon),
            nextPinHash,
            newPinVersion,
            room.id,
          );

        // 3. Room custom rates (RULE-10: only affects future expenses)
        if (data.customRates) {
          const nowIso = new Date().toISOString();
          const upsertRate = sqlite.prepare(`
            INSERT INTO room_custom_rates (room_id, currency, rate_to_base, updated_at)
            VALUES (?, ?, ?, ?)
            ON CONFLICT(room_id, currency)
            DO UPDATE SET rate_to_base = excluded.rate_to_base, updated_at = excluded.updated_at
          `);
          const deleteRate = sqlite.prepare(
            'DELETE FROM room_custom_rates WHERE room_id = ? AND currency = ?',
          );
          for (const [rawCode, rateVal] of Object.entries(data.customRates)) {
            const code = normalizeCurrencyCode(rawCode);
            if (!/^[A-Z]{3}$/.test(code) || code === room.base_currency) continue;
            if (rateVal === null) {
              deleteRate.run(room.id, code);
            } else {
              const rounded = Math.round(rateVal * 1_000_000) / 1_000_000;
              upsertRate.run(room.id, code, rounded, nowIso);
            }
          }
        }
      });
      tx();
    } catch (err) {
      if (err instanceof LedgerMathError) {
        return c.json({ error: err.message }, 400);
      }
      throw err;
    }

    if (shouldReissueCookie) {
      await issueRoomCookie(c, room.id, newPinVersion);
    }

    const updated = getRoomRow(room.id)!;
    return c.json({ room: buildRoomMeta(updated) });
  });

  // ==================== LEDGER SNAPSHOT ====================
  app.get('/api/rooms/:token/ledger', async (c) => {
    const token = c.req.param('token');
    const access = await requireRoomAccess(c, token);
    if ('response' in access) return access.response;
    const snapshot = await buildLedgerSnapshot(access.room);
    return c.json(snapshot);
  });

  // ==================== AI PARSE (UNSAVED DRAFT ONLY) ====================
  app.post('/api/rooms/:token/parse', async (c) => {
    const token = c.req.param('token');
    const access = await requireRoomAccess(c, token);
    if ('response' in access) return access.response;
    const { room } = access;

    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: '请求体 JSON 格式错误' }, 400);
    }
    const parsed = ParseRequestSchema.safeParse(body);
    if (!parsed.success) {
      return c.json({ error: parsed.error.issues[0]?.message ?? '输入内容不合法' }, 400);
    }

    // Check daily room AI call limit (RULE-09: <= 300/day)
    const today = new Date().toISOString().slice(0, 10);
    const currentCount = room.ai_calls_date === today ? room.ai_calls_today : 0;
    if (currentCount >= config.aiDailyLimit) {
      return c.json(
        {
          error: `本房间今日智能解析已达上限（${config.aiDailyLimit} 次），请改用极简手动记账`,
          fallbackManual: true,
        },
        429,
      );
    }

    // Reserve 1 quota atomically before external call
    sqlite
      .prepare('UPDATE rooms SET ai_calls_today = ?, ai_calls_date = ? WHERE id = ?')
      .run(currentCount + 1, today, room.id);

    const members = getRoomMembers(room.id);
    const customRates = getRoomCustomRates(room.id);
    const fxState = await fxService.getRatesState(room.base_currency);

    const ctx = {
      text: parsed.data.text,
      actorMemberId: parsed.data.actorMemberId,
      clientDate: parsed.data.clientDate,
      baseCurrency: room.base_currency,
      defaultCurrency: room.default_currency,
      commonCurrencies: safeParseStringArray(room.common_currencies_json),
      members,
      customRates,
      fxState,
    };

    try {
      const raw = await llmCaller(ctx);
      const draft = normalizeParsedDraft(raw, ctx, fxService);
      return c.json({ draft });
    } catch (err) {
      const message =
        err instanceof LlmUnavailableError
          ? err.message
          : '智能解析暂时不可用或超时，已保留原文，可一键转手动记账';
      console.warn('[llm] parse degraded:', err instanceof Error ? err.message : String(err));
      return c.json({ error: message, fallbackManual: true }, 503);
    }
  });

  // ==================== EXPENSES CRUD ====================
  app.post('/api/rooms/:token/expenses', async (c) => {
    const token = c.req.param('token');
    const access = await requireRoomAccess(c, token);
    if ('response' in access) return access.response;
    const { room } = access;

    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: '请求体 JSON 格式错误' }, 400);
    }
    const parsed = ExpenseMutationSchema.safeParse(body);
    if (!parsed.success) {
      return c.json({ error: parsed.error.issues[0]?.message ?? '账单字段不合法' }, 400);
    }
    const data = parsed.data;

    try {
      let resultId = '';
      let wasDuplicate = false;

      const tx = sqlite.transaction(() => {
        // RULE-08: Idempotency check inside transaction
        const existing = sqlite
          .prepare('SELECT id FROM expenses WHERE room_id = ? AND client_request_id = ?')
          .get(room.id, data.clientRequestId) as { id: string } | undefined;
        if (existing) {
          resultId = existing.id;
          wasDuplicate = true;
          return;
        }

        const members = getRoomMembers(room.id);
        // RULE-01 / RULE-02 / RULE-04: Always recompute deterministically on server
        const alloc = computeExpenseAllocation(
          {
            splitMode: data.splitMode,
            payerId: data.payerId,
            origCurrency: data.origCurrency,
            baseCurrency: room.base_currency,
            origAmountMinor: data.origAmountMinor,
            fxRate: data.fxRate,
            sharedMemberIds: data.sharedMemberIds,
            extraItems: data.extraItems,
            exactSplits: data.exactSplits,
            beneficiaryId: data.beneficiaryId,
          },
          members,
        );

        resultId = generateEntityId('exp');
        const nowIso = new Date().toISOString();
        sqlite
          .prepare(
            `INSERT INTO expenses (
              id, room_id, client_request_id, title, occurred_on, category, split_mode,
              payer_id, orig_currency, orig_amount_minor, fx_rate, fx_source, base_amount_minor,
              raw_text, note, created_by_name, updated_by_name, version, created_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?)`,
          )
          .run(
            resultId,
            room.id,
            data.clientRequestId,
            data.title,
            data.occurredOn,
            data.category,
            data.splitMode,
            data.payerId,
            data.origCurrency,
            data.origAmountMinor,
            alloc.fxRate,
            data.origCurrency === room.base_currency ? 'same' : data.fxSource,
            alloc.baseAmountMinor,
            data.rawText ?? null,
            data.note,
            data.actorName,
            data.actorName,
            nowIso,
          );

        const insertSplit = sqlite.prepare(
          `INSERT INTO expense_splits (id, expense_id, member_id, orig_share_minor, base_share_minor, extra_orig_minor)
           VALUES (?, ?, ?, ?, ?, ?)`,
        );
        for (const sp of alloc.splits) {
          insertSplit.run(
            generateEntityId('spl'),
            resultId,
            sp.memberId,
            sp.origShareMinor,
            sp.baseShareMinor,
            sp.extraOrigMinor,
          );
        }
      });
      tx();

      const snapshot = await buildLedgerSnapshot(room);
      const expense = snapshot.expenses.find((e) => e.id === resultId);
      return c.json({ expense, duplicate: wasDuplicate, snapshot }, wasDuplicate ? 200 : 201);
    } catch (err) {
      if (err instanceof LedgerMathError) {
        return c.json({ error: err.message }, 400);
      }
      throw err;
    }
  });

  app.put('/api/rooms/:token/expenses/:id', async (c) => {
    const token = c.req.param('token');
    const expId = c.req.param('id');
    const access = await requireRoomAccess(c, token);
    if ('response' in access) return access.response;
    const { room } = access;

    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: '请求体 JSON 格式错误' }, 400);
    }
    const parsed = UpdateExpenseSchema.safeParse(body);
    if (!parsed.success) {
      return c.json({ error: parsed.error.issues[0]?.message ?? '账单字段不合法' }, 400);
    }
    const data = parsed.data;

    try {
      let conflict = false;
      let notFound = false;

      const tx = sqlite.transaction(() => {
        const existing = sqlite
          .prepare('SELECT id, version FROM expenses WHERE id = ? AND room_id = ?')
          .get(expId, room.id) as { id: string; version: number } | undefined;
        if (!existing) {
          notFound = true;
          return;
        }
        if (existing.version !== data.version) {
          conflict = true;
          return;
        }

        const members = getRoomMembers(room.id);
        const alloc = computeExpenseAllocation(
          {
            splitMode: data.splitMode,
            payerId: data.payerId,
            origCurrency: data.origCurrency,
            baseCurrency: room.base_currency,
            origAmountMinor: data.origAmountMinor,
            fxRate: data.fxRate,
            sharedMemberIds: data.sharedMemberIds,
            extraItems: data.extraItems,
            exactSplits: data.exactSplits,
            beneficiaryId: data.beneficiaryId,
          },
          members,
        );

        const updateRes = sqlite
          .prepare(
            `UPDATE expenses
             SET title = ?, occurred_on = ?, category = ?, split_mode = ?,
                 payer_id = ?, orig_currency = ?, orig_amount_minor = ?,
                 fx_rate = ?, fx_source = ?, base_amount_minor = ?,
                 note = ?, updated_by_name = ?, version = version + 1
             WHERE id = ? AND room_id = ? AND version = ?`,
          )
          .run(
            data.title,
            data.occurredOn,
            data.category,
            data.splitMode,
            data.payerId,
            data.origCurrency,
            data.origAmountMinor,
            alloc.fxRate,
            data.origCurrency === room.base_currency ? 'same' : data.fxSource,
            alloc.baseAmountMinor,
            data.note,
            data.actorName,
            expId,
            room.id,
            data.version,
          );

        if (updateRes.changes === 0) {
          conflict = true;
          return;
        }

        sqlite.prepare('DELETE FROM expense_splits WHERE expense_id = ?').run(expId);
        const insertSplit = sqlite.prepare(
          `INSERT INTO expense_splits (id, expense_id, member_id, orig_share_minor, base_share_minor, extra_orig_minor)
           VALUES (?, ?, ?, ?, ?, ?)`,
        );
        for (const sp of alloc.splits) {
          insertSplit.run(
            generateEntityId('spl'),
            expId,
            sp.memberId,
            sp.origShareMinor,
            sp.baseShareMinor,
            sp.extraOrigMinor,
          );
        }
      });
      tx();

      if (notFound) {
        return c.json({ error: '该账单已被他人删除，请刷新页面' }, 404);
      }
      if (conflict) {
        return c.json({ error: '该账单刚刚被他人更新，请刷新后再编辑' }, 409);
      }

      const snapshot = await buildLedgerSnapshot(room);
      const expense = snapshot.expenses.find((e) => e.id === expId);
      return c.json({ expense, snapshot });
    } catch (err) {
      if (err instanceof LedgerMathError) {
        return c.json({ error: err.message }, 400);
      }
      throw err;
    }
  });

  app.delete('/api/rooms/:token/expenses/:id', async (c) => {
    const token = c.req.param('token');
    const expId = c.req.param('id');
    const access = await requireRoomAccess(c, token);
    if ('response' in access) return access.response;
    const { room } = access;

    const del = sqlite
      .prepare('DELETE FROM expenses WHERE id = ? AND room_id = ?')
      .run(expId, room.id);
    if (del.changes === 0) {
      return c.json({ error: '账单不存在或已被删除' }, 404);
    }
    const snapshot = await buildLedgerSnapshot(room);
    return c.json({ ok: true, snapshot });
  });

  // ==================== SETTLEMENTS CRUD (ISOLATED FROM EXPENSES) ====================
  app.post('/api/rooms/:token/settlements', async (c) => {
    const token = c.req.param('token');
    const access = await requireRoomAccess(c, token);
    if ('response' in access) return access.response;
    const { room } = access;

    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: '请求体 JSON 格式错误' }, 400);
    }
    const parsed = CreateSettlementSchema.safeParse(body);
    if (!parsed.success) {
      return c.json({ error: parsed.error.issues[0]?.message ?? '还款字段不合法' }, 400);
    }
    const data = parsed.data;

    if (data.fromMemberId === data.toMemberId) {
      return c.json({ error: '还款人与收款人不能是同一人' }, 400);
    }

    try {
      validateAmountBounds(data.baseAmountMinor, room.base_currency, '还款金额');
      const members = getRoomMembers(room.id);
      const memberIds = new Set(members.map((m) => m.id));
      if (!memberIds.has(data.fromMemberId) || !memberIds.has(data.toMemberId)) {
        return c.json({ error: '还款成员不在当前房间内' }, 400);
      }

      let resultId = '';
      let wasDuplicate = false;

      const tx = sqlite.transaction(() => {
        const existing = sqlite
          .prepare('SELECT id FROM settlements WHERE room_id = ? AND client_request_id = ?')
          .get(room.id, data.clientRequestId) as { id: string } | undefined;
        if (existing) {
          resultId = existing.id;
          wasDuplicate = true;
          return;
        }
        resultId = generateEntityId('stl');
        sqlite
          .prepare(
            `INSERT INTO settlements (id, room_id, client_request_id, from_member_id, to_member_id, base_amount_minor, note, created_by_name, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            resultId,
            room.id,
            data.clientRequestId,
            data.fromMemberId,
            data.toMemberId,
            data.baseAmountMinor,
            data.note,
            data.actorName,
            new Date().toISOString(),
          );
      });
      tx();

      const snapshot = await buildLedgerSnapshot(room);
      const settlement = snapshot.settlements.find((s) => s.id === resultId);
      return c.json({ settlement, duplicate: wasDuplicate, snapshot }, wasDuplicate ? 200 : 201);
    } catch (err) {
      if (err instanceof LedgerMathError) {
        return c.json({ error: err.message }, 400);
      }
      throw err;
    }
  });

  app.delete('/api/rooms/:token/settlements/:id', async (c) => {
    const token = c.req.param('token');
    const stlId = c.req.param('id');
    const access = await requireRoomAccess(c, token);
    if ('response' in access) return access.response;
    const { room } = access;

    const del = sqlite
      .prepare('DELETE FROM settlements WHERE id = ? AND room_id = ?')
      .run(stlId, room.id);
    if (del.changes === 0) {
      return c.json({ error: '还款记录不存在或已撤销' }, 404);
    }
    const snapshot = await buildLedgerSnapshot(room);
    return c.json({ ok: true, snapshot });
  });

  // ==================== STATIC FRONTEND + SPA FALLBACK ====================
  if (options.serveDist !== false) {
    const candidateDirs = [
      path.resolve(import.meta.dirname, '../../dist'),
      path.resolve(import.meta.dirname, '../dist'),
      path.resolve(process.cwd(), 'dist'),
    ];
    const distDir = candidateDirs.find((dir) => fs.existsSync(path.join(dir, 'index.html')));
    if (distDir) {
      const mimeByExt: Record<string, string> = {
        '.js': 'application/javascript; charset=utf-8',
        '.css': 'text/css; charset=utf-8',
        '.svg': 'image/svg+xml',
        '.png': 'image/png',
        '.jpg': 'image/jpeg',
        '.ico': 'image/x-icon',
        '.json': 'application/json; charset=utf-8',
        '.webmanifest': 'application/manifest+json; charset=utf-8',
        '.woff2': 'font/woff2',
      };
      const serveStaticFile = (relPath: string, cacheControl: string) => {
        const cleanRel = relPath.replace(/^\/+/, '');
        const resolved = path.resolve(distDir, cleanRel);
        if (
          !resolved.startsWith(distDir + path.sep) ||
          !fs.existsSync(resolved) ||
          fs.statSync(resolved).isDirectory()
        ) {
          return null;
        }
        const ext = path.extname(resolved).toLowerCase();
        const contentType = mimeByExt[ext] ?? 'application/octet-stream';
        const data = fs.readFileSync(resolved);
        return new Response(data, {
          status: 200,
          headers: {
            'content-type': contentType,
            'cache-control': cacheControl,
          },
        });
      };

      app.get('/assets/*', (c) => {
        const res = serveStaticFile(c.req.path, 'public, max-age=31536000, immutable');
        return res ?? c.text('Not Found', 404);
      });
      app.get('*', (c) => {
        if (c.req.path.startsWith('/api/')) {
          return c.json({ error: '接口不存在' }, 404);
        }
        // Serve real root static assets (favicon.png, apple-touch-icon.png, icon-*.png, manifest.webmanifest)
        const staticRes = serveStaticFile(c.req.path, 'public, max-age=3600');
        if (staticRes) return staticRes;

        const html = fs.readFileSync(path.join(distDir, 'index.html'), 'utf-8');
        return new Response(html, {
          status: 200,
          headers: {
            'content-type': 'text/html; charset=utf-8',
            'cache-control': 'no-store, no-cache, must-revalidate, max-age=0',
            pragma: 'no-cache',
            expires: '0',
          },
        });
      });
    }
  }

  return { app, db, config, fxService, rateLimiter };
}
