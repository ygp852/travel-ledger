import fs from 'node:fs';
import path from 'node:path';
import { createDatabase } from '../../server/db.js';
import { loadServerConfig } from '../../server/env.js';
import { FxService } from '../../server/fx.js';
import {
  createDeepSeekCaller,
  normalizeParsedDraft,
  resolveEffectiveAiConfig,
} from '../../server/llm.js';
import type { MemberDTO, ParsedDraftDTO } from '../../shared/schema.js';

interface BenchmarkCase {
  id: string;
  actorMemberId: string;
  text: string;
  expected: {
    intent: 'expense' | 'settlement';
    occurredOn?: string;
    origAmountMinor?: number;
    origCurrency?: string;
    payerId?: string;
    splitMode?: string;
    sharedMemberIds?: string[];
    extraItems?: Array<{ memberId: string; origAmountMinor: number }>;
    exactSplits?: Array<{ memberId: string; origAmountMinor: number }>;
    beneficiaryId?: string;
    fromMemberId?: string;
    toMemberId?: string;
    baseAmountMinor?: number;
  };
}

interface BenchmarkFile {
  clientDate: string;
  room: {
    baseCurrency: string;
    defaultCurrency: string;
    commonCurrencies: string[];
    members: MemberDTO[];
  };
  cases: BenchmarkCase[];
}

function sameIdSet(a: string[], b: string[]): boolean {
  const sa = [...new Set(a)].sort();
  const sb = [...new Set(b)].sort();
  return sa.length === sb.length && sa.every((v, i) => v === sb[i]);
}

function sameMemberAmounts(
  a: Array<{ memberId: string; origAmountMinor: number }>,
  b: Array<{ memberId: string; origAmountMinor: number }>,
): boolean {
  if (a.length !== b.length) return false;
  const mapA = new Map(a.map((x) => [x.memberId, x.origAmountMinor]));
  return b.every((x) => mapA.get(x.memberId) === x.origAmountMinor);
}

function evaluateCase(tc: BenchmarkCase, actual: ParsedDraftDTO): { ok: boolean; diffs: string[] } {
  const diffs: string[] = [];
  const exp = tc.expected;
  if (actual.intent !== exp.intent) {
    return { ok: false, diffs: [`intent expected=${exp.intent} actual=${actual.intent}`] };
  }
  if (actual.intent === 'settlement') {
    if (exp.fromMemberId && actual.fromMemberId !== exp.fromMemberId)
      diffs.push(`fromMemberId expected=${exp.fromMemberId} actual=${actual.fromMemberId}`);
    if (exp.toMemberId && actual.toMemberId !== exp.toMemberId)
      diffs.push(`toMemberId expected=${exp.toMemberId} actual=${actual.toMemberId}`);
    if (exp.baseAmountMinor && actual.baseAmountMinor !== exp.baseAmountMinor)
      diffs.push(`baseAmountMinor expected=${exp.baseAmountMinor} actual=${actual.baseAmountMinor}`);
    return { ok: diffs.length === 0, diffs };
  }

  if (exp.origAmountMinor !== undefined && actual.origAmountMinor !== exp.origAmountMinor)
    diffs.push(`amount expected=${exp.origAmountMinor} actual=${actual.origAmountMinor}`);
  if (exp.origCurrency && actual.origCurrency !== exp.origCurrency)
    diffs.push(`currency expected=${exp.origCurrency} actual=${actual.origCurrency}`);
  if (exp.payerId && actual.payerId !== exp.payerId)
    diffs.push(`payer expected=${exp.payerId} actual=${actual.payerId}`);
  if (exp.splitMode && actual.splitMode !== exp.splitMode)
    diffs.push(`splitMode expected=${exp.splitMode} actual=${actual.splitMode}`);
  if (exp.occurredOn && actual.occurredOn !== exp.occurredOn)
    diffs.push(`occurredOn expected=${exp.occurredOn} actual=${actual.occurredOn}`);
  if (exp.sharedMemberIds && !sameIdSet(actual.sharedMemberIds, exp.sharedMemberIds))
    diffs.push(`shared expected=${exp.sharedMemberIds.join(',')} actual=${actual.sharedMemberIds.join(',')}`);
  if (exp.extraItems && !sameMemberAmounts(actual.extraItems, exp.extraItems))
    diffs.push(`extraItems mismatch`);
  if (exp.exactSplits && !sameMemberAmounts(actual.exactSplits, exp.exactSplits))
    diffs.push(`exactSplits mismatch`);
  if (exp.beneficiaryId && actual.beneficiaryId !== exp.beneficiaryId)
    diffs.push(`beneficiary expected=${exp.beneficiaryId} actual=${actual.beneficiaryId}`);

  return { ok: diffs.length === 0, diffs };
}

async function main() {
  const config = loadServerConfig();
  const dbPath = fs.existsSync(config.dbPath) ? config.dbPath : ':memory:';
  const liveDb = createDatabase(dbPath);
  const eff = resolveEffectiveAiConfig(liveDb.sqlite, config);
  if (!eff.apiKey) {
    liveDb.close();
    console.error('[BLOCKED] RULE-12 真实 DeepSeek 15 句口语基准测试需要配置 API Key（环境变量 LLM_API_KEY 或在软件「AI 设置」中保存，严禁 Mock 替代）。');
    console.error('解锁命令：LLM_API_KEY=sk-xxx npm run test:benchmark');
    process.exit(2);
  }

  const fixturePath = path.resolve(process.cwd(), 'tests/fixtures/voice_benchmark_15.json');
  const fixture = JSON.parse(fs.readFileSync(fixturePath, 'utf-8')) as BenchmarkFile;
  const fxService = new FxService(liveDb.sqlite, undefined, true);
  const fxState = await fxService.getRatesState(fixture.room.baseCurrency);
  const caller = createDeepSeekCaller(config, liveDb.sqlite);

  let passed = 0;
  let totalLatencyMs = 0;

  for (const tc of fixture.cases) {
    const t0 = Date.now();
    try {
      const ctx = {
        text: tc.text,
        actorMemberId: tc.actorMemberId,
        clientDate: fixture.clientDate,
        baseCurrency: fixture.room.baseCurrency,
        defaultCurrency: fixture.room.defaultCurrency,
        commonCurrencies: fixture.room.commonCurrencies,
        members: fixture.room.members,
        customRates: {},
        fxState,
      };
      const raw = await caller(ctx);
      const draft = normalizeParsedDraft(raw, ctx, fxService);
      const ms = Date.now() - t0;
      totalLatencyMs += ms;
      const res = evaluateCase(tc, draft);
      if (res.ok) {
        passed += 1;
        console.log(`[PASS] ${tc.id} (${ms}ms)`);
      } else {
        console.log(`[FAIL] ${tc.id} (${ms}ms): ${res.diffs.join('; ')}`);
      }
    } catch (err) {
      const ms = Date.now() - t0;
      totalLatencyMs += ms;
      console.log(`[ERR ] ${tc.id} (${ms}ms): ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  liveDb.close();
  const rate = Math.round((passed / fixture.cases.length) * 1000) / 10;
  const avgMs = Math.round(totalLatencyMs / fixture.cases.length);
  console.log(`\nRULE-12 汇总: ${passed}/${fixture.cases.length} (${rate}%) | 平均模型耗时: ${avgMs}ms`);

  if (passed < 12) {
    process.exit(1);
  }
}

main();
