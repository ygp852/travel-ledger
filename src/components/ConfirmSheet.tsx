import { useMemo, useState } from 'react';
import {
  BUILTIN_CURRENCIES,
  formatMinorAmount,
  getCurrencyDecimals,
  majorToMinor,
  minorToMajor,
} from '@shared/currencies';
import { LedgerMathError, computeExpenseAllocation } from '@shared/ledger-math';
import {
  EXPENSE_CATEGORIES,
  SPLIT_MODES,
  type ExpenseCategory,
  type FxRatesStateDTO,
  type FxSource,
  type MemberDTO,
  type ParsedDraftDTO,
  type RoomMetaDTO,
  type SplitMode,
} from '@shared/schema';
import { AlertTriangle, Plus, RefreshCw, Trash2, X } from 'lucide-react';
import { SPLIT_MODE_LABELS } from '../lib/format';

interface ConfirmSheetProps {
  draft: ParsedDraftDTO;
  room: RoomMetaDTO;
  fx: FxRatesStateDTO;
  actorMember: MemberDTO;
  clientRequestId: string;
  reparseLoading: boolean;
  submitting: boolean;
  errorMsg: string | null;
  onClose: () => void;
  onReparse: (newText: string) => void;
  onSubmitExpense: (payload: Record<string, unknown>, label: string) => void;
  onSubmitSettlement: (payload: Record<string, unknown>) => void;
}

export function ConfirmSheet({
  draft,
  room,
  fx,
  actorMember,
  clientRequestId,
  reparseLoading,
  submitting,
  errorMsg,
  onClose,
  onReparse,
  onSubmitExpense,
  onSubmitSettlement,
}: ConfirmSheetProps) {
  const [rawText, setRawText] = useState(draft.rawText);

  // Settlement draft state
  const initialFromId =
    draft.intent === 'settlement' ? (draft.fromMemberId ?? actorMember.id) : actorMember.id;
  const [fromId, setFromId] = useState(initialFromId);
  const [toId, setToId] = useState(() => {
    if (draft.intent !== 'settlement') return '';
    if (draft.toMemberId && draft.toMemberId !== initialFromId) return draft.toMemberId;
    return room.members.find((m) => m.id !== initialFromId)?.id ?? '';
  });
  const [settleMajor, setSettleMajor] = useState(
    draft.intent === 'settlement' && draft.baseAmountMinor
      ? String(minorToMajor(draft.baseAmountMinor, room.baseCurrency))
      : '',
  );
  const [settleNote, setSettleNote] = useState(draft.intent === 'settlement' ? draft.note : '');

  // Expense draft state
  const isExp = draft.intent === 'expense';
  const [title, setTitle] = useState(isExp ? draft.title : '');
  const [occurredOn, setOccurredOn] = useState(isExp ? draft.occurredOn : '');
  const [category, setCategory] = useState<ExpenseCategory>(isExp ? draft.category : '餐饮');
  const initialPayerId = isExp ? (draft.payerId ?? actorMember.id) : actorMember.id;
  const [payerId, setPayerId] = useState(initialPayerId);
  const [origCurrency, setOrigCurrency] = useState(isExp ? draft.origCurrency : room.defaultCurrency);
  const [amountText, setAmountText] = useState(
    isExp && draft.origAmountMinor !== null
      ? String(minorToMajor(draft.origAmountMinor, draft.origCurrency))
      : '',
  );
  const [fxRateText, setFxRateText] = useState(isExp ? String(draft.fxRate) : '1');
  const [actualBaseText, setActualBaseText] = useState('');
  const [fxSource, setFxSource] = useState<FxSource>(isExp ? draft.fxSource : 'live');
  const [fxWarn, setFxWarn] = useState(isExp ? draft.fxIsFallbackOrStale : false);
  const [splitMode, setSplitMode] = useState<SplitMode>(isExp ? draft.splitMode : 'equal_all');
  const [sharedIds, setSharedIds] = useState<string[]>(
    isExp && draft.sharedMemberIds.length > 0
      ? draft.sharedMemberIds
      : room.members.map((m) => m.id),
  );
  const [beneficiaryId, setBeneficiaryId] = useState(() => {
    if (!isExp) return '';
    if (draft.beneficiaryId && draft.beneficiaryId !== initialPayerId) return draft.beneficiaryId;
    return room.members.find((m) => m.id !== initialPayerId)?.id ?? '';
  });
  const [extraRows, setExtraRows] = useState<Array<{ memberId: string; amountText: string; note: string }>>(
    isExp && draft.extraItems.length > 0
      ? draft.extraItems.map((x) => ({
          memberId: x.memberId,
          amountText: String(minorToMajor(x.origAmountMinor, draft.origCurrency)),
          note: x.note ?? '',
        }))
      : [],
  );
  const [exactMap, setExactMap] = useState<Record<string, string>>(() => {
    const out: Record<string, string> = {};
    if (isExp) {
      for (const s of draft.exactSplits) {
        out[s.memberId] = String(minorToMajor(s.origAmountMinor, draft.origCurrency));
      }
    }
    return out;
  });
  const [note, setNote] = useState(isExp ? draft.note : '');

  const reviewSet = useMemo(() => new Set(draft.needsReviewFields), [draft.needsReviewFields]);
  const currencyChoices = useMemo(() => {
    const set = new Set([room.baseCurrency, room.defaultCurrency, ...room.commonCurrencies, origCurrency]);
    for (const c of BUILTIN_CURRENCIES) set.add(c.code);
    return Array.from(set);
  }, [room.baseCurrency, room.defaultCurrency, room.commonCurrencies, origCurrency]);

  const handleCurrencyChange = (nextCode: string) => {
    setOrigCurrency(nextCode);
    setActualBaseText('');
    if (nextCode === room.baseCurrency) {
      setFxRateText('1');
      setFxSource('same');
      setFxWarn(false);
      return;
    }
    const custom = room.customRates[nextCode];
    if (custom && custom > 0) {
      setFxRateText(String(custom));
      setFxSource('custom');
      setFxWarn(false);
      return;
    }
    const cached = fx.rates[nextCode];
    if (cached && cached > 0) {
      setFxRateText(String(cached));
      setFxSource(fx.isStaleOrFallback ? 'fallback' : 'live');
      setFxWarn(fx.isStaleOrFallback);
      return;
    }
    setFxRateText('1');
    setFxSource('fallback');
    setFxWarn(true);
  };

  const handleActualBaseChange = (val: string) => {
    setActualBaseText(val);
    const baseNum = Number(val);
    const origNum = Number(amountText);
    if (Number.isFinite(baseNum) && baseNum > 0 && Number.isFinite(origNum) && origNum > 0) {
      const derived = Number((baseNum / origNum).toFixed(6));
      if (derived > 0) {
        setFxRateText(String(derived));
        setFxSource('manual');
        setFxWarn(false);
      }
    }
  };

  // Live pure-code preview using shared/ledger-math.ts (zero AI math!)
  const liveCalc = useMemo(() => {
    if (!isExp) return { result: null, error: null };
    const majorNum = Number(amountText);
    const rateNum = origCurrency === room.baseCurrency ? 1 : Number(fxRateText);
    if (!Number.isFinite(majorNum) || majorNum <= 0) {
      return { result: null, error: '请输入大于 0 的消费金额' };
    }
    if (!Number.isFinite(rateNum) || rateNum <= 0) {
      return { result: null, error: '请输入大于 0 的汇率' };
    }
    const origMinor = majorToMinor(majorNum, origCurrency);
    try {
      const result = computeExpenseAllocation(
        {
          splitMode,
          payerId,
          origCurrency,
          baseCurrency: room.baseCurrency,
          origAmountMinor: origMinor,
          fxRate: rateNum,
          sharedMemberIds: sharedIds,
          extraItems: extraRows
            .filter((r) => Number(r.amountText) > 0)
            .map((r) => ({
              memberId: r.memberId,
              origAmountMinor: majorToMinor(Number(r.amountText), origCurrency),
            })),
          exactSplits: Object.entries(exactMap)
            .filter(([, val]) => val.trim() !== '')
            .map(([memberId, val]) => ({
              memberId,
              origAmountMinor: majorToMinor(Number(val), origCurrency),
            })),
          beneficiaryId,
        },
        room.members,
      );
      return { result, error: null };
    } catch (err) {
      return {
        result: null,
        error: err instanceof LedgerMathError ? err.message : '请核对分摊信息',
      };
    }
  }, [
    isExp,
    amountText,
    fxRateText,
    origCurrency,
    room.baseCurrency,
    room.members,
    splitMode,
    payerId,
    sharedIds,
    extraRows,
    exactMap,
    beneficiaryId,
  ]);

  const handleConfirmExpense = () => {
    if (!liveCalc.result) return;
    const origMinor = majorToMinor(Number(amountText), origCurrency);
    const rateNum = origCurrency === room.baseCurrency ? 1 : Number(fxRateText);
    onSubmitExpense(
      {
        clientRequestId,
        title: title.trim() || '旅行消费',
        occurredOn,
        category,
        splitMode,
        payerId,
        origCurrency,
        origAmountMinor: origMinor,
        fxRate: rateNum,
        fxSource: origCurrency === room.baseCurrency ? 'same' : fxSource,
        sharedMemberIds: splitMode === 'equal_all' ? room.members.map((m) => m.id) : sharedIds,
        extraItems:
          splitMode === 'mixed'
            ? extraRows
                .filter((r) => Number(r.amountText) > 0)
                .map((r) => ({
                  memberId: r.memberId,
                  origAmountMinor: majorToMinor(Number(r.amountText), origCurrency),
                  note: r.note.trim() || undefined,
                }))
            : [],
        exactSplits:
          splitMode === 'exact'
            ? Object.entries(exactMap)
                .filter(([, val]) => val.trim() !== '')
                .map(([memberId, val]) => ({
                  memberId,
                  origAmountMinor: majorToMinor(Number(val), origCurrency),
                }))
            : [],
        beneficiaryId: splitMode === 'personal_for_other' ? beneficiaryId : undefined,
        rawText: rawText.trim() || undefined,
        note: note.trim(),
        actorName: actorMember.name,
      },
      `${title.trim() || '旅行消费'} ${formatMinorAmount(origMinor, origCurrency, { withCode: true })}`,
    );
  };

  const handleConfirmSettlement = () => {
    const num = Number(settleMajor);
    if (!Number.isFinite(num) || num <= 0 || !fromId || !toId || fromId === toId) return;
    onSubmitSettlement({
      clientRequestId,
      fromMemberId: fromId,
      toMemberId: toId,
      baseAmountMinor: majorToMinor(num, room.baseCurrency),
      note: settleNote.trim(),
      actorName: actorMember.name,
    });
  };

  const memberName = (id: string) => room.members.find((m) => m.id === id)?.name ?? '未知';

  return (
    <div
      className="fixed inset-0 z-40 flex items-end justify-center bg-[#101828]/45"
      onClick={onClose}
      role="dialog"
      aria-modal="true"
      aria-label={isExp ? '核对后确认入账' : '确认记为还款'}
    >
      <div
        className="w-full max-w-[430px] max-h-[88dvh] overflow-y-auto rounded-t-[24px] bg-[var(--bg-surface)] px-5 pb-[calc(1.5rem+env(safe-area-inset-bottom,0px))] pt-3 shadow-[var(--shadow-sheet)]"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="mx-auto mb-3 h-1 w-9 rounded-full bg-[var(--border-strong)]" />

        <div className="mb-3 flex items-center justify-between">
          <h2 className="text-[17px] font-extrabold tracking-tight text-[var(--ink-primary)]">
            {isExp ? '核对后确认入账' : '确认记为还款（不计入消费图）'}
          </h2>
          <button
            type="button"
            className="pressable inline-flex h-8 w-8 items-center justify-center rounded-full text-[var(--ink-muted)]"
            onClick={onClose}
            aria-label="关闭确认卡"
          >
            <X className="h-5 w-5" strokeWidth={1.8} />
          </button>
        </div>

        {/* Raw text box + reparse button */}
        <div className="mb-3 rounded-[var(--radius-inner)] border border-[var(--border-subtle)] bg-[var(--bg-inset)] p-2.5">
          <div className="mb-1 flex items-center justify-between text-[11.5px] font-semibold text-[var(--ink-muted)]">
            <span>识别原文 · 可直接改字重解析</span>
            <button
              type="button"
              disabled={reparseLoading || !rawText.trim()}
              onClick={() => onReparse(rawText.trim())}
              className="pressable inline-flex items-center gap-1 rounded-md bg-[var(--bg-surface)] px-2 py-1 text-[11.5px] font-bold text-[var(--accent)] border border-[var(--accent-border)] disabled:opacity-50"
            >
              <RefreshCw className={`h-3 w-3 ${reparseLoading ? 'animate-spin' : ''}`} />
              重新解析
            </button>
          </div>
          <textarea
            value={rawText}
            onChange={(e) => setRawText(e.target.value)}
            rows={2}
            maxLength={500}
            className="w-full resize-none bg-transparent text-[13.5px] leading-snug text-[var(--ink-primary)] outline-none"
          />
        </div>

        {errorMsg && (
          <div className="mb-3 rounded-[10px] bg-[var(--negative-soft)] px-3 py-2 text-[13px] font-semibold text-[var(--negative)]">
            {errorMsg}
          </div>
        )}

        {!isExp ? (
          /* ================= SETTLEMENT CONFIRMATION CARD ================= */
          <div className="space-y-3">
            <div className="grid grid-cols-2 gap-2.5">
              <div
                className={`rounded-[var(--radius-inner)] border p-2.5 ${
                  reviewSet.has('fromMember')
                    ? 'border-[var(--warn-border)] bg-[var(--warn-soft)]'
                    : 'border-[var(--border-subtle)] bg-[var(--bg-inset)]'
                }`}
              >
                <label className="mb-1 block text-[11.5px] font-semibold text-[var(--ink-muted)]">
                  还款人
                </label>
                <select
                  value={fromId}
                  onChange={(e) => {
                    const nextFrom = e.target.value;
                    setFromId(nextFrom);
                    if (toId === nextFrom) {
                      setToId(room.members.find((m) => m.id !== nextFrom)?.id ?? '');
                    }
                  }}
                  className="w-full bg-transparent text-[14.5px] font-bold text-[var(--ink-primary)] outline-none"
                >
                  {room.members.map((m) => (
                    <option key={m.id} value={m.id}>
                      {m.name}
                    </option>
                  ))}
                </select>
              </div>
              <div
                className={`rounded-[var(--radius-inner)] border p-2.5 ${
                  reviewSet.has('toMember')
                    ? 'border-[var(--warn-border)] bg-[var(--warn-soft)]'
                    : 'border-[var(--border-subtle)] bg-[var(--bg-inset)]'
                }`}
              >
                <label className="mb-1 block text-[11.5px] font-semibold text-[var(--ink-muted)]">
                  收款人
                </label>
                <select
                  value={toId}
                  onChange={(e) => setToId(e.target.value)}
                  className="w-full bg-transparent text-[14.5px] font-bold text-[var(--ink-primary)] outline-none"
                >
                  {room.members.map((m) => (
                    <option key={m.id} value={m.id}>
                      {m.name}
                    </option>
                  ))}
                </select>
              </div>
            </div>

            <div
              className={`rounded-[var(--radius-inner)] border p-2.5 ${
                reviewSet.has('amount')
                  ? 'border-[var(--warn-border)] bg-[var(--warn-soft)]'
                  : 'border-[var(--border-subtle)] bg-[var(--bg-inset)]'
              }`}
            >
              <label className="mb-1 block text-[11.5px] font-semibold text-[var(--ink-muted)]">
                还款金额（{room.baseCurrency}）
              </label>
              <input
                type="number"
                inputMode="decimal"
                value={settleMajor}
                onChange={(e) => setSettleMajor(e.target.value)}
                placeholder="输入金额"
                className="tnum w-full bg-transparent text-[18px] font-extrabold text-[var(--ink-primary)] outline-none"
              />
            </div>

            <div className="rounded-[var(--radius-inner)] border border-[var(--border-subtle)] bg-[var(--bg-inset)] p-2.5">
              <label className="mb-1 block text-[11.5px] font-semibold text-[var(--ink-muted)]">
                备注
              </label>
              <input
                value={settleNote}
                onChange={(e) => setSettleNote(e.target.value)}
                maxLength={200}
                placeholder="如微信转账还账"
                className="w-full bg-transparent text-[14px] text-[var(--ink-primary)] outline-none"
              />
            </div>

            {fromId === toId && (
              <div className="text-[12.5px] font-semibold text-[var(--negative)]">
                还款人与收款人不能是同一人
              </div>
            )}

            <button
              type="button"
              disabled={submitting || !Number(settleMajor) || fromId === toId}
              onClick={handleConfirmSettlement}
              className="pressable w-full rounded-[12px] bg-[var(--accent-solid)] py-3.5 text-[15px] font-bold text-[var(--accent-on)] disabled:opacity-45"
            >
              {submitting ? '保存中…' : '确认记为还款'}
            </button>
          </div>
        ) : (
          /* ================= EXPENSE CONFIRMATION CARD ================= */
          <div className="space-y-3">
            {/* Title + Date */}
            <div className="grid grid-cols-[1.35fr_1fr] gap-2.5">
              <div className="rounded-[var(--radius-inner)] border border-[var(--border-subtle)] bg-[var(--bg-inset)] p-2.5">
                <label className="mb-1 block text-[11.5px] font-semibold text-[var(--ink-muted)]">
                  消费说明
                </label>
                <input
                  value={title}
                  onChange={(e) => setTitle(e.target.value)}
                  maxLength={60}
                  className="w-full bg-transparent text-[14.5px] font-bold text-[var(--ink-primary)] outline-none"
                />
              </div>
              <div className="rounded-[var(--radius-inner)] border border-[var(--border-subtle)] bg-[var(--bg-inset)] p-2.5">
                <label className="mb-1 block text-[11.5px] font-semibold text-[var(--ink-muted)]">
                  消费日期
                </label>
                <input
                  type="date"
                  value={occurredOn}
                  onChange={(e) => setOccurredOn(e.target.value)}
                  className="tnum w-full bg-transparent text-[13.5px] font-bold text-[var(--ink-primary)] outline-none"
                />
              </div>
            </div>

            {/* Amount + Currency + FX Rate */}
            <div className="grid grid-cols-2 gap-2.5">
              <div
                className={`rounded-[var(--radius-inner)] border p-2.5 ${
                  reviewSet.has('amount') || reviewSet.has('currency')
                    ? 'border-[var(--warn-border)] bg-[var(--warn-soft)]'
                    : 'border-[var(--border-subtle)] bg-[var(--bg-inset)]'
                }`}
              >
                <div className="mb-1 flex items-center justify-between text-[11.5px] font-semibold">
                  <span className="text-[var(--ink-muted)]">原币金额</span>
                  {(reviewSet.has('amount') || reviewSet.has('currency')) && (
                    <span className="text-[var(--warn)]">待确认</span>
                  )}
                </div>
                <div className="flex items-center gap-1.5">
                  <input
                    type="number"
                    inputMode="decimal"
                    step={getCurrencyDecimals(origCurrency) === 0 ? '1' : '0.01'}
                    value={amountText}
                    onChange={(e) => {
                      setAmountText(e.target.value);
                      setActualBaseText('');
                    }}
                    placeholder="0"
                    className="tnum min-w-0 flex-1 bg-transparent text-[16px] font-extrabold text-[var(--ink-primary)] outline-none"
                  />
                  <select
                    value={origCurrency}
                    onChange={(e) => handleCurrencyChange(e.target.value)}
                    className="rounded-md bg-[var(--bg-surface)] px-1.5 py-1 text-[12.5px] font-bold text-[var(--accent)] border border-[var(--border-subtle)]"
                  >
                    {currencyChoices.map((code) => (
                      <option key={code} value={code}>
                        {code}
                      </option>
                    ))}
                  </select>
                </div>
              </div>

              <div
                className={`rounded-[var(--radius-inner)] border p-2.5 ${
                  fxWarn || reviewSet.has('fxRate')
                    ? 'border-[var(--warn-border)] bg-[var(--warn-soft)]'
                    : 'border-[var(--border-subtle)] bg-[var(--bg-inset)]'
                }`}
              >
                <div className="mb-1 flex items-center justify-between gap-1 text-[11.5px] font-semibold">
                  <span className="text-[var(--ink-muted)] shrink-0">锁定汇率</span>
                  {fxWarn ? (
                    <span className="inline-flex items-center gap-0.5 text-[11px] font-bold text-[var(--warn)]">
                      <AlertTriangle className="h-3 w-3" />
                      参考汇率
                    </span>
                  ) : (
                    origCurrency !== room.baseCurrency &&
                    liveCalc.result && (
                      <span className="tnum truncate text-[11.5px] font-bold text-[var(--accent)]">
                        ≈ {formatMinorAmount(liveCalc.result.baseAmountMinor, room.baseCurrency)}
                      </span>
                    )
                  )}
                </div>
                {origCurrency === room.baseCurrency ? (
                  <div className="tnum text-[15px] font-bold text-[var(--ink-secondary)]">
                    1.0000（本位币）
                  </div>
                ) : (
                  <input
                    type="number"
                    inputMode="decimal"
                    step="0.0001"
                    value={fxRateText}
                    onChange={(e) => {
                      setFxRateText(e.target.value);
                      setActualBaseText('');
                      setFxSource('manual');
                      setFxWarn(false);
                    }}
                    className="tnum w-full bg-transparent text-[15px] font-extrabold text-[var(--ink-primary)] outline-none"
                  />
                )}
              </div>
            </div>

            {origCurrency !== room.baseCurrency && (
              <div className="flex items-center justify-between gap-2 rounded-[var(--radius-inner)] border border-[var(--border-subtle)] bg-[var(--bg-inset)] px-3 py-2">
                <label className="text-[11.5px] font-semibold text-[var(--ink-muted)] whitespace-nowrap">
                  按实扣 {room.baseCurrency} 反推汇率
                </label>
                <input
                  type="number"
                  inputMode="decimal"
                  step={getCurrencyDecimals(room.baseCurrency) === 0 ? '1' : '0.01'}
                  value={actualBaseText}
                  onChange={(e) => handleActualBaseChange(e.target.value)}
                  placeholder={
                    liveCalc.result
                      ? `约 ${minorToMajor(liveCalc.result.baseAmountMinor, room.baseCurrency)}`
                      : '选填银行实扣额'
                  }
                  className="tnum min-w-0 flex-1 bg-transparent text-right text-[13.5px] font-bold text-[var(--ink-primary)] placeholder:text-[var(--ink-muted)] outline-none"
                />
              </div>
            )}

            {/* Payer + Category */}
            <div className="grid grid-cols-2 gap-2.5">
              <div
                className={`rounded-[var(--radius-inner)] border p-2.5 ${
                  reviewSet.has('payer')
                    ? 'border-[var(--warn-border)] bg-[var(--warn-soft)]'
                    : 'border-[var(--border-subtle)] bg-[var(--bg-inset)]'
                }`}
              >
                <div className="mb-1 flex items-center justify-between text-[11.5px] font-semibold">
                  <span className="text-[var(--ink-muted)]">付款人</span>
                  {reviewSet.has('payer') && <span className="text-[var(--warn)]">待确认</span>}
                </div>
                <select
                  value={payerId}
                  onChange={(e) => {
                    const nextPayer = e.target.value;
                    setPayerId(nextPayer);
                    if (beneficiaryId === nextPayer) {
                      setBeneficiaryId(room.members.find((m) => m.id !== nextPayer)?.id ?? '');
                    }
                  }}
                  className="w-full bg-transparent text-[14.5px] font-bold text-[var(--ink-primary)] outline-none"
                >
                  {room.members.map((m) => (
                    <option key={m.id} value={m.id}>
                      {m.name}
                    </option>
                  ))}
                </select>
              </div>

              <div className="rounded-[var(--radius-inner)] border border-[var(--border-subtle)] bg-[var(--bg-inset)] p-2.5">
                <label className="mb-1 block text-[11.5px] font-semibold text-[var(--ink-muted)]">
                  消费分类
                </label>
                <select
                  value={category}
                  onChange={(e) => setCategory(e.target.value as ExpenseCategory)}
                  className="w-full bg-transparent text-[14.5px] font-bold text-[var(--ink-primary)] outline-none"
                >
                  {EXPENSE_CATEGORIES.map((cat) => (
                    <option key={cat} value={cat}>
                      {cat}
                    </option>
                  ))}
                </select>
              </div>
            </div>

            {/* Split Mode Picker */}
            <div
              className={`rounded-[var(--radius-inner)] border p-2.5 ${
                reviewSet.has('splits')
                  ? 'border-[var(--warn-border)] bg-[var(--warn-soft)]'
                  : 'border-[var(--border-subtle)] bg-[var(--bg-inset)]'
              }`}
            >
              <div className="mb-2 flex items-center justify-between text-[11.5px] font-semibold">
                <span className="text-[var(--ink-muted)]">分摊方式</span>
                {reviewSet.has('splits') && <span className="text-[var(--warn)]">请核对分摊</span>}
              </div>
              <div className="flex flex-wrap gap-1.5">
                {SPLIT_MODES.map((m) => (
                  <button
                    key={m}
                    type="button"
                    onClick={() => {
                      setSplitMode(m);
                      if (m === 'mixed' && extraRows.length === 0) {
                        setExtraRows([
                          { memberId: room.members[0]?.id ?? '', amountText: '', note: '' },
                        ]);
                      }
                    }}
                    className={`pressable rounded-lg px-2.5 py-1.5 text-[12px] font-bold border ${
                      splitMode === m
                        ? 'border-[var(--accent-border)] bg-[var(--accent-soft)] text-[var(--accent)]'
                        : 'border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--ink-secondary)]'
                    }`}
                  >
                    {SPLIT_MODE_LABELS[m]}
                  </button>
                ))}
              </div>

              {/* Subset or Mixed shared members */}
              {(splitMode === 'equal_subset' || splitMode === 'mixed') && (
                <div className="mt-2.5">
                  <div className="mb-1 text-[11.5px] text-[var(--ink-muted)]">
                    {splitMode === 'mixed' ? '余数均分成员' : '参与均分成员'}
                  </div>
                  <div className="flex flex-wrap gap-1.5">
                    {room.members.map((m) => {
                      const active = sharedIds.includes(m.id);
                      return (
                        <button
                          key={m.id}
                          type="button"
                          onClick={() =>
                            setSharedIds((prev) =>
                              active ? prev.filter((id) => id !== m.id) : [...prev, m.id],
                            )
                          }
                          className={`pressable rounded-full px-3 py-1 text-[12.5px] font-bold border ${
                            active
                              ? 'border-[var(--accent)] bg-[var(--accent-solid)] text-[var(--accent-on)]'
                              : 'border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--ink-secondary)]'
                          }`}
                        >
                          {m.name}
                        </button>
                      );
                    })}
                  </div>
                </div>
              )}

              {/* Mixed extra items */}
              {splitMode === 'mixed' && (
                <div className="mt-2.5 space-y-2">
                  <div className="flex items-center justify-between text-[11.5px] text-[var(--ink-muted)]">
                    <span>定向加项（原币 {origCurrency}）</span>
                    <button
                      type="button"
                      onClick={() =>
                        setExtraRows((prev) => [
                          ...prev,
                          { memberId: room.members[0]?.id ?? '', amountText: '', note: '' },
                        ])
                      }
                      className="inline-flex items-center gap-0.5 font-bold text-[var(--accent)]"
                    >
                      <Plus className="h-3.5 w-3.5" /> 加一项
                    </button>
                  </div>
                  {extraRows.map((row, idx) => (
                    <div key={idx} className="flex items-center gap-1.5">
                      <select
                        value={row.memberId}
                        onChange={(e) =>
                          setExtraRows((prev) =>
                            prev.map((r, i) => (i === idx ? { ...r, memberId: e.target.value } : r)),
                          )
                        }
                        className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-1.5 text-[12.5px] font-bold"
                      >
                        {room.members.map((m) => (
                          <option key={m.id} value={m.id}>
                            {m.name}
                          </option>
                        ))}
                      </select>
                      <input
                        type="number"
                        inputMode="decimal"
                        value={row.amountText}
                        onChange={(e) =>
                          setExtraRows((prev) =>
                            prev.map((r, i) => (i === idx ? { ...r, amountText: e.target.value } : r)),
                          )
                        }
                        placeholder="加项金额"
                        className="tnum min-w-0 flex-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-1.5 text-[13px] font-bold"
                      />
                      <button
                        type="button"
                        onClick={() => setExtraRows((prev) => prev.filter((_, i) => i !== idx))}
                        className="p-1 text-[var(--ink-muted)]"
                        aria-label="移除加项"
                      >
                        <Trash2 className="h-4 w-4" />
                      </button>
                    </div>
                  ))}
                </div>
              )}

              {/* Exact splits */}
              {splitMode === 'exact' && (
                <div className="mt-2.5 grid grid-cols-2 gap-2">
                  {room.members.map((m) => (
                    <div
                      key={m.id}
                      className="flex items-center justify-between rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1.5"
                    >
                      <span className="text-[12.5px] font-bold text-[var(--ink-primary)]">
                        {m.name}
                      </span>
                      <input
                        type="number"
                        inputMode="decimal"
                        value={exactMap[m.id] ?? ''}
                        onChange={(e) =>
                          setExactMap((prev) => ({ ...prev, [m.id]: e.target.value }))
                        }
                        placeholder="0"
                        className="tnum w-20 bg-transparent text-right text-[13.5px] font-bold outline-none"
                      />
                    </div>
                  ))}
                </div>
              )}

              {/* Personal for other */}
              {splitMode === 'personal_for_other' && (
                <div className="mt-2.5">
                  <div className="mb-1 text-[11.5px] text-[var(--ink-muted)]">受益人（记在其个人消费与 AA 应还）</div>
                  <div className="flex flex-wrap gap-1.5">
                    {room.members
                      .filter((m) => m.id !== payerId)
                      .map((m) => (
                        <button
                          key={m.id}
                          type="button"
                          onClick={() => setBeneficiaryId(m.id)}
                          className={`pressable rounded-full px-3 py-1 text-[12.5px] font-bold border ${
                            beneficiaryId === m.id
                              ? 'border-[var(--accent)] bg-[var(--accent-solid)] text-[var(--accent-on)]'
                              : 'border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--ink-secondary)]'
                          }`}
                        >
                          {m.name}
                        </button>
                      ))}
                  </div>
                </div>
              )}
            </div>

            {/* Editable AI-extracted note */}
            <div className="rounded-[var(--radius-inner)] border border-[var(--border-subtle)] bg-[var(--bg-inset)] p-2.5">
              <label className="mb-1 block text-[11.5px] font-semibold text-[var(--ink-muted)]">
                备注（入住日期、车次、明细等，自动提取可微调）
              </label>
              <input
                value={note}
                onChange={(e) => setNote(e.target.value)}
                maxLength={200}
                placeholder="选填：如 12/31-1/1 入住、两张高铁票等"
                className="w-full bg-transparent text-[13.5px] font-medium text-[var(--ink-primary)] placeholder:text-[var(--ink-muted)] outline-none"
              />
            </div>

            {/* Deterministic allocation preview */}
            {liveCalc.error ? (
              <div className="rounded-[10px] bg-[var(--negative-soft)] px-3 py-2 text-[12.5px] font-bold text-[var(--negative)]">
                {liveCalc.error}
              </div>
            ) : (
              liveCalc.result && (
                <div className="tnum rounded-[var(--radius-inner)] bg-[var(--bg-inset)] p-3">
                  <div className="mb-1.5 flex items-center justify-between text-[11.5px] font-semibold text-[var(--ink-muted)]">
                    <span>分摊明细</span>
                    <span>
                      共 {formatMinorAmount(liveCalc.result.baseAmountMinor, room.baseCurrency)}
                    </span>
                  </div>
                  <div className="space-y-1">
                    {liveCalc.result.splits.map((sp) => (
                      <div key={sp.memberId} className="flex justify-between text-[13px]">
                        <span className="text-[var(--ink-secondary)]">
                          {memberName(sp.memberId)}
                          {sp.extraOrigMinor > 0
                            ? ` · 含独享 ${formatMinorAmount(sp.extraOrigMinor, origCurrency, { withCode: true })}`
                            : ''}
                        </span>
                        <strong className="text-[var(--ink-primary)]">
                          {formatMinorAmount(sp.baseShareMinor, room.baseCurrency)}
                        </strong>
                      </div>
                    ))}
                  </div>
                </div>
              )
            )}

            <button
              type="button"
              disabled={submitting || !liveCalc.result}
              onClick={handleConfirmExpense}
              className="pressable w-full rounded-[12px] bg-[var(--accent-solid)] py-3.5 text-[15px] font-bold text-[var(--accent-on)] disabled:opacity-45"
            >
              {submitting
                ? '正在写入…'
                : liveCalc.result
                  ? `确认入账 ${formatMinorAmount(liveCalc.result.baseAmountMinor, room.baseCurrency)}`
                  : '请先补全金额与分摊'}
            </button>
          </div>
        )}
      </div>
    </div>
  );
}
