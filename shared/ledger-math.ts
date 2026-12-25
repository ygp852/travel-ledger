import {
  formatMinorAmount,
  getCurrencyDecimals,
  normalizeCurrencyCode,
  pow10,
} from './currencies.js';
import type {
  ExpenseCategory,
  ExpenseDTO,
  ExpenseSplitDTO,
  MemberBalanceDTO,
  MemberDTO,
  SettlementDTO,
  SplitMode,
  SuggestedTransferDTO,
} from './schema.js';
import { EXPENSE_CATEGORIES } from './schema.js';

export const MAX_MAJOR_AMOUNT = 10_000_000;
const RATE_SCALE = 1_000_000n;

export class LedgerMathError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'LedgerMathError';
  }
}

/** Parse positive FX rate into exact 6-decimal fixed-point micro units */
export function rateToMicros(rate: number): bigint {
  if (!Number.isFinite(rate) || rate <= 0) {
    throw new LedgerMathError('汇率必须大于 0');
  }
  const scaled = Math.floor(rate * 1_000_000 + 0.5 + 1e-9);
  if (scaled <= 0) {
    throw new LedgerMathError('汇率过小，无法精确折算');
  }
  return BigInt(scaled);
}

export function microsToRate(micros: bigint): number {
  return Number(micros) / 1_000_000;
}

/**
 * Exact BigInt Half-Up conversion from original currency minor units to base currency minor units.
 * Avoids floating-point rounding drift completely.
 */
export function convertMinorHalfUp(
  origMinor: number,
  origCurrency: string,
  baseCurrency: string,
  rateMicros: bigint,
): number {
  if (!Number.isInteger(origMinor) || origMinor < 0) {
    throw new LedgerMathError('原币金额须为非负整数最小单位');
  }
  const normOrig = normalizeCurrencyCode(origCurrency);
  const normBase = normalizeCurrencyCode(baseCurrency);
  if (normOrig === normBase) {
    if (rateMicros !== RATE_SCALE) {
      throw new LedgerMathError('原币与本位币相同时汇率必须锁死为 1.000000');
    }
    return origMinor;
  }
  const dOrig = getCurrencyDecimals(normOrig);
  const dBase = getCurrencyDecimals(normBase);
  const num = BigInt(origMinor) * rateMicros * BigInt(pow10(dBase));
  const den = BigInt(pow10(dOrig)) * RATE_SCALE;
  // Exact Half-Up: floor((num * 2 + den) / (2 * den))
  const rounded = (num * 2n + den) / (2n * den);
  return Number(rounded);
}

export interface AllocationInput {
  splitMode: SplitMode;
  payerId: string;
  origCurrency: string;
  baseCurrency: string;
  origAmountMinor: number;
  fxRate: number;
  sharedMemberIds?: string[];
  extraItems?: Array<{ memberId: string; origAmountMinor: number }>;
  exactSplits?: Array<{ memberId: string; origAmountMinor: number }>;
  beneficiaryId?: string | null;
}

export interface AllocationResult {
  fxRate: number;
  baseAmountMinor: number;
  splits: ExpenseSplitDTO[];
}

/**
 * Deterministic allocation order for residual 1-minor adjustments (RULE-01):
 * Payer goes first (if included in participants), then remaining participants in room sortOrder.
 */
function buildResidualOrder(
  participantIds: string[],
  payerId: string,
  memberOrderMap: Map<string, number>,
): string[] {
  const unique = Array.from(new Set(participantIds));
  unique.sort((a, b) => (memberOrderMap.get(a) ?? 9999) - (memberOrderMap.get(b) ?? 9999));
  const payerIdx = unique.indexOf(payerId);
  if (payerIdx > 0) {
    unique.splice(payerIdx, 1);
    unique.unshift(payerId);
  }
  return unique;
}

export function validateAmountBounds(minor: number, currencyCode: string, label: string): void {
  if (!Number.isInteger(minor) || minor <= 0) {
    throw new LedgerMathError(`${label}必须大于 0`);
  }
  const maxMinor = MAX_MAJOR_AMOUNT * pow10(getCurrencyDecimals(currencyCode));
  if (minor > maxMinor) {
    throw new LedgerMathError(`${label}不能超过 ${MAX_MAJOR_AMOUNT.toLocaleString('en-US')}`);
  }
}

/**
 * 100% deterministic server/client shared expense calculation engine (RULE-01, RULE-02, RULE-04).
 */
export function computeExpenseAllocation(
  input: AllocationInput,
  membersOrdered: readonly MemberDTO[],
): AllocationResult {
  const origCurrency = normalizeCurrencyCode(input.origCurrency);
  const baseCurrency = normalizeCurrencyCode(input.baseCurrency);

  validateAmountBounds(input.origAmountMinor, origCurrency, '消费金额');

  const memberIds = new Set(membersOrdered.map((m) => m.id));
  const memberOrderMap = new Map(membersOrdered.map((m, idx) => [m.id, m.sortOrder ?? idx]));

  if (!memberIds.has(input.payerId)) {
    throw new LedgerMathError('付款人不在当前房间成员名单内');
  }

  let rateMicros = rateToMicros(input.fxRate);
  if (origCurrency === baseCurrency) {
    if (Math.abs(input.fxRate - 1) > 1e-6) {
      throw new LedgerMathError('原币与本位币相同时汇率锁死为 1，不可修改');
    }
    rateMicros = RATE_SCALE;
  }

  const baseAmountMinor = convertMinorHalfUp(
    input.origAmountMinor,
    origCurrency,
    baseCurrency,
    rateMicros,
  );
  if (baseAmountMinor <= 0) {
    throw new LedgerMathError('折算后本位币金额不足 1 分，请核对金额与汇率');
  }
  validateAmountBounds(baseAmountMinor, baseCurrency, '折算本位币金额');

  // Step 1: Compute per-participant original-currency minor shares
  const origShares = new Map<string, number>();
  const extraMap = new Map<string, number>();

  switch (input.splitMode) {
    case 'personal_self': {
      origShares.set(input.payerId, input.origAmountMinor);
      break;
    }

    case 'personal_for_other': {
      const target = input.beneficiaryId ?? input.sharedMemberIds?.[0] ?? null;
      if (!target || !memberIds.has(target)) {
        throw new LedgerMathError('代付定向独享必须指定 1 位有效受益成员');
      }
      if (target === input.payerId) {
        throw new LedgerMathError('代付定向独享的受益人不能与付款人相同，请改选“自付纯个人”');
      }
      origShares.set(target, input.origAmountMinor);
      break;
    }

    case 'equal_all':
    case 'equal_subset': {
      const rawTargets =
        input.splitMode === 'equal_all'
          ? membersOrdered.map((m) => m.id)
          : Array.from(new Set(input.sharedMemberIds ?? []));
      if (rawTargets.length === 0) {
        throw new LedgerMathError('至少选择 1 位参与分摊成员');
      }
      for (const id of rawTargets) {
        if (!memberIds.has(id)) {
          throw new LedgerMathError('分摊名单包含不存在的成员');
        }
      }
      const order = buildResidualOrder(rawTargets, input.payerId, memberOrderMap);
      const baseEach = Math.floor(input.origAmountMinor / order.length);
      const rem = input.origAmountMinor - baseEach * order.length;
      order.forEach((id, idx) => {
        origShares.set(id, baseEach + (idx < rem ? 1 : 0));
      });
      break;
    }

    case 'mixed': {
      const extras = input.extraItems ?? [];
      if (extras.length === 0) {
        throw new LedgerMathError('定向加项模式至少需要 1 条加项明细');
      }
      let extraTotal = 0;
      for (const ex of extras) {
        if (!memberIds.has(ex.memberId)) {
          throw new LedgerMathError('定向加项包含不存在的成员');
        }
        if (!Number.isInteger(ex.origAmountMinor) || ex.origAmountMinor <= 0) {
          throw new LedgerMathError('定向加项金额必须大于 0');
        }
        extraTotal += ex.origAmountMinor;
        extraMap.set(ex.memberId, (extraMap.get(ex.memberId) ?? 0) + ex.origAmountMinor);
      }
      if (extraTotal >= input.origAmountMinor) {
        throw new LedgerMathError('定向加项之和必须小于账单总额，否则请改选不等额精确分摊');
      }
      const sharedTargets = Array.from(
        new Set(
          input.sharedMemberIds && input.sharedMemberIds.length > 0
            ? input.sharedMemberIds
            : membersOrdered.map((m) => m.id),
        ),
      );
      for (const id of sharedTargets) {
        if (!memberIds.has(id)) {
          throw new LedgerMathError('余数均分名单包含不存在的成员');
        }
      }
      const remPool = input.origAmountMinor - extraTotal;
      const order = buildResidualOrder(sharedTargets, input.payerId, memberOrderMap);
      const baseEach = Math.floor(remPool / order.length);
      const rem = remPool - baseEach * order.length;

      // Seed extra-only members first
      for (const [mId, exAmt] of extraMap.entries()) {
        origShares.set(mId, exAmt);
      }
      order.forEach((id, idx) => {
        const share = baseEach + (idx < rem ? 1 : 0);
        origShares.set(id, (origShares.get(id) ?? 0) + share);
      });
      break;
    }

    case 'exact': {
      const exactList = input.exactSplits ?? [];
      if (exactList.length === 0) {
        throw new LedgerMathError('不等额分摊至少需要 1 位参与成员');
      }
      let sum = 0;
      for (const item of exactList) {
        if (!memberIds.has(item.memberId)) {
          throw new LedgerMathError('不等额分摊包含不存在的成员');
        }
        if (!Number.isInteger(item.origAmountMinor) || item.origAmountMinor < 0) {
          throw new LedgerMathError('分摊金额不能为负数');
        }
        if (origShares.has(item.memberId)) {
          throw new LedgerMathError('不等额分摊存在重复成员');
        }
        origShares.set(item.memberId, item.origAmountMinor);
        sum += item.origAmountMinor;
      }
      const diff = input.origAmountMinor - sum;
      if (diff !== 0) {
        const diffLabel = formatMinorAmount(Math.abs(diff), origCurrency, { withCode: true });
        throw new LedgerMathError(
          diff > 0 ? `还差 ${diffLabel} 未分配` : `超出 ${diffLabel}`,
        );
      }
      break;
    }
  }

  // Step 2: Convert each participant's orig share to base minor (Half-Up) & balance +/- residual
  const participantIds = Array.from(origShares.keys());
  const baseShares = new Map<string, number>();
  let sumBase = 0;
  for (const mId of participantIds) {
    const origMinor = origShares.get(mId) ?? 0;
    const baseMinor = convertMinorHalfUp(origMinor, origCurrency, baseCurrency, rateMicros);
    baseShares.set(mId, baseMinor);
    sumBase += baseMinor;
  }

  let delta = baseAmountMinor - sumBase;
  if (delta !== 0) {
    const adjustOrder = buildResidualOrder(participantIds, input.payerId, memberOrderMap);
    const step = delta > 0 ? 1 : -1;
    let remaining = Math.abs(delta);
    let guard = 0;
    while (remaining > 0 && guard < 10_000) {
      let progressed = false;
      for (const mId of adjustOrder) {
        if (remaining === 0) break;
        const cur = baseShares.get(mId) ?? 0;
        if (step < 0 && cur <= 0) continue;
        baseShares.set(mId, cur + step);
        remaining -= 1;
        progressed = true;
      }
      if (!progressed) break;
      guard += 1;
    }
  }

  // Output splits ordered cleanly by room member sortOrder
  const sortedParticipants = [...participantIds].sort(
    (a, b) => (memberOrderMap.get(a) ?? 9999) - (memberOrderMap.get(b) ?? 9999),
  );

  const splits: ExpenseSplitDTO[] = sortedParticipants.map((memberId) => ({
    memberId,
    origShareMinor: origShares.get(memberId) ?? 0,
    baseShareMinor: baseShares.get(memberId) ?? 0,
    extraOrigMinor: extraMap.get(memberId) ?? 0,
  }));

  return {
    fxRate: microsToRate(rateMicros),
    baseAmountMinor,
    splits,
  };
}

/**
 * Deterministic AA balance & greedy Min-Cash-Flow debt simplification (RULE-03, RULE-06).
 * Strictly excludes `personal_self` from AA totals & balances.
 */
export function computeSettlementSummary(
  membersOrdered: readonly MemberDTO[],
  expenses: readonly ExpenseDTO[],
  settlements: readonly SettlementDTO[],
): { balances: MemberBalanceDTO[]; transfers: SuggestedTransferDTO[] } {
  const sortedMembers = [...membersOrdered].sort((a, b) => a.sortOrder - b.sortOrder);
  const orderMap = new Map(sortedMembers.map((m, idx) => [m.id, idx]));
  const nameMap = new Map(sortedMembers.map((m) => [m.id, m.name]));

  const acc = new Map<
    string,
    {
      paidMinor: number;
      owedMinor: number;
      sentRepayMinor: number;
      receivedRepayMinor: number;
    }
  >();

  for (const m of sortedMembers) {
    acc.set(m.id, { paidMinor: 0, owedMinor: 0, sentRepayMinor: 0, receivedRepayMinor: 0 });
  }

  for (const exp of expenses) {
    // RULE-03: personal_self is permanently excluded from AA paid/owed/net
    if (exp.splitMode === 'personal_self') continue;
    const payerEntry = acc.get(exp.payerId);
    if (payerEntry) {
      payerEntry.paidMinor += exp.baseAmountMinor;
    }
    for (const sp of exp.splits) {
      const spEntry = acc.get(sp.memberId);
      if (spEntry) {
        spEntry.owedMinor += sp.baseShareMinor;
      }
    }
  }

  for (const st of settlements) {
    const fromEntry = acc.get(st.fromMemberId);
    const toEntry = acc.get(st.toMemberId);
    if (fromEntry) fromEntry.sentRepayMinor += st.baseAmountMinor;
    if (toEntry) toEntry.receivedRepayMinor += st.baseAmountMinor;
  }

  const balances: MemberBalanceDTO[] = sortedMembers.map((m) => {
    const entry = acc.get(m.id)!;
    const netMinor =
      entry.paidMinor - entry.owedMinor + entry.sentRepayMinor - entry.receivedRepayMinor;
    return {
      memberId: m.id,
      memberName: m.name,
      paidMinor: entry.paidMinor,
      owedMinor: entry.owedMinor,
      sentRepayMinor: entry.sentRepayMinor,
      receivedRepayMinor: entry.receivedRepayMinor,
      netMinor,
    };
  });

  // Greedy Min-Cash-Flow with deterministic tie-breaking (amount DESC, sortOrder ASC)
  const creditors = balances
    .filter((b) => b.netMinor > 0)
    .map((b) => ({ memberId: b.memberId, amount: b.netMinor }));
  const debtors = balances
    .filter((b) => b.netMinor < 0)
    .map((b) => ({ memberId: b.memberId, amount: -b.netMinor }));

  const sortQueue = (arr: Array<{ memberId: string; amount: number }>) => {
    arr.sort((a, b) => {
      if (b.amount !== a.amount) return b.amount - a.amount;
      return (orderMap.get(a.memberId) ?? 9999) - (orderMap.get(b.memberId) ?? 9999);
    });
  };

  const transfers: SuggestedTransferDTO[] = [];
  while (creditors.length > 0 && debtors.length > 0) {
    sortQueue(creditors);
    sortQueue(debtors);
    const cred = creditors[0];
    const debt = debtors[0];
    const pay = Math.min(cred.amount, debt.amount);
    if (pay > 0) {
      transfers.push({
        fromMemberId: debt.memberId,
        fromMemberName: nameMap.get(debt.memberId) ?? debt.memberId,
        toMemberId: cred.memberId,
        toMemberName: nameMap.get(cred.memberId) ?? cred.memberId,
        baseAmountMinor: pay,
      });
    }
    cred.amount -= pay;
    debt.amount -= pay;
    if (cred.amount === 0) creditors.shift();
    if (debt.amount === 0) debtors.shift();
  }

  return { balances, transfers };
}

export interface AnalyticsResult {
  totalMinor: number;
  byCategory: Array<{
    category: ExpenseCategory;
    amountMinor: number;
    percent: number;
  }>;
  byDate: Array<{
    date: string;
    amountMinor: number;
  }>;
}

/**
 * Dual-view analytics engine (F05, RULE-03).
 * Settlements are never passed here and permanently excluded.
 */
export function computeAnalytics(
  expenses: readonly ExpenseDTO[],
  view: 'personal' | 'team',
  targetMemberId: string | null,
  includePersonalInTeam: boolean,
): AnalyticsResult {
  const catMap = new Map<ExpenseCategory, number>(EXPENSE_CATEGORIES.map((c) => [c, 0]));
  const dateMap = new Map<string, number>();
  let totalMinor = 0;

  for (const exp of expenses) {
    let contrib = 0;
    if (view === 'personal') {
      if (!targetMemberId) continue;
      const sp = exp.splits.find((s) => s.memberId === targetMemberId);
      contrib = sp ? sp.baseShareMinor : 0;
    } else {
      const isPersonalMode =
        exp.splitMode === 'personal_self' || exp.splitMode === 'personal_for_other';
      if (isPersonalMode && !includePersonalInTeam) continue;
      contrib = exp.baseAmountMinor;
    }

    if (contrib <= 0) continue;
    totalMinor += contrib;
    catMap.set(exp.category, (catMap.get(exp.category) ?? 0) + contrib);
    dateMap.set(exp.occurredOn, (dateMap.get(exp.occurredOn) ?? 0) + contrib);
  }

  const byCategory = Array.from(catMap.entries())
    .filter(([, amt]) => amt > 0)
    .sort((a, b) => b[1] - a[1])
    .map(([category, amountMinor]) => ({
      category,
      amountMinor,
      percent: totalMinor > 0 ? Math.round((amountMinor / totalMinor) * 1000) / 10 : 0,
    }));

  const byDate = Array.from(dateMap.entries())
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([date, amountMinor]) => ({ date, amountMinor }));

  return { totalMinor, byCategory, byDate };
}
