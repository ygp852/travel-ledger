import { describe, expect, it } from 'vitest';
import {
  BUILTIN_CURRENCIES,
  formatMinorAmount,
  getCurrencyDecimals,
  getStaticFallbackRate,
  majorToMinor,
} from '../../shared/currencies.js';
import {
  LedgerMathError,
  computeAnalytics,
  computeExpenseAllocation,
  computeSettlementSummary,
  convertMinorHalfUp,
  rateToMicros,
} from '../../shared/ledger-math.js';
import type { ExpenseDTO, MemberDTO, SettlementDTO } from '../../shared/schema.js';

const MEMBERS: MemberDTO[] = [
  { id: 'm1', name: '林屿', aliases: ['我'], sortOrder: 0 },
  { id: 'm2', name: '王明', aliases: ['老王'], sortOrder: 1 },
  { id: 'm3', name: '周小李', aliases: ['小李'], sortOrder: 2 },
  { id: 'm4', name: '陈美琪', aliases: ['小美'], sortOrder: 3 },
];

describe('shared/currencies & Half-Up conversion', () => {
  it('supports all built-in travel currencies with correct ISO minor decimals', () => {
    expect(BUILTIN_CURRENCIES.length).toBeGreaterThanOrEqual(16);
    expect(getCurrencyDecimals('JPY')).toBe(0);
    expect(getCurrencyDecimals('KRW')).toBe(0);
    expect(getCurrencyDecimals('VND')).toBe(0);
    expect(getCurrencyDecimals('CNY')).toBe(2);
    expect(getCurrencyDecimals('USD')).toBe(2);
    expect(getCurrencyDecimals('TWD')).toBe(2);
    expect(getCurrencyDecimals('AED')).toBe(2);
    expect(getStaticFallbackRate('JPY', 'CNY')).toBeGreaterThan(0);
    expect(getStaticFallbackRate('CNY', 'CNY')).toBe(1);
  });

  it('applies exact BigInt Half-Up rounding without float drift', () => {
    // 8600 JPY * 0.048 = 412.80 CNY = 41280 fen
    expect(convertMinorHalfUp(8600, 'JPY', 'CNY', rateToMicros(0.048))).toBe(41280);
    // 1 JPY * 0.045 = 0.045 CNY -> Half-Up = 5 fen
    expect(convertMinorHalfUp(1, 'JPY', 'CNY', rateToMicros(0.045))).toBe(5);
    // 1 JPY * 0.044 = 0.044 CNY -> Half-Up = 4 fen
    expect(convertMinorHalfUp(1, 'JPY', 'CNY', rateToMicros(0.044))).toBe(4);
    expect(formatMinorAmount(41280, 'CNY')).toBe('¥412.80');
    expect(formatMinorAmount(8600, 'JPY', { withCode: true })).toBe('8,600 JPY');
  });
});

describe('computeExpenseAllocation (RULE-01, RULE-02, RULE-04)', () => {
  it('distributes 100.00 CNY / 3 people remainder 1 fen to payer first', () => {
    const res = computeExpenseAllocation(
      {
        splitMode: 'equal_subset',
        payerId: 'm2',
        origCurrency: 'CNY',
        baseCurrency: 'CNY',
        origAmountMinor: majorToMinor(100, 'CNY'),
        fxRate: 1,
        sharedMemberIds: ['m1', 'm2', 'm3'],
      },
      MEMBERS,
    );
    expect(res.baseAmountMinor).toBe(10000);
    const byId = Object.fromEntries(res.splits.map((s) => [s.memberId, s.baseShareMinor]));
    expect(byId).toEqual({ m1: 3333, m2: 3334, m3: 3333 });
    expect(res.splits.reduce((a, b) => a + b.baseShareMinor, 0)).toBe(10000);
  });

  it('gives remainder to earliest member in sortOrder when payer is not in splits', () => {
    const res = computeExpenseAllocation(
      {
        splitMode: 'equal_subset',
        payerId: 'm4',
        origCurrency: 'CNY',
        baseCurrency: 'CNY',
        origAmountMinor: 10000,
        fxRate: 1,
        sharedMemberIds: ['m2', 'm3', 'm1'],
      },
      MEMBERS,
    );
    const byId = Object.fromEntries(res.splits.map((s) => [s.memberId, s.baseShareMinor]));
    expect(byId).toEqual({ m1: 3334, m2: 3333, m3: 3333 });
  });

  it('computes mixed mode (8600 JPY dinner, m2 extra 1200 JPY wine, rest 4 equal)', () => {
    const res = computeExpenseAllocation(
      {
        splitMode: 'mixed',
        payerId: 'm1',
        origCurrency: 'JPY',
        baseCurrency: 'CNY',
        origAmountMinor: 8600,
        fxRate: 0.048,
        sharedMemberIds: ['m1', 'm2', 'm3', 'm4'],
        extraItems: [{ memberId: 'm2', origAmountMinor: 1200 }],
      },
      MEMBERS,
    );
    expect(res.baseAmountMinor).toBe(41280);
    const origById = Object.fromEntries(res.splits.map((s) => [s.memberId, s.origShareMinor]));
    const baseById = Object.fromEntries(res.splits.map((s) => [s.memberId, s.baseShareMinor]));
    expect(origById).toEqual({ m1: 1850, m2: 3050, m3: 1850, m4: 1850 });
    expect(baseById).toEqual({ m1: 8880, m2: 14640, m3: 8880, m4: 8880 });
    expect(res.splits.reduce((a, b) => a + b.baseShareMinor, 0)).toBe(41280);
  });

  it('balances negative and positive FX residuals in exact mode so sum(base) === total', () => {
    // 3 JPY total split 1/1/1 at rate 0.044444 -> total=round(0.133332)=13 fen, each=round(0.044444)=4 fen -> sum=12 -> +1 residual to payer m3
    const posRes = computeExpenseAllocation(
      {
        splitMode: 'exact',
        payerId: 'm3',
        origCurrency: 'JPY',
        baseCurrency: 'CNY',
        origAmountMinor: 3,
        fxRate: 0.044444,
        exactSplits: [
          { memberId: 'm1', origAmountMinor: 1 },
          { memberId: 'm2', origAmountMinor: 1 },
          { memberId: 'm3', origAmountMinor: 1 },
        ],
      },
      MEMBERS,
    );
    expect(posRes.baseAmountMinor).toBe(13);
    expect(posRes.splits.reduce((a, b) => a + b.baseShareMinor, 0)).toBe(13);
    expect(posRes.splits.find((s) => s.memberId === 'm3')?.baseShareMinor).toBe(5);

    // 3 JPY total split 1/1/1 at rate 0.046 -> total=round(0.138)=14 fen, each=round(0.046)=5 fen -> sum=15 -> -1 residual from payer m2
    const negRes = computeExpenseAllocation(
      {
        splitMode: 'exact',
        payerId: 'm2',
        origCurrency: 'JPY',
        baseCurrency: 'CNY',
        origAmountMinor: 3,
        fxRate: 0.046,
        exactSplits: [
          { memberId: 'm1', origAmountMinor: 1 },
          { memberId: 'm2', origAmountMinor: 1 },
          { memberId: 'm3', origAmountMinor: 1 },
        ],
      },
      MEMBERS,
    );
    expect(negRes.baseAmountMinor).toBe(14);
    expect(negRes.splits.reduce((a, b) => a + b.baseShareMinor, 0)).toBe(14);
    expect(negRes.splits.find((s) => s.memberId === 'm2')?.baseShareMinor).toBe(4);
  });

  it('rejects invalid amounts, same-currency rate override, self personal_for_other, and unbalanced exact splits', () => {
    expect(() =>
      computeExpenseAllocation(
        {
          splitMode: 'equal_all',
          payerId: 'm1',
          origCurrency: 'CNY',
          baseCurrency: 'CNY',
          origAmountMinor: 0,
          fxRate: 1,
        },
        MEMBERS,
      ),
    ).toThrow(LedgerMathError);

    expect(() =>
      computeExpenseAllocation(
        {
          splitMode: 'equal_all',
          payerId: 'm1',
          origCurrency: 'CNY',
          baseCurrency: 'CNY',
          origAmountMinor: 1000,
          fxRate: 1.5,
        },
        MEMBERS,
      ),
    ).toThrow(LedgerMathError);

    expect(() =>
      computeExpenseAllocation(
        {
          splitMode: 'personal_for_other',
          payerId: 'm1',
          origCurrency: 'CNY',
          baseCurrency: 'CNY',
          origAmountMinor: 1000,
          fxRate: 1,
          beneficiaryId: 'm1',
        },
        MEMBERS,
      ),
    ).toThrow(LedgerMathError);

    expect(() =>
      computeExpenseAllocation(
        {
          splitMode: 'exact',
          payerId: 'm1',
          origCurrency: 'CNY',
          baseCurrency: 'CNY',
          origAmountMinor: 1000,
          fxRate: 1,
          exactSplits: [
            { memberId: 'm1', origAmountMinor: 400 },
            { memberId: 'm2', origAmountMinor: 500 },
          ],
        },
        MEMBERS,
      ),
    ).toThrow(/还差/);
  });
});

describe('computeSettlementSummary & computeAnalytics (RULE-03, RULE-06)', () => {
  function makeExpense(
    id: string,
    params: Parameters<typeof computeExpenseAllocation>[0] & {
      title: string;
      occurredOn: string;
      category: ExpenseDTO['category'];
    },
  ): ExpenseDTO {
    const alloc = computeExpenseAllocation(params, MEMBERS);
    return {
      id,
      roomId: 'r1',
      clientRequestId: `req-${id}`,
      title: params.title,
      occurredOn: params.occurredOn,
      category: params.category,
      splitMode: params.splitMode,
      payerId: params.payerId,
      origCurrency: params.origCurrency,
      origAmountMinor: params.origAmountMinor,
      fxRate: alloc.fxRate,
      fxSource: 'live',
      baseAmountMinor: alloc.baseAmountMinor,
      rawText: null,
      note: '',
      createdByName: '林屿',
      updatedByName: '林屿',
      version: 1,
      createdAt: '2026-12-24T10:00:00Z',
      splits: alloc.splits,
    };
  }

  it('excludes personal_self from AA, simplifies debts to <= N-1 transfers, and isolates settlements from analytics', () => {
    const expenses: ExpenseDTO[] = [
      makeExpense('e1', {
        title: '温泉酒店',
        occurredOn: '2026-12-23',
        category: '住宿',
        splitMode: 'equal_all',
        payerId: 'm1',
        origCurrency: 'CNY',
        baseCurrency: 'CNY',
        origAmountMinor: 320000,
        fxRate: 1,
      }),
      makeExpense('e2', {
        title: '居酒屋晚餐',
        occurredOn: '2026-12-24',
        category: '餐饮',
        splitMode: 'mixed',
        payerId: 'm1',
        origCurrency: 'JPY',
        baseCurrency: 'CNY',
        origAmountMinor: 8600,
        fxRate: 0.048,
        sharedMemberIds: ['m1', 'm2', 'm3', 'm4'],
        extraItems: [{ memberId: 'm2', origAmountMinor: 1200 }],
      }),
      makeExpense('e3', {
        title: '黑胶唱片',
        occurredOn: '2026-12-24',
        category: '购物',
        splitMode: 'personal_self',
        payerId: 'm1',
        origCurrency: 'JPY',
        baseCurrency: 'CNY',
        origAmountMinor: 4500,
        fxRate: 0.048,
      }),
      makeExpense('e4', {
        title: '帮小美代买药妆',
        occurredOn: '2026-12-24',
        category: '购物',
        splitMode: 'personal_for_other',
        payerId: 'm2',
        origCurrency: 'CNY',
        baseCurrency: 'CNY',
        origAmountMinor: 20000,
        fxRate: 1,
        beneficiaryId: 'm4',
      }),
    ];

    const settlements: SettlementDTO[] = [
      {
        id: 's1',
        roomId: 'r1',
        clientRequestId: 'req-s1',
        fromMemberId: 'm3',
        toMemberId: 'm1',
        baseAmountMinor: 50000,
        note: '先转500',
        createdByName: '周小李',
        createdAt: '2026-12-24T12:00:00Z',
      },
    ];

    const { balances, transfers } = computeSettlementSummary(MEMBERS, expenses, settlements);
    // Conservation of net balances === 0
    expect(balances.reduce((s, b) => s + b.netMinor, 0)).toBe(0);
    // m1 paid excludes e3 personal_self (21600): 320000 + 41280 = 361280
    const m1Bal = balances.find((b) => b.memberId === 'm1')!;
    expect(m1Bal.paidMinor).toBe(361280);
    // Transfers count <= nonZero - 1
    const nonZero = balances.filter((b) => b.netMinor !== 0).length;
    expect(transfers.length).toBeLessThanOrEqual(Math.max(0, nonZero - 1));
    // Applying suggested transfers brings all balances to 0
    const sim = new Map(balances.map((b) => [b.memberId, b.netMinor]));
    for (const tr of transfers) {
      sim.set(tr.fromMemberId, (sim.get(tr.fromMemberId) ?? 0) + tr.baseAmountMinor);
      sim.set(tr.toMemberId, (sim.get(tr.toMemberId) ?? 0) - tr.baseAmountMinor);
    }
    for (const v of sim.values()) expect(v).toBe(0);

    // Dual-view analytics
    const teamDefault = computeAnalytics(expenses, 'team', null, false);
    expect(teamDefault.totalMinor).toBe(361280); // excludes e3 personal_self & e4 personal_for_other
    const teamAll = computeAnalytics(expenses, 'team', null, true);
    expect(teamAll.totalMinor).toBe(361280 + 21600 + 20000);
    const m1Personal = computeAnalytics(expenses, 'personal', 'm1', false);
    // m1 share: 80000 (hotel) + 8880 (dinner) + 21600 (vinyl) = 110480
    expect(m1Personal.totalMinor).toBe(110480);
  });
});
