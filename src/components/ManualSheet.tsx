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
  type ExpenseDTO,
  type FxRatesStateDTO,
  type FxSource,
  type MemberDTO,
  type RoomMetaDTO,
  type SplitMode,
} from '@shared/schema';
import { AlertTriangle, Plus, Trash2, X } from 'lucide-react';
import { SPLIT_MODE_LABELS, getLocalDateString } from '../lib/format';

interface ManualSheetProps {
  mode: 'create' | 'edit';
  initialExpense?: ExpenseDTO;
  initialNoteOrTitle?: string;
  room: RoomMetaDTO;
  fx: FxRatesStateDTO;
  actorMember: MemberDTO;
  clientRequestId: string;
  submitting: boolean;
  errorMsg: string | null;
  onClose: () => void;
  onSubmit: (payload: Record<string, unknown>, label: string) => void;
  onDelete?: (expense: ExpenseDTO) => void;
}

export function ManualSheet({
  mode,
  initialExpense,
  initialNoteOrTitle,
  room,
  fx,
  actorMember,
  clientRequestId,
  submitting,
  errorMsg,
  onClose,
  onSubmit,
  onDelete,
}: ManualSheetProps) {
  const resolveDefaultFx = (code: string): { rate: number; source: FxSource; warn: boolean } => {
    if (code === room.baseCurrency) return { rate: 1, source: 'same', warn: false };
    const custom = room.customRates[code];
    if (custom && custom > 0) return { rate: custom, source: 'custom', warn: false };
    const cached = fx.rates[code];
    if (cached && cached > 0) {
      return {
        rate: cached,
        source: fx.isStaleOrFallback ? 'fallback' : 'live',
        warn: fx.isStaleOrFallback,
      };
    }
    return { rate: 1, source: 'fallback', warn: true };
  };

  const initCurrency = initialExpense?.origCurrency ?? room.defaultCurrency;
  const initFx = initialExpense
    ? {
        rate: initialExpense.fxRate,
        source: initialExpense.fxSource,
        warn: initialExpense.fxSource === 'fallback',
      }
    : resolveDefaultFx(initCurrency);

  const [title, setTitle] = useState(
    initialExpense?.title ?? (initialNoteOrTitle ? initialNoteOrTitle.slice(0, 30) : ''),
  );
  const [occurredOn, setOccurredOn] = useState(
    initialExpense?.occurredOn ?? getLocalDateString(),
  );
  const [category, setCategory] = useState<ExpenseCategory>(initialExpense?.category ?? '餐饮');
  const [payerId, setPayerId] = useState(initialExpense?.payerId ?? actorMember.id);
  const [origCurrency, setOrigCurrency] = useState(initCurrency);
  const [amountText, setAmountText] = useState(
    initialExpense
      ? String(minorToMajor(initialExpense.origAmountMinor, initialExpense.origCurrency))
      : '',
  );
  const [fxRateText, setFxRateText] = useState(String(initFx.rate));
  const [actualBaseText, setActualBaseText] = useState('');
  const [fxSource, setFxSource] = useState<FxSource>(initFx.source);
  const [fxWarn, setFxWarn] = useState(initFx.warn);
  const [splitMode, setSplitMode] = useState<SplitMode>(initialExpense?.splitMode ?? 'equal_all');
  const [sharedIds, setSharedIds] = useState<string[]>(() => {
    if (!initialExpense) return room.members.map((m) => m.id);
    if (initialExpense.splitMode === 'mixed') {
      return initialExpense.splits
        .filter((s) => s.origShareMinor > s.extraOrigMinor)
        .map((s) => s.memberId);
    }
    if (initialExpense.splitMode === 'equal_subset') {
      return initialExpense.splits.map((s) => s.memberId);
    }
    return room.members.map((m) => m.id);
  });
  const [beneficiaryId, setBeneficiaryId] = useState(() => {
    if (initialExpense?.splitMode === 'personal_for_other') {
      return initialExpense.splits[0]?.memberId ?? '';
    }
    return room.members.find((m) => m.id !== actorMember.id)?.id ?? '';
  });
  const [extraRows, setExtraRows] = useState<Array<{ memberId: string; amountText: string }>>(() => {
    if (initialExpense?.splitMode === 'mixed') {
      return initialExpense.splits
        .filter((s) => s.extraOrigMinor > 0)
        .map((s) => ({
          memberId: s.memberId,
          amountText: String(minorToMajor(s.extraOrigMinor, initialExpense.origCurrency)),
        }));
    }
    return [];
  });
  const [exactMap, setExactMap] = useState<Record<string, string>>(() => {
    const out: Record<string, string> = {};
    if (initialExpense?.splitMode === 'exact') {
      for (const s of initialExpense.splits) {
        out[s.memberId] = String(minorToMajor(s.origShareMinor, initialExpense.origCurrency));
      }
    }
    return out;
  });
  const [note, setNote] = useState(
    initialExpense?.note ??
      (initialNoteOrTitle && initialNoteOrTitle.trim().length > 30
        ? initialNoteOrTitle.trim().slice(0, 200)
        : ''),
  );
  const [confirmDeleteOpen, setConfirmDeleteOpen] = useState(false);

  const currencyChoices = useMemo(() => {
    const set = new Set([room.baseCurrency, room.defaultCurrency, ...room.commonCurrencies, origCurrency]);
    for (const c of BUILTIN_CURRENCIES) set.add(c.code);
    return Array.from(set);
  }, [room.baseCurrency, room.defaultCurrency, room.commonCurrencies, origCurrency]);

  const handleCurrencyChange = (nextCode: string) => {
    setOrigCurrency(nextCode);
    setActualBaseText('');
    const r = resolveDefaultFx(nextCode);
    setFxRateText(String(r.rate));
    setFxSource(r.source);
    setFxWarn(r.warn);
  };

  const handleActualBaseInput = (baseMajorStr: string) => {
    setActualBaseText(baseMajorStr);
    const origNum = Number(amountText);
    const baseNum = Number(baseMajorStr);
    if (origNum > 0 && baseNum > 0 && origCurrency !== room.baseCurrency) {
      const derived = Math.round((baseNum / origNum) * 1_000_000) / 1_000_000;
      if (derived > 0) {
        setFxRateText(String(derived));
        setFxSource('manual');
        setFxWarn(false);
      }
    }
  };

  const liveCalc = useMemo(() => {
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
        error: err instanceof LedgerMathError ? err.message : '请核对分摊明细',
      };
    }
  }, [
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

  const handleSave = () => {
    if (!liveCalc.result) return;
    const origMinor = majorToMinor(Number(amountText), origCurrency);
    const rateNum = origCurrency === room.baseCurrency ? 1 : Number(fxRateText);
    const payload: Record<string, unknown> = {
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
      note: note.trim(),
      actorName: actorMember.name,
    };
    if (mode === 'edit' && initialExpense) {
      payload.version = initialExpense.version;
    }
    onSubmit(
      payload,
      `${title.trim() || '旅行消费'} ${formatMinorAmount(origMinor, origCurrency, { withCode: true })}`,
    );
  };

  return (
    <div
      className="fixed inset-0 z-40 flex items-end justify-center bg-[#101828]/45"
      onClick={onClose}
      role="dialog"
      aria-modal="true"
      aria-label={mode === 'create' ? '手动记一笔' : '编辑账单'}
    >
      <div
        className="w-full max-w-[430px] max-h-[88dvh] overflow-y-auto rounded-t-[24px] bg-[var(--bg-surface)] px-5 pb-[max(1.5rem,env(safe-area-inset-bottom))] pt-3 shadow-[var(--shadow-sheet)]"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="mx-auto mb-3 h-1 w-9 rounded-full bg-[var(--border-strong)]" />

        <div className="mb-3 flex items-center justify-between">
          <h2 className="text-[17px] font-extrabold text-[var(--ink-primary)]">
            {mode === 'create' ? '手动记一笔' : '编辑账单'}
          </h2>
          <button
            type="button"
            className="pressable inline-flex h-8 w-8 items-center justify-center rounded-full text-[var(--ink-muted)]"
            onClick={onClose}
            aria-label="关闭"
          >
            <X className="h-5 w-5" strokeWidth={1.8} />
          </button>
        </div>

        {mode === 'create' && initialNoteOrTitle && initialNoteOrTitle.trim() && (
          <div className="mb-3 rounded-[10px] border border-[var(--border-subtle)] bg-[var(--bg-inset)] px-3 py-2 text-[12px] leading-relaxed text-[var(--ink-secondary)]">
            <span className="font-bold text-[var(--ink-muted)]">完整原话参考：</span>
            {initialNoteOrTitle.trim()}
          </div>
        )}

        {errorMsg && (
          <div className="mb-3 rounded-[10px] bg-[var(--negative-soft)] px-3 py-2 text-[13px] font-semibold text-[var(--negative)]">
            {errorMsg}
          </div>
        )}

        <div className="space-y-3">
          <div className="grid grid-cols-[1.35fr_1fr] gap-2.5">
            <div className="rounded-[var(--radius-inner)] border border-[var(--border-subtle)] bg-[var(--bg-inset)] p-2.5">
              <label className="mb-1 block text-[11.5px] font-semibold text-[var(--ink-muted)]">
                消费说明
              </label>
              <input
                value={title}
                onChange={(e) => setTitle(e.target.value)}
                maxLength={60}
                placeholder="如：全家矿泉水两瓶"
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

          <div className="grid grid-cols-2 gap-2.5">
            <div className="rounded-[var(--radius-inner)] border border-[var(--border-subtle)] bg-[var(--bg-inset)] p-2.5">
              <label className="mb-1 block text-[11.5px] font-semibold text-[var(--ink-muted)]">
                原币金额
              </label>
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
                fxWarn
                  ? 'border-[var(--warn-border)] bg-[var(--warn-soft)]'
                  : 'border-[var(--border-subtle)] bg-[var(--bg-inset)]'
              }`}
            >
              <div className="mb-1 flex items-center justify-between text-[11.5px] font-semibold">
                <span className="text-[var(--ink-muted)]">汇率</span>
                {fxWarn && (
                  <span className="inline-flex items-center gap-0.5 text-[11px] font-bold text-[var(--warn)]">
                    <AlertTriangle className="h-3 w-3" />
                    参考汇率
                  </span>
                )}
              </div>
              {origCurrency === room.baseCurrency ? (
                <div className="tnum text-[14.5px] font-bold text-[var(--ink-secondary)]">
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
                  aria-label="当笔锁定汇率"
                  className="tnum w-full bg-transparent text-[15px] font-extrabold text-[var(--ink-primary)] outline-none"
                />
              )}
            </div>
          </div>

          {origCurrency !== room.baseCurrency && (
            <div className="flex items-center justify-between rounded-[10px] bg-[var(--bg-inset)] px-3 py-2 text-[12.5px]">
              <span className="text-[var(--ink-muted)]">或填实付 {room.baseCurrency} 反推汇率</span>
              <input
                type="number"
                inputMode="decimal"
                value={actualBaseText}
                placeholder={
                  liveCalc.result
                    ? String(minorToMajor(liveCalc.result.baseAmountMinor, room.baseCurrency))
                    : '输入实付'
                }
                onChange={(e) => handleActualBaseInput(e.target.value)}
                className="tnum w-24 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-1 text-right text-[13px] font-bold outline-none"
              />
            </div>
          )}

          <div className="grid grid-cols-2 gap-2.5">
            <div className="rounded-[var(--radius-inner)] border border-[var(--border-subtle)] bg-[var(--bg-inset)] p-2.5">
              <label className="mb-1 block text-[11.5px] font-semibold text-[var(--ink-muted)]">
                付款人
              </label>
              <select
                value={payerId}
                onChange={(e) => {
                  const nextPayer = e.target.value;
                  setPayerId(nextPayer);
                  if (beneficiaryId === nextPayer) {
                    setBeneficiaryId(
                      room.members.find((m) => m.id !== nextPayer)?.id ?? '',
                    );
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

          <div className="rounded-[var(--radius-inner)] border border-[var(--border-subtle)] bg-[var(--bg-inset)] p-2.5">
            <label className="mb-2 block text-[11.5px] font-semibold text-[var(--ink-muted)]">
              分摊方式
            </label>
            <div className="flex flex-wrap gap-1.5">
              {SPLIT_MODES.map((m) => (
                <button
                  key={m}
                  type="button"
                  onClick={() => {
                    setSplitMode(m);
                    if (m === 'mixed' && extraRows.length === 0) {
                      setExtraRows([{ memberId: room.members[0]?.id ?? '', amountText: '' }]);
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

            {(splitMode === 'equal_subset' || splitMode === 'mixed') && (
              <div className="mt-2.5">
                <div className="mb-1 text-[11.5px] text-[var(--ink-muted)]">
                  {splitMode === 'mixed' ? '余数均分成员' : '参与平分成员'}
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

            {splitMode === 'mixed' && (
              <div className="mt-2.5 space-y-2">
                <div className="flex items-center justify-between text-[11.5px] text-[var(--ink-muted)]">
                  <span>定向加项（原币 {origCurrency}）</span>
                  <button
                    type="button"
                    onClick={() =>
                      setExtraRows((prev) => [
                        ...prev,
                        { memberId: room.members[0]?.id ?? '', amountText: '' },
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
                    >
                      <Trash2 className="h-4 w-4" />
                    </button>
                  </div>
                ))}
              </div>
            )}

            {splitMode === 'exact' && (
              <div className="mt-2.5 grid grid-cols-2 gap-2">
                {room.members.map((m) => (
                  <div
                    key={m.id}
                    className="flex items-center justify-between rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1.5"
                  >
                    <span className="text-[12.5px] font-bold">{m.name}</span>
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

            {splitMode === 'personal_for_other' && (
              <div className="mt-2.5">
                <div className="mb-1 text-[11.5px] text-[var(--ink-muted)]">
                  受益人（记在其个人消费与 AA 应还）
                </div>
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

          <div className="rounded-[var(--radius-inner)] border border-[var(--border-subtle)] bg-[var(--bg-inset)] p-2.5">
            <label className="mb-1 block text-[11.5px] font-semibold text-[var(--ink-muted)]">
              备注
            </label>
            <input
              value={note}
              onChange={(e) => setNote(e.target.value)}
              maxLength={200}
              placeholder="选填"
              className="w-full bg-transparent text-[13.5px] text-[var(--ink-primary)] outline-none"
            />
          </div>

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
                        {room.members.find((m) => m.id === sp.memberId)?.name ?? '未知'}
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
            onClick={handleSave}
            className="pressable w-full rounded-[12px] bg-[var(--accent-solid)] py-3.5 text-[15px] font-bold text-[var(--accent-on)] disabled:opacity-45"
          >
            {submitting
              ? '保存中…'
              : mode === 'create'
                ? liveCalc.result
                  ? `保存入账 ${formatMinorAmount(liveCalc.result.baseAmountMinor, room.baseCurrency)}`
                  : '保存入账'
                : '保存修改'}
          </button>

          {mode === 'edit' && initialExpense && onDelete && (
            <div className="pt-1">
              {!confirmDeleteOpen ? (
                <button
                  type="button"
                  onClick={() => setConfirmDeleteOpen(true)}
                  className="pressable w-full rounded-[12px] border border-[var(--negative)]/25 bg-[var(--negative-soft)] py-2.5 text-[14px] font-bold text-[var(--negative)]"
                >
                  删除这笔账单
                </button>
              ) : (
                <div className="rounded-[12px] border border-[var(--negative)]/40 bg-[var(--negative-soft)] p-3">
                  <div className="mb-2 text-[13px] font-bold text-[var(--negative)]">
                    确认删除「{initialExpense.title}」（
                    {formatMinorAmount(initialExpense.baseAmountMinor, room.baseCurrency)}）？删除后将重算全队清账单。
                  </div>
                  <div className="grid grid-cols-2 gap-2">
                    <button
                      type="button"
                      onClick={() => setConfirmDeleteOpen(false)}
                      className="pressable rounded-lg bg-[var(--bg-surface)] py-2 text-[13px] font-bold text-[var(--ink-secondary)]"
                    >
                      取消
                    </button>
                    <button
                      type="button"
                      disabled={submitting}
                      onClick={() => onDelete(initialExpense)}
                      className="pressable rounded-lg bg-[var(--negative)] py-2 text-[13px] font-bold text-white"
                    >
                      确认删除
                    </button>
                  </div>
                </div>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
