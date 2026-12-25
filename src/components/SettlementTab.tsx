import { useEffect, useState } from 'react';
import { formatMinorAmount, majorToMinor } from '@shared/currencies';
import type { LedgerSnapshotDTO, MemberDTO, SettlementDTO, SuggestedTransferDTO } from '@shared/schema';
import { ArrowRight, CheckCircle2, Copy, Plus, RefreshCw, Undo2 } from 'lucide-react';
import { generateClientRequestId } from '../lib/api';
import { buildWeChatSettlementText } from '../lib/format';

interface SettlementTabProps {
  snapshot: LedgerSnapshotDTO;
  actorMember: MemberDTO;
  submitting: boolean;
  refreshing?: boolean;
  onRefresh?: () => void;
  onMarkSettled: (transfer: SuggestedTransferDTO, clientRequestId: string) => void;
  onCreatePartialSettlement: (payload: Record<string, unknown>) => void;
  onDeleteSettlement: (settlement: SettlementDTO) => void;
  onCopied: (text: string) => void;
}

export function SettlementTab({
  snapshot,
  actorMember,
  submitting,
  refreshing = false,
  onRefresh,
  onMarkSettled,
  onCreatePartialSettlement,
  onDeleteSettlement,
  onCopied,
}: SettlementTabProps) {
  const { room, balances, transfers, settlements } = snapshot;
  const [partialOpen, setPartialOpen] = useState(false);
  const [fromId, setFromId] = useState(actorMember.id);
  const [toId, setToId] = useState(
    room.members.find((m) => m.id !== actorMember.id)?.id ?? '',
  );
  const [amountText, setAmountText] = useState('');
  const [note, setNote] = useState('');
  const [confirmUndoId, setConfirmUndoId] = useState<string | null>(null);

  // Keep partial settlement dropdowns valid when switching identity or deleting members
  useEffect(() => {
    setFromId(actorMember.id);
    setToId((prev) => {
      const validPrev =
        prev !== actorMember.id && room.members.some((m) => m.id === prev);
      if (validPrev) return prev;
      return room.members.find((m) => m.id !== actorMember.id)?.id ?? '';
    });
  }, [actorMember.id, room.members]);

  const memberName = (id: string) => room.members.find((m) => m.id === id)?.name ?? '已移除成员';

  const handleCopyWeChat = async () => {
    const text = buildWeChatSettlementText(snapshot);
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      // Fallback when clipboard API is blocked in non-HTTPS contexts
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      document.body.removeChild(ta);
    }
    onCopied(text);
  };

  const handleSubmitPartial = () => {
    const num = Number(amountText);
    if (!Number.isFinite(num) || num <= 0 || fromId === toId) return;
    onCreatePartialSettlement({
      clientRequestId: generateClientRequestId('stl'),
      fromMemberId: fromId,
      toMemberId: toId,
      baseAmountMinor: majorToMinor(num, room.baseCurrency),
      note: note.trim(),
      actorName: actorMember.name,
    });
    setAmountText('');
    setNote('');
    setPartialOpen(false);
  };

  return (
    <div className="space-y-3.5">
      {/* SIGNATURE: Boarding-Pass Net Settlement Card */}
      <div className="overflow-hidden rounded-[var(--radius-card)] bg-[var(--bg-surface)] shadow-[var(--shadow-card)]">
        <div className="flex items-end justify-between bg-[var(--bg-ticket-dark)] px-5 pb-4 pt-4 text-[var(--ink-on-dark)]">
          <div>
            <div className="font-mono text-[11px] tracking-widest opacity-70">
              {room.baseCurrency} · {room.members.length}P NET SETTLEMENT
            </div>
            <div className="mt-1 text-[18px] font-extrabold tracking-tight">AA 抵扣清账单</div>
          </div>
          <div className="flex items-center gap-3">
            <div className="tnum text-right">
              <strong className="block text-[22px] leading-none" data-testid="transfer-count">
                {transfers.length} 笔
              </strong>
              <span className="text-[11.5px] opacity-75">
                {transfers.length === 0 ? '全员已结清' : '已合并抵扣'}
              </span>
            </div>
            {onRefresh && (
              <button
                type="button"
                onClick={onRefresh}
                aria-label="刷新结算数据"
                className="pressable inline-flex h-8 w-8 items-center justify-center rounded-full bg-white/15 text-white"
              >
                <RefreshCw className={`h-3.5 w-3.5 ${refreshing ? 'animate-spin' : ''}`} />
              </button>
            )}
          </div>
        </div>

        <div className="ticket-tear">
          <div className="ticket-dash" />
        </div>

        <div className="space-y-3 px-4 pb-4 pt-1">
          {transfers.length === 0 ? (
            <div className="flex flex-col items-center gap-1.5 rounded-[var(--radius-inner)] bg-[var(--positive-soft)] py-6 text-center">
              <CheckCircle2 className="h-7 w-7 text-[var(--positive)]" strokeWidth={2} />
              <div className="text-[15px] font-extrabold text-[var(--positive)]">全员已结清</div>
              <div className="text-[12.5px] text-[var(--ink-secondary)]">
                当前无需相互转账，所有垫付已抵扣完毕
              </div>
            </div>
          ) : (
            transfers.map((tr) => (
              <div
                key={`${tr.fromMemberId}-${tr.toMemberId}`}
                className="flex items-center justify-between gap-2.5 rounded-[var(--radius-inner)] bg-[var(--bg-inset)] px-3.5 py-3"
              >
                <div className="min-w-0">
                  <div className="flex items-center gap-1.5 text-[14.5px] font-bold text-[var(--ink-primary)]">
                    <span>{tr.fromMemberName}</span>
                    <ArrowRight className="h-3.5 w-3.5 text-[var(--ink-muted)]" strokeWidth={2} />
                    <span>{tr.toMemberName}</span>
                  </div>
                  <div className="tnum mt-0.5 text-[17px] font-extrabold text-[var(--accent)]">
                    {formatMinorAmount(tr.baseAmountMinor, room.baseCurrency)}
                  </div>
                </div>
                <button
                  type="button"
                  disabled={submitting}
                  onClick={() => onMarkSettled(tr, generateClientRequestId('stl'))}
                  className="pressable shrink-0 rounded-[8px] border border-[var(--accent-border)] bg-[var(--bg-surface)] px-3 py-2 text-[12.5px] font-bold text-[var(--accent)] disabled:opacity-50"
                >
                  标记已结清
                </button>
              </div>
            ))
          )}

          <button
            type="button"
            onClick={handleCopyWeChat}
            className="pressable inline-flex w-full items-center justify-center gap-2 rounded-[var(--radius-inner)] bg-[var(--accent-solid)] py-3 text-[14.5px] font-bold text-[var(--accent-on)]"
          >
            <Copy className="h-4 w-4" strokeWidth={2} />
            复制清账单发微信群
          </button>
        </div>
      </div>

      {/* Member AA Balances */}
      <div className="rounded-[var(--radius-card)] bg-[var(--bg-surface)] px-4 py-3.5 shadow-[var(--shadow-card)]">
        <div className="mb-2 flex items-center justify-between">
          <span className="text-[13px] font-bold text-[var(--ink-secondary)]">成员 AA 垫付明细</span>
          <button
            type="button"
            onClick={() => setPartialOpen((v) => !v)}
            className="pressable inline-flex items-center gap-1 rounded-lg bg-[var(--accent-soft)] px-2.5 py-1 text-[12px] font-bold text-[var(--accent)]"
          >
            <Plus className="h-3.5 w-3.5" />
            记一笔部分还款
          </button>
        </div>

        {partialOpen && (
          <div className="mb-3 space-y-2.5 rounded-[var(--radius-inner)] border border-[var(--accent-border)] bg-[var(--bg-inset)] p-3">
            <div className="grid grid-cols-2 gap-2">
              <select
                aria-label="部分还款付款人"
                value={fromId}
                onChange={(e) => setFromId(e.target.value)}
                className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-2 text-[13px] font-bold"
              >
                {room.members.map((m) => (
                  <option key={m.id} value={m.id}>
                    {m.name}（付）
                  </option>
                ))}
              </select>
              <select
                aria-label="部分还款收款人"
                value={toId}
                onChange={(e) => setToId(e.target.value)}
                className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-2 text-[13px] font-bold"
              >
                {room.members.map((m) => (
                  <option key={m.id} value={m.id}>
                    {m.name}（收）
                  </option>
                ))}
              </select>
            </div>
            <div className="grid grid-cols-2 gap-2">
              <input
                type="number"
                inputMode="decimal"
                placeholder={`金额 (${room.baseCurrency})`}
                value={amountText}
                onChange={(e) => setAmountText(e.target.value)}
                className="tnum rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-2 text-[13.5px] font-bold outline-none"
              />
              <input
                placeholder="备注（选填）"
                value={note}
                onChange={(e) => setNote(e.target.value)}
                maxLength={200}
                className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-2 text-[13px] outline-none"
              />
            </div>
            {fromId === toId && (
              <div className="text-[12px] font-semibold text-[var(--negative)]">
                付款人与收款人不能是同一人
              </div>
            )}
            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setPartialOpen(false)}
                className="px-3 py-1.5 text-[12.5px] font-semibold text-[var(--ink-muted)]"
              >
                取消
              </button>
              <button
                type="button"
                disabled={submitting || !Number(amountText) || fromId === toId}
                onClick={handleSubmitPartial}
                className="pressable rounded-lg bg-[var(--accent-solid)] px-3.5 py-1.5 text-[12.5px] font-bold text-[var(--accent-on)] disabled:opacity-45"
              >
                保存还款
              </button>
            </div>
          </div>
        )}

        <div>
          {balances.map((b) => (
            <div
              key={b.memberId}
              className="flex items-center justify-between border-b border-[var(--border-subtle)] py-2.5 last:border-b-0"
            >
              <div>
                <div className="text-[14px] font-bold text-[var(--ink-primary)]">
                  {b.memberName}
                  {b.memberId === actorMember.id ? '（我）' : ''}
                </div>
                <div className="tnum mt-0.5 text-[11.5px] text-[var(--ink-muted)]">
                  垫付 {formatMinorAmount(b.paidMinor, room.baseCurrency)} · 应摊{' '}
                  {formatMinorAmount(b.owedMinor, room.baseCurrency)}
                  {b.sentRepayMinor > 0
                    ? ` · 已还 ${formatMinorAmount(b.sentRepayMinor, room.baseCurrency)}`
                    : ''}
                  {b.receivedRepayMinor > 0
                    ? ` · 已收 ${formatMinorAmount(b.receivedRepayMinor, room.baseCurrency)}`
                    : ''}
                </div>
              </div>
              <strong
                className="tnum text-[14.5px] font-extrabold"
                style={{
                  color:
                    b.netMinor > 0
                      ? 'var(--positive)'
                      : b.netMinor < 0
                        ? 'var(--negative)'
                        : 'var(--ink-muted)',
                }}
              >
                {formatMinorAmount(b.netMinor, room.baseCurrency, { signed: true })}
              </strong>
            </div>
          ))}
        </div>
      </div>

      {/* Isolated Settlement History */}
      {settlements.length > 0 && (
        <div className="rounded-[var(--radius-card)] bg-[var(--bg-surface)] px-4 py-3.5 shadow-[var(--shadow-card)]">
          <div className="mb-2 text-[13px] font-bold text-[var(--ink-secondary)]">
            已结清还款记录
          </div>
          <div className="divide-y divide-[var(--border-subtle)]">
            {settlements.map((st) => (
              <div key={st.id} className="py-2.5">
                <div className="flex items-center justify-between gap-2">
                  <div className="min-w-0">
                    <div className="text-[13.5px] font-bold text-[var(--ink-primary)]">
                      {memberName(st.fromMemberId)} → {memberName(st.toMemberId)}
                    </div>
                    <div className="mt-0.5 text-[11.5px] text-[var(--ink-muted)]">
                      由 {st.createdByName} 登记{st.note ? ` · ${st.note}` : ''}
                    </div>
                  </div>
                  <div className="flex items-center gap-2">
                    <strong className="tnum text-[14px] font-extrabold text-[var(--positive)]">
                      {formatMinorAmount(st.baseAmountMinor, room.baseCurrency)}
                    </strong>
                    <button
                      type="button"
                      onClick={() =>
                        setConfirmUndoId((prev) => (prev === st.id ? null : st.id))
                      }
                      className="pressable inline-flex items-center gap-1 rounded-md border border-[var(--border-subtle)] px-2 py-1 text-[11.5px] font-semibold text-[var(--ink-secondary)]"
                    >
                      <Undo2 className="h-3 w-3" />
                      撤销
                    </button>
                  </div>
                </div>
                {confirmUndoId === st.id && (
                  <div className="mt-2 flex items-center justify-between rounded-lg bg-[var(--negative-soft)] px-3 py-2 text-[12px]">
                    <span className="font-semibold text-[var(--negative)]">
                      确认撤销这笔还款记录？
                    </span>
                    <div className="flex gap-2">
                      <button
                        type="button"
                        onClick={() => setConfirmUndoId(null)}
                        className="font-semibold text-[var(--ink-secondary)]"
                      >
                        取消
                      </button>
                      <button
                        type="button"
                        disabled={submitting}
                        onClick={() => {
                          setConfirmUndoId(null);
                          onDeleteSettlement(st);
                        }}
                        className="rounded-md bg-[var(--negative)] px-2.5 py-1 font-bold text-white"
                      >
                        确认撤销
                      </button>
                    </div>
                  </div>
                )}
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
