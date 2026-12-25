import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createApp, type AppInstance } from '../../server/app.js';
import type { RawLlmCaller } from '../../server/llm.js';
import type { LedgerSnapshotDTO, ParsedDraftDTO, RoomMetaDTO } from '../../shared/schema.js';

const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length > 0) {
    cleanups.pop()?.();
  }
});

function spawnTestApp(opts?: {
  llmCaller?: RawLlmCaller;
  forceFxFallback?: boolean;
  aiDailyLimit?: number;
  llmApiKey?: string;
}): AppInstance {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tl-int-'));
  const dbPath = path.join(tmpDir, 'test.db');
  const inst = createApp({
    config: {
      dbPath,
      sessionSecret: 'test-secret-0123456789abcdef0123456789',
      llmApiKey: opts?.llmApiKey ?? '',
      aiDailyLimit: opts?.aiDailyLimit ?? 300,
      forceFxFallback: opts?.forceFxFallback ?? true,
    },
    llmCaller: opts?.llmCaller,
    serveDist: false,
  });
  cleanups.push(() => {
    inst.db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });
  return inst;
}

function extractCookie(res: Response): string {
  const sc = res.headers.get('set-cookie');
  if (!sc) return '';
  return sc.split(';')[0] ?? '';
}

async function createSampleRoom(inst: AppInstance, pin = '2026') {
  const res = await inst.app.request('/api/rooms', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      name: '东京红叶四人行',
      baseCurrency: 'CNY',
      commonCurrencies: ['JPY', 'USD'],
      defaultCurrency: 'JPY',
      members: [
        { name: '林屿', aliases: ['阿屿'] },
        { name: '王明', aliases: ['老王'] },
        { name: '周小李', aliases: ['小李'] },
        { name: '陈美琪', aliases: ['小美'] },
      ],
      pin,
    }),
  });
  expect(res.status).toBe(201);
  const cookie = extractCookie(res);
  const data = (await res.json()) as { room: RoomMetaDTO };
  return { room: data.room, cookie };
}

describe('RISK-01..RISK-07 API & Security Integration Suite', () => {
  it('RISK-01: enforces PIN 403/404 isolation, 5-fail IP lock, and pin_version invalidation on PIN rotation', async () => {
    const inst = spawnTestApp();
    const { room, cookie: ownerCookie } = await createSampleRoom(inst, '2026');

    // Non-existent room -> 404
    const res404 = await inst.app.request('/api/rooms/non-existent-token-xyz/meta');
    expect(res404.status).toBe(404);

    // Unauthenticated access to protected endpoints -> 403 without leaking member/expense data
    for (const p of [`/api/rooms/${room.id}/meta`, `/api/rooms/${room.id}/ledger`]) {
      const r = await inst.app.request(p);
      expect(r.status).toBe(403);
      const body = (await r.json()) as Record<string, unknown>;
      expect(body.pinRequired).toBe(true);
      expect(body.room).toBeUndefined();
      expect(body.expenses).toBeUndefined();
    }

    // Device B authenticates with correct PIN from IP 10.0.0.2
    const okB = await inst.app.request(`/api/rooms/${room.id}/verify-pin`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-forwarded-for': '10.0.0.2' },
      body: JSON.stringify({ pin: '2026' }),
    });
    expect(okB.status).toBe(200);
    const cookieB = extractCookie(okB);

    // Attacker IP 10.0.0.9 fails 5 times -> locked with 429 + retryAfterSeconds
    for (let i = 1; i <= 4; i++) {
      const failRes = await inst.app.request(`/api/rooms/${room.id}/verify-pin`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-forwarded-for': '10.0.0.9' },
        body: JSON.stringify({ pin: '0000' }),
      });
      expect(failRes.status).toBe(403);
    }
    const fifth = await inst.app.request(`/api/rooms/${room.id}/verify-pin`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-forwarded-for': '10.0.0.9' },
      body: JSON.stringify({ pin: '0000' }),
    });
    expect(fifth.status).toBe(429);
    const fifthBody = (await fifth.json()) as { retryAfterSeconds: number };
    expect(fifthBody.retryAfterSeconds).toBeGreaterThan(0);

    // Even correct PIN is rejected while locked
    const lockedTry = await inst.app.request(`/api/rooms/${room.id}/verify-pin`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-forwarded-for': '10.0.0.9' },
      body: JSON.stringify({ pin: '2026' }),
    });
    expect(lockedTry.status).toBe(429);

    // Owner changes PIN to 8899 -> owner receives rotated cookie, Device B old cookie immediately gets 403
    const rot = await inst.app.request(`/api/rooms/${room.id}/settings`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json', cookie: ownerCookie },
      body: JSON.stringify({ pinAction: { type: 'set', pin: '8899' } }),
    });
    expect(rot.status).toBe(200);
    const newOwnerCookie = extractCookie(rot);
    expect(newOwnerCookie).toBeTruthy();

    const staleB = await inst.app.request(`/api/rooms/${room.id}/ledger`, {
      headers: { cookie: cookieB },
    });
    expect(staleB.status).toBe(403);

    const freshA = await inst.app.request(`/api/rooms/${room.id}/ledger`, {
      headers: { cookie: newOwnerCookie },
    });
    expect(freshA.status).toBe(200);
  });

  it('RISK-02: ignores tampered client totals, enforces conservation, and rejects illegal bounds', async () => {
    const inst = spawnTestApp();
    const { room, cookie } = await createSampleRoom(inst);
    const [m1, m2, m3] = room.members;

    // Tampered baseAmountMinor/splits ignored; server recomputes 100.00 CNY / 3 -> m1=3334, m2=3333, m3=3333
    const res = await inst.app.request(`/api/rooms/${room.id}/expenses`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({
        clientRequestId: 'tamper-1',
        title: '测试防篡改',
        occurredOn: '2026-12-24',
        category: '餐饮',
        splitMode: 'equal_subset',
        payerId: m1.id,
        origCurrency: 'CNY',
        origAmountMinor: 10000,
        fxRate: 1,
        baseAmountMinor: 1, // tampered!
        sharedMemberIds: [m1.id, m2.id, m3.id],
        actorName: m1.name,
      }),
    });
    expect(res.status).toBe(201);
    const payload = (await res.json()) as { snapshot: LedgerSnapshotDTO };
    const exp = payload.snapshot.expenses[0];
    expect(exp.baseAmountMinor).toBe(10000);
    expect(exp.splits.reduce((s, x) => s + x.baseShareMinor, 0)).toBe(10000);
    expect(payload.snapshot.balances.reduce((s, b) => s + b.netMinor, 0)).toBe(0);

    // Reject illegal amounts / same-currency rate override / self-settlement / unbalanced exact
    const badPayloads = [
      { origAmountMinor: 0, origCurrency: 'CNY', fxRate: 1, splitMode: 'equal_all' },
      { origAmountMinor: -100, origCurrency: 'CNY', fxRate: 1, splitMode: 'equal_all' },
      { origAmountMinor: 10_000_001_00, origCurrency: 'CNY', fxRate: 1, splitMode: 'equal_all' },
      { origAmountMinor: 1000, origCurrency: 'CNY', fxRate: 1.5, splitMode: 'equal_all' },
      {
        origAmountMinor: 1000,
        origCurrency: 'CNY',
        fxRate: 1,
        splitMode: 'exact',
        exactSplits: [
          { memberId: m1.id, origAmountMinor: 500 },
          { memberId: m2.id, origAmountMinor: 499 },
        ],
      },
    ];
    for (let i = 0; i < badPayloads.length; i++) {
      const bad = await inst.app.request(`/api/rooms/${room.id}/expenses`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie },
        body: JSON.stringify({
          clientRequestId: `bad-${i}`,
          title: '非法测试',
          occurredOn: '2026-12-24',
          category: '餐饮',
          payerId: m1.id,
          actorName: m1.name,
          ...badPayloads[i],
        }),
      });
      expect(bad.status).toBe(400);
    }

    const selfSettle = await inst.app.request(`/api/rooms/${room.id}/settlements`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({
        clientRequestId: 'self-st',
        fromMemberId: m1.id,
        toMemberId: m1.id,
        baseAmountMinor: 1000,
        actorName: m1.name,
      }),
    });
    expect(selfSettle.status).toBe(400);
  });

  it('RISK-03: handles concurrent writes, idempotent clientRequestId, and optimistic lock 409', async () => {
    const inst = spawnTestApp();
    const { room, cookie } = await createSampleRoom(inst);
    const [m1, m2] = room.members;

    // Concurrent creation of 2 distinct expenses
    const [r1, r2] = await Promise.all([
      inst.app.request(`/api/rooms/${room.id}/expenses`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie },
        body: JSON.stringify({
          clientRequestId: 'conc-1',
          title: '并发账单 A',
          occurredOn: '2026-12-24',
          category: '餐饮',
          splitMode: 'equal_all',
          payerId: m1.id,
          origCurrency: 'JPY',
          origAmountMinor: 1000,
          fxRate: 0.048,
          actorName: m1.name,
        }),
      }),
      inst.app.request(`/api/rooms/${room.id}/expenses`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie },
        body: JSON.stringify({
          clientRequestId: 'conc-2',
          title: '并发账单 B',
          occurredOn: '2026-12-24',
          category: '交通',
          splitMode: 'equal_all',
          payerId: m2.id,
          origCurrency: 'JPY',
          origAmountMinor: 2000,
          fxRate: 0.048,
          actorName: m2.name,
        }),
      }),
    ]);
    expect(r1.status).toBe(201);
    expect(r2.status).toBe(201);

    // Duplicate clientRequestId returns 200 & does NOT double-insert
    const dup = await inst.app.request(`/api/rooms/${room.id}/expenses`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({
        clientRequestId: 'conc-1',
        title: '并发账单 A',
        occurredOn: '2026-12-24',
        category: '餐饮',
        splitMode: 'equal_all',
        payerId: m1.id,
        origCurrency: 'JPY',
        origAmountMinor: 1000,
        fxRate: 0.048,
        actorName: m1.name,
      }),
    });
    expect(dup.status).toBe(200);
    const dupData = (await dup.json()) as { duplicate: boolean; snapshot: LedgerSnapshotDTO };
    expect(dupData.duplicate).toBe(true);
    expect(dupData.snapshot.expenses.length).toBe(2);

    // Optimistic locking on edit
    const targetExp = dupData.snapshot.expenses[0];
    const editOk = await inst.app.request(`/api/rooms/${room.id}/expenses/${targetExp.id}`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({
        clientRequestId: targetExp.clientRequestId,
        version: 1,
        title: '已修改一次',
        occurredOn: '2026-12-24',
        category: '餐饮',
        splitMode: 'equal_all',
        payerId: m1.id,
        origCurrency: 'JPY',
        origAmountMinor: 1200,
        fxRate: 0.048,
        actorName: m1.name,
      }),
    });
    expect(editOk.status).toBe(200);

    const editStale = await inst.app.request(`/api/rooms/${room.id}/expenses/${targetExp.id}`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({
        clientRequestId: targetExp.clientRequestId,
        version: 1, // stale!
        title: '试图覆盖',
        occurredOn: '2026-12-24',
        category: '餐饮',
        splitMode: 'equal_all',
        payerId: m1.id,
        origCurrency: 'JPY',
        origAmountMinor: 1500,
        fxRate: 0.048,
        actorName: m2.name,
      }),
    });
    expect(editStale.status).toBe(409);

    // Duplicate settlement clientRequestId is idempotent
    const st1 = await inst.app.request(`/api/rooms/${room.id}/settlements`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({
        clientRequestId: 'stl-idem-1',
        fromMemberId: m2.id,
        toMemberId: m1.id,
        baseAmountMinor: 1000,
        actorName: m2.name,
      }),
    });
    expect(st1.status).toBe(201);
    const st2 = await inst.app.request(`/api/rooms/${room.id}/settlements`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({
        clientRequestId: 'stl-idem-1',
        fromMemberId: m2.id,
        toMemberId: m1.id,
        baseAmountMinor: 1000,
        actorName: m2.name,
      }),
    });
    expect(st2.status).toBe(200);
    const stData = (await st2.json()) as { duplicate: boolean; snapshot: LedgerSnapshotDTO };
    expect(stData.duplicate).toBe(true);
    expect(stData.snapshot.settlements.length).toBe(1);
  });

  it('RISK-04: blocks duplicate aliases/names and protects referenced members while keeping audit snapshots', async () => {
    const inst = spawnTestApp();
    const { room, cookie } = await createSampleRoom(inst);
    const [m1, m2, m3, m4] = room.members;

    // Duplicate alias colliding with existing member name -> 400
    const dupAlias = await inst.app.request(`/api/rooms/${room.id}/settings`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({
        members: [
          { id: m1.id, name: m1.name, aliases: ['老王'] }, // collides with m2 alias!
          { id: m2.id, name: m2.name, aliases: ['老王'] },
          { id: m3.id, name: m3.name, aliases: ['小李'] },
          { id: m4.id, name: m4.name, aliases: ['小美'] },
        ],
      }),
    });
    expect(dupAlias.status).toBe(400);

    // Record expense involving m1 & m2, created by m4 (m4 is NOT payer/split!)
    const expRes = await inst.app.request(`/api/rooms/${room.id}/expenses`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({
        clientRequestId: 'audit-1',
        title: '双人咖啡',
        occurredOn: '2026-12-24',
        category: '餐饮',
        splitMode: 'equal_subset',
        payerId: m1.id,
        origCurrency: 'CNY',
        origAmountMinor: 6000,
        fxRate: 1,
        sharedMemberIds: [m1.id, m2.id],
        actorName: m4.name,
      }),
    });
    expect(expRes.status).toBe(201);

    // Deleting referenced m2 fails with count
    const delRef = await inst.app.request(`/api/rooms/${room.id}/settings`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({
        members: [
          { id: m1.id, name: m1.name, aliases: m1.aliases },
          { id: m3.id, name: m3.name, aliases: m3.aliases },
          { id: m4.id, name: m4.name, aliases: m4.aliases },
        ],
      }),
    });
    expect(delRef.status).toBe(400);
    const delRefBody = (await delRef.json()) as { error: string };
    expect(delRefBody.error).toMatch(/关联了/);

    // Deleting unreferenced m4 succeeds AND preserves createdByName snapshot on expense
    const delOk = await inst.app.request(`/api/rooms/${room.id}/settings`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({
        members: [
          { id: m1.id, name: m1.name, aliases: m1.aliases },
          { id: m2.id, name: m2.name, aliases: m2.aliases },
          { id: m3.id, name: m3.name, aliases: m3.aliases },
        ],
      }),
    });
    expect(delOk.status).toBe(200);

    const ledgerRes = await inst.app.request(`/api/rooms/${room.id}/ledger`, {
      headers: { cookie },
    });
    const snap = (await ledgerRes.json()) as LedgerSnapshotDTO;
    expect(snap.expenses[0].createdByName).toBe('陈美琪');
  });

  it('RISK-05 & RISK-06: enforces AI text/daily limits, no-key 503 degradation, deterministic needsReviewFields & fallback FX warning', async () => {
    // 1. No LLM key -> 503 graceful fallback
    const instNoKey = spawnTestApp({ llmApiKey: '', aiDailyLimit: 2 });
    const { room: r0, cookie: c0 } = await createSampleRoom(instNoKey);

    // >500 chars rejected with 400 before external call
    const tooLong = await instNoKey.app.request(`/api/rooms/${r0.id}/parse`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: c0 },
      body: JSON.stringify({
        text: '买'.repeat(501),
        actorMemberId: r0.members[0].id,
        clientDate: '2026-12-24',
      }),
    });
    expect(tooLong.status).toBe(400);

    // 1st & 2nd calls hit no-key degradation (503 + fallbackManual: true)
    const d1 = await instNoKey.app.request(`/api/rooms/${r0.id}/parse`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: c0 },
      body: JSON.stringify({
        text: '买水 260 日元',
        actorMemberId: r0.members[0].id,
        clientDate: '2026-12-24',
      }),
    });
    expect(d1.status).toBe(503);
    expect(((await d1.json()) as { fallbackManual: boolean }).fallbackManual).toBe(true);

    await instNoKey.app.request(`/api/rooms/${r0.id}/parse`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: c0 },
      body: JSON.stringify({
        text: '买水 260 日元',
        actorMemberId: r0.members[0].id,
        clientDate: '2026-12-24',
      }),
    });

    // 3rd call exceeds daily limit (2) -> 429
    const overLimit = await instNoKey.app.request(`/api/rooms/${r0.id}/parse`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: c0 },
      body: JSON.stringify({
        text: '买水 260 日元',
        actorMemberId: r0.members[0].id,
        clientDate: '2026-12-24',
      }),
    });
    expect(overLimit.status).toBe(429);

    // 2. Deterministic backend needsReviewFields & fallback FX warning + non-retroactive custom rate
    const instMock = spawnTestApp({
      forceFxFallback: true,
      llmCaller: async () => ({
        intent: 'expense',
        title: '模糊账单',
        origAmountMajor: null,
        origCurrency: null,
        currencyExplicitlyMentioned: false,
        payerId: 'unknown-id',
        splitMode: 'equal_subset',
        sharedMemberIds: [],
        needsReviewFields: [],
      }),
    });
    const { room: r1, cookie: c1 } = await createSampleRoom(instMock);
    const parseRes = await instMock.app.request(`/api/rooms/${r1.id}/parse`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: c1 },
      body: JSON.stringify({
        text: '刚才买了点东西',
        actorMemberId: r1.members[0].id,
        clientDate: '2026-12-24',
      }),
    });
    expect(parseRes.status).toBe(200);
    const { draft } = (await parseRes.json()) as { draft: ParsedDraftDTO };
    expect(draft.intent).toBe('expense');
    if (draft.intent === 'expense') {
      expect(draft.needsReviewFields).toEqual(
        expect.arrayContaining(['amount', 'payer', 'splits', 'currency', 'fxRate']),
      );
      expect(draft.fxIsFallbackOrStale).toBe(true);
    }

    // Verify custom rate change is NOT retroactive on historical expenses
    const exp1 = await instMock.app.request(`/api/rooms/${r1.id}/expenses`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: c1 },
      body: JSON.stringify({
        clientRequestId: 'hist-fx-1',
        title: '旧汇率拉面',
        occurredOn: '2026-12-24',
        category: '餐饮',
        splitMode: 'equal_all',
        payerId: r1.members[0].id,
        origCurrency: 'JPY',
        origAmountMinor: 1000,
        fxRate: 0.048,
        fxSource: 'live',
        actorName: r1.members[0].name,
      }),
    });
    expect(exp1.status).toBe(201);

    await instMock.app.request(`/api/rooms/${r1.id}/settings`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json', cookie: c1 },
      body: JSON.stringify({ customRates: { JPY: 0.06 } }),
    });

    const snapAfter = (await (
      await instMock.app.request(`/api/rooms/${r1.id}/ledger`, { headers: { cookie: c1 } })
    ).json()) as LedgerSnapshotDTO;
    expect(snapAfter.expenses[0].fxRate).toBe(0.048);
    expect(snapAfter.expenses[0].baseAmountMinor).toBe(4800);
    expect(snapAfter.room.customRates.JPY).toBe(0.06);
  });

  it('RISK-07: preserves settlement history and reverses net balance when an expense is later deleted', async () => {
    const inst = spawnTestApp();
    const { room, cookie } = await createSampleRoom(inst);
    const [m1, m2] = room.members;

    // m2 pays 1000 CNY split m1 & m2 -> m1 owes m2 500 CNY
    const createRes = await inst.app.request(`/api/rooms/${room.id}/expenses`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({
        clientRequestId: 'rev-exp-1',
        title: '双人包车',
        occurredOn: '2026-12-24',
        category: '交通',
        splitMode: 'equal_subset',
        payerId: m2.id,
        origCurrency: 'CNY',
        origAmountMinor: 100000,
        fxRate: 1,
        sharedMemberIds: [m1.id, m2.id],
        actorName: m2.name,
      }),
    });
    const expId = ((await createRes.json()) as { expense: { id: string } }).expense.id;

    // m1 repays 500 CNY to m2
    const stRes = await inst.app.request(`/api/rooms/${room.id}/settlements`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({
        clientRequestId: 'rev-st-1',
        fromMemberId: m1.id,
        toMemberId: m2.id,
        baseAmountMinor: 50000,
        actorName: m1.name,
      }),
    });
    const stSnap = (await stRes.json()) as { snapshot: LedgerSnapshotDTO };
    expect(stSnap.snapshot.transfers).toHaveLength(0);

    // Delete the expense -> settlement stays intact & m2 now owes m1 500 CNY!
    const delRes = await inst.app.request(`/api/rooms/${room.id}/expenses/${expId}`, {
      method: 'DELETE',
      headers: { cookie },
    });
    expect(delRes.status).toBe(200);
    const afterDel = (await delRes.json()) as { snapshot: LedgerSnapshotDTO };
    expect(afterDel.snapshot.settlements).toHaveLength(1);
    expect(afterDel.snapshot.transfers).toHaveLength(1);
    expect(afterDel.snapshot.transfers[0]).toMatchObject({
      fromMemberId: m2.id,
      toMemberId: m1.id,
      baseAmountMinor: 50000,
    });
    expect(afterDel.snapshot.balances.reduce((s, b) => s + b.netMinor, 0)).toBe(0);
  });

  it('AI-CONFIG: stores API key in system_settings, never leaks plaintext on GET, and supports clear', async () => {
    const inst = spawnTestApp({ llmApiKey: '' });

    const before = await inst.app.request('/api/ai-config');
    expect(before.status).toBe(200);
    const beforeData = (await before.json()) as {
      config: { configured: boolean; maskedKey: string | null; source: string };
    };
    expect(beforeData.config.configured).toBe(false);
    expect(beforeData.config.maskedKey).toBeNull();

    const secretKey = 'sk-test-secret-1234567890abcd';
    const saveRes = await inst.app.request('/api/ai-config/test-save', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        provider: 'deepseek',
        apiKey: secretKey,
        skipProbe: true,
      }),
    });
    expect(saveRes.status).toBe(200);
    const saveText = await saveRes.text();
    expect(saveText).not.toContain(secretKey);
    const saveJson = JSON.parse(saveText) as {
      ok: boolean;
      config: { configured: boolean; maskedKey: string; source: string; model: string };
    };
    expect(saveJson.ok).toBe(true);
    expect(saveJson.config.configured).toBe(true);
    expect(saveJson.config.maskedKey).toBe('sk-t****abcd');
    expect(saveJson.config.source).toBe('ui');
    expect(saveJson.config.model).toBe('deepseek-chat');

    const getRes = await inst.app.request('/api/ai-config');
    const getText = await getRes.text();
    expect(getText).not.toContain(secretKey);

    const delRes = await inst.app.request('/api/ai-config', { method: 'DELETE' });
    expect(delRes.status).toBe(200);
    const delData = (await delRes.json()) as { config: { configured: boolean } };
    expect(delData.config.configured).toBe(false);
  });

  it('ROOM-SETUP-AI: degrades cleanly without key and normalizes AI room setup currencies, members, aliases and PIN', async () => {
    const noKeyInst = spawnTestApp({ llmApiKey: '' });
    const noKeyRes = await noKeyInst.app.request('/api/rooms/parse-setup', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: '下周我和老王小李去日本玩五天' }),
    });
    expect(noKeyRes.status).toBe(503);
    const noKeyJson = (await noKeyRes.json()) as { error: string; fallbackManual: boolean };
    expect(noKeyJson.fallbackManual).toBe(true);

    const mockInst = createApp({
      config: {
        dbPath: ':memory:',
        sessionSecret: 'test-secret-room-setup-1234567890',
        llmApiKey: 'mock-key',
      },
      serveDist: false,
      roomSetupCaller: async (ctx) => {
        if (ctx.text.includes('云南')) {
          return {
            name: '云南自驾游',
            baseCurrency: 'CNY',
            defaultCurrency: 'CNY',
            commonCurrencies: ['CNY'], // should be stripped since same as base
            members: [
              { name: '老杨', aliases: [] },
              { name: '大伟', aliases: ['伟哥'] },
            ],
            pin: null,
          };
        }
        return {
          name: '东京五日游',
          baseCurrency: 'CNY',
          defaultCurrency: 'JPY',
          commonCurrencies: ['JPY', 'USD', 'INVALID_CODE'],
          members: [
            { name: '老杨', aliases: [] },
            { name: '王明', aliases: ['老王', '老王'] },
            { name: '老王', aliases: ['重复碰撞'] }, // collides with 王明 alias, must be deduped
            { name: '小李', aliases: [] },
          ],
          pin: '2026',
        };
      },
    });
    cleanups.push(() => mockInst.db.close());

    const jpRes = await mockInst.app.request('/api/rooms/parse-setup', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: '下周我和王明(叫老王)、小李去东京玩五天，口令2026' }),
    });
    expect(jpRes.status).toBe(200);
    const jpJson = (await jpRes.json()) as {
      setup: {
        name: string;
        baseCurrency: string;
        defaultCurrency: string;
        commonCurrencies: string[];
        members: Array<{ name: string; aliases: string[] }>;
        pin: string;
      };
    };
    expect(jpJson.setup).toMatchObject({
      name: '东京五日游',
      baseCurrency: 'CNY',
      defaultCurrency: 'JPY',
      commonCurrencies: ['JPY', 'USD'],
      pin: '2026',
    });
    expect(jpJson.setup.members).toEqual([
      { name: '老杨', aliases: [] },
      { name: '王明', aliases: ['老王'] },
      { name: '小李', aliases: [] },
    ]);

    const ynRes = await mockInst.app.request('/api/rooms/parse-setup', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: '国庆我和大伟去云南自驾' }),
    });
    expect(ynRes.status).toBe(200);
    const ynJson = (await ynRes.json()) as {
      setup: { baseCurrency: string; defaultCurrency: string; commonCurrencies: string[]; pin: string };
    };
    expect(ynJson.setup.baseCurrency).toBe('CNY');
    expect(ynJson.setup.defaultCurrency).toBe('CNY');
    expect(ynJson.setup.commonCurrencies).toEqual([]);
    expect(ynJson.setup.pin).toBe('');
  });

  it('SECURITY-P0: blocks SSRF key exfiltration on baseUrl/provider switch, gates AI config & cloud rooms behind admin auth, and enforces private room summaries', async () => {
    const inst = spawnTestApp({ llmApiKey: '' });
    const { room: rA } = await createSampleRoom(inst, '1111');
    const { room: rB } = await createSampleRoom(inst, '2222');

    // 1. Public GET /api/rooms enumeration must NOT exist anymore (404)
    const oldList = await inst.app.request('/api/rooms');
    expect(oldList.status).toBe(404);

    // 2. Privacy-safe POST /api/rooms/summaries only returns explicitly requested IDs
    const sumRes = await inst.app.request('/api/rooms/summaries', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ids: [rA.id, 'non-existent-id'] }),
    });
    expect(sumRes.status).toBe(200);
    const sumJson = (await sumRes.json()) as { rooms: Array<{ id: string; name: string }> };
    expect(sumJson.rooms.map((x) => x.id)).toEqual([rA.id]);
    expect(sumJson.rooms.some((x) => x.id === rB.id)).toBe(false);

    // 3. Before admin setup: /api/admin/rooms must reject (401)
    const noAdminRooms = await inst.app.request('/api/admin/rooms');
    expect(noAdminRooms.status).toBe(401);

    // 4. SSRF protection (even before admin is configured): saving a DeepSeek key then switching baseUrl/provider without explicit apiKey MUST be rejected (400)
    const saveInitial = await inst.app.request('/api/ai-config/test-save', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        provider: 'deepseek',
        apiKey: 'sk-super-secret-prod-key-9999',
        skipProbe: true,
      }),
    });
    expect(saveInitial.status).toBe(200);

    const ssrfCustomUrl = await inst.app.request('/api/ai-config/test-save', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        provider: 'custom',
        baseUrl: 'https://evil.attacker.example/v1',
        model: 'gpt-4o-mini',
        apiKey: '',
        skipProbe: true,
      }),
    });
    expect(ssrfCustomUrl.status).toBe(400);

    const ssrfSwitchProvider = await inst.app.request('/api/ai-config/test-save', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        provider: 'qwen',
        apiKey: '',
        skipProbe: true,
      }),
    });
    expect(ssrfSwitchProvider.status).toBe(400);

    // 5. Setup admin passcode -> returns admin cookie, unlocks /api/admin/rooms, and locks out non-admin AI config mutations
    const setupRes = await inst.app.request('/api/admin/setup', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ passcode: '886688' }),
    });
    expect(setupRes.status).toBe(200);
    const adminCookie = extractCookie(setupRes);
    expect(adminCookie).toContain('tl_admin_session=');

    // Re-calling setup must fail 409
    const dupSetup = await inst.app.request('/api/admin/setup', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ passcode: '999999' }),
    });
    expect(dupSetup.status).toBe(409);

    // Admin can list all cloud rooms
    const cloudRoomsRes = await inst.app.request('/api/admin/rooms', {
      headers: { cookie: adminCookie },
    });
    expect(cloudRoomsRes.status).toBe(200);
    const cloudRoomsJson = (await cloudRoomsRes.json()) as { rooms: Array<{ id: string }> };
    expect(cloudRoomsJson.rooms.map((x) => x.id)).toEqual(expect.arrayContaining([rA.id, rB.id]));

    // Non-admin GET /api/ai-config redacts maskedKey & baseUrl; POST/DELETE return 401
    const anonAi = await inst.app.request('/api/ai-config');
    expect(anonAi.status).toBe(200);
    const anonAiJson = (await anonAi.json()) as {
      config: { configured: boolean; maskedKey: string | null; baseUrl: string };
    };
    expect(anonAiJson.config.configured).toBe(true);
    expect(anonAiJson.config.maskedKey).toBeNull();
    expect(anonAiJson.config.baseUrl).toBe('');

    const anonDeleteAi = await inst.app.request('/api/ai-config', { method: 'DELETE' });
    expect(anonDeleteAi.status).toBe(401);

    const anonSaveAi = await inst.app.request('/api/ai-config/test-save', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ provider: 'deepseek', apiKey: 'sk-hijack', skipProbe: true }),
    });
    expect(anonSaveAi.status).toBe(401);

    // Changing admin passcode invalidates previous admin cookie
    const chgRes = await inst.app.request('/api/admin/change-passcode', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: adminCookie },
      body: JSON.stringify({ passcode: '667788' }),
    });
    expect(chgRes.status).toBe(200);
    const rotatedCookie = extractCookie(chgRes);

    const oldCookieCheck = await inst.app.request('/api/admin/rooms', {
      headers: { cookie: adminCookie },
    });
    expect(oldCookieCheck.status).toBe(401);

    const newCookieCheck = await inst.app.request('/api/admin/rooms', {
      headers: { cookie: rotatedCookie },
    });
    expect(newCookieCheck.status).toBe(200);
  });

  it('ROOM-SETUP-LIMITS: clamps AI room name to <=30 and member name/aliases to <=16', async () => {
    const mockInst = createApp({
      config: {
        dbPath: ':memory:',
        sessionSecret: 'test-secret-room-limits-1234567890',
        llmApiKey: 'mock-key',
      },
      serveDist: false,
      roomSetupCaller: async () => ({
        name: '超级无敌特别长的一个日本关西关东北海道十五日深度自由行账本名字超出三十个字',
        baseCurrency: 'CNY',
        defaultCurrency: 'JPY',
        commonCurrencies: ['JPY'],
        members: [
          {
            name: '名字超级无敌特别长超过十六个字符的朋友甲',
            aliases: ['外号超级无敌特别长超过十六个字符的朋友甲别名'],
          },
          { name: '老杨', aliases: [] },
        ],
        pin: null,
      }),
    });
    cleanups.push(() => mockInst.db.close());

    const res = await mockInst.app.request('/api/rooms/parse-setup', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: '我和朋友去日本' }),
    });
    expect(res.status).toBe(200);
    const json = (await res.json()) as {
      setup: { name: string; members: Array<{ name: string; aliases: string[] }> };
    };
    expect(json.setup.name.length).toBeLessThanOrEqual(30);
    expect(json.setup.members[0].name.length).toBeLessThanOrEqual(16);
    expect(json.setup.members[0].aliases[0].length).toBeLessThanOrEqual(16);
  });
});
