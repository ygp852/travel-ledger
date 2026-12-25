import { useState } from 'react';
import { BUILTIN_CURRENCIES } from '@shared/currencies';
import type { RoomMetaDTO } from '@shared/schema';
import { Copy, Plus, Trash2, X } from 'lucide-react';

interface SettingsDrawerProps {
  room: RoomMetaDTO;
  submitting: boolean;
  errorMsg: string | null;
  onClose: () => void;
  onSave: (payload: Record<string, unknown>) => void;
  onCopyLink: () => void;
}

export function SettingsDrawer({
  room,
  submitting,
  errorMsg,
  onClose,
  onSave,
  onCopyLink,
}: SettingsDrawerProps) {
  const [name, setName] = useState(room.name);
  const [defaultCurrency, setDefaultCurrency] = useState(room.defaultCurrency);
  const [commonCurrencies, setCommonCurrencies] = useState<string[]>(room.commonCurrencies);
  const [members, setMembers] = useState<Array<{ id?: string; name: string; aliasesText: string }>>(
    room.members.map((m) => ({
      id: m.id,
      name: m.name,
      aliasesText: m.aliases.join('，'),
    })),
  );
  const [customRatesText, setCustomRatesText] = useState<Record<string, string>>(() => {
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(room.customRates)) {
      out[k] = String(v);
    }
    return out;
  });
  const [pinMode, setPinMode] = useState<'keep' | 'set' | 'disable'>('keep');
  const [newPin, setNewPin] = useState('');
  const [showAllCurrencies, setShowAllCurrencies] = useState(false);

  const toggleCommonCurrency = (code: string) => {
    if (code === room.baseCurrency) return;
    setCommonCurrencies((prev) => {
      const next = prev.includes(code) ? prev.filter((c) => c !== code) : [...prev, code];
      if (!next.includes(defaultCurrency) && defaultCurrency !== room.baseCurrency) {
        setDefaultCurrency(next[0] ?? room.baseCurrency);
      }
      return next;
    });
  };

  const handleSave = () => {
    const customRates: Record<string, number | null> = {};
    const trackedCodes = new Set([...commonCurrencies, ...Object.keys(room.customRates)]);
    for (const code of trackedCodes) {
      if (code === room.baseCurrency) continue;
      const raw = (customRatesText[code] ?? '').trim();
      if (!raw) {
        customRates[code] = null;
      } else {
        const num = Number(raw);
        if (Number.isFinite(num) && num > 0) {
          customRates[code] = num;
        }
      }
    }

    const pinAction =
      pinMode === 'set'
        ? { type: 'set', pin: newPin.trim() }
        : pinMode === 'disable'
          ? { type: 'disable' }
          : { type: 'keep' };

    onSave({
      name: name.trim(),
      defaultCurrency,
      commonCurrencies,
      members: members
        .filter((m) => m.name.trim() !== '')
        .map((m) => ({
          id: m.id,
          name: m.name.trim(),
          aliases: m.aliasesText
            .split(/[,，、\s]+/)
            .map((a) => a.trim())
            .filter(Boolean),
        })),
      customRates,
      pinAction,
    });
  };

  const foreignOptions = BUILTIN_CURRENCIES.filter((c) => c.code !== room.baseCurrency);

  return (
    <div
      className="fixed inset-0 z-40 flex items-end justify-center bg-[#101828]/45"
      onClick={onClose}
      role="dialog"
      aria-modal="true"
      aria-label="行程设置"
    >
      <div
        className="w-full max-w-[430px] max-h-[88dvh] overflow-y-auto rounded-t-[24px] bg-[var(--bg-surface)] px-5 pb-[max(1.5rem,env(safe-area-inset-bottom))] pt-3 shadow-[var(--shadow-sheet)]"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="mx-auto mb-3 h-1 w-9 rounded-full bg-[var(--border-strong)]" />

        <div className="mb-3 flex items-center justify-between">
          <h2 className="text-[17px] font-extrabold text-[var(--ink-primary)]">行程设置</h2>
          <button
            type="button"
            onClick={onClose}
            className="pressable inline-flex h-8 w-8 items-center justify-center rounded-full text-[var(--ink-muted)]"
            aria-label="关闭设置"
          >
            <X className="h-5 w-5" strokeWidth={1.8} />
          </button>
        </div>

        {errorMsg && (
          <div className="mb-3 rounded-[10px] bg-[var(--negative-soft)] px-3 py-2 text-[13px] font-semibold text-[var(--negative)]">
            {errorMsg}
          </div>
        )}

        <div className="space-y-4">
          <button
            type="button"
            onClick={onCopyLink}
            className="pressable inline-flex w-full items-center justify-center gap-1.5 rounded-[12px] border border-[var(--accent-border)] bg-[var(--accent-soft)] py-2.5 text-[13px] font-bold text-[var(--accent)]"
          >
            <Copy className="h-4 w-4" />
            复制房间链接发到微信群
          </button>

          <div>
            <label className="mb-1.5 block text-[12px] font-bold text-[var(--ink-secondary)]">
              旅行名称
            </label>
            <input
              value={name}
              onChange={(e) => setName(e.target.value)}
              maxLength={30}
              className="w-full rounded-[10px] border border-[var(--border-subtle)] bg-[var(--bg-inset)] px-3 py-2.5 text-[14.5px] font-bold outline-none"
            />
          </div>

          {/* Members & Aliases */}
          <div>
            <div className="mb-2 flex items-center justify-between">
              <span className="text-[12px] font-bold text-[var(--ink-secondary)]">
                同行成员与外号（2–12 人）
              </span>
              {members.length < 12 && (
                <button
                  type="button"
                  onClick={() =>
                    setMembers((prev) => [...prev, { name: '', aliasesText: '' }])
                  }
                  className="inline-flex items-center gap-0.5 text-[12px] font-bold text-[var(--accent)]"
                >
                  <Plus className="h-3.5 w-3.5" /> 添加成员
                </button>
              )}
            </div>
            <div className="space-y-2">
              {members.map((m, idx) => (
                <div key={m.id ?? `new-${idx}`} className="flex items-center gap-1.5">
                  <input
                    value={m.name}
                    onChange={(e) =>
                      setMembers((prev) =>
                        prev.map((row, i) => (i === idx ? { ...row, name: e.target.value } : row)),
                      )
                    }
                    placeholder="姓名"
                    maxLength={16}
                    className="w-24 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-inset)] px-2.5 py-2 text-[13.5px] font-bold outline-none"
                  />
                  <input
                    value={m.aliasesText}
                    onChange={(e) =>
                      setMembers((prev) =>
                        prev.map((row, i) =>
                          i === idx ? { ...row, aliasesText: e.target.value } : row,
                        ),
                      )
                    }
                    placeholder="外号（逗号分隔）"
                    className="min-w-0 flex-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-inset)] px-2.5 py-2 text-[13px] outline-none"
                  />
                  <button
                    type="button"
                    disabled={members.length <= 2}
                    onClick={() => setMembers((prev) => prev.filter((_, i) => i !== idx))}
                    className="p-1.5 text-[var(--ink-muted)] disabled:opacity-30"
                    aria-label="移除成员"
                  >
                    <Trash2 className="h-4 w-4" />
                  </button>
                </div>
              ))}
            </div>
          </div>

          {/* Currencies & Room Custom Rates */}
          <div>
            <label className="mb-1.5 block text-[12px] font-bold text-[var(--ink-secondary)]">
              默认消费币种（结算本位币：{room.baseCurrency}）
            </label>
            <select
              value={defaultCurrency}
              onChange={(e) => setDefaultCurrency(e.target.value)}
              className="w-full rounded-[10px] border border-[var(--border-subtle)] bg-[var(--bg-inset)] px-3 py-2 text-[14px] font-bold"
            >
              {[room.baseCurrency, ...commonCurrencies].map((code) => (
                <option key={code} value={code}>
                  {code}
                </option>
              ))}
            </select>

            <div className="mt-2.5 flex items-center justify-between">
              <span className="text-[11.5px] font-semibold text-[var(--ink-muted)]">
                常用外币（点击勾选或取消）
              </span>
              {foreignOptions.length > 8 && (
                <button
                  type="button"
                  onClick={() => setShowAllCurrencies((v) => !v)}
                  className="text-[11.5px] font-bold text-[var(--accent)]"
                >
                  {showAllCurrencies ? '收起' : `更多币种（共 ${foreignOptions.length} 种）`}
                </button>
              )}
            </div>
            <div className="mt-1.5 flex flex-wrap gap-1.5">
              {(showAllCurrencies
                ? foreignOptions
                : [
                    ...foreignOptions.slice(0, 8),
                    ...foreignOptions
                      .slice(8)
                      .filter((c) => commonCurrencies.includes(c.code)),
                  ]
              ).map((c) => {
                const active = commonCurrencies.includes(c.code);
                return (
                  <button
                    key={c.code}
                    type="button"
                    onClick={() => toggleCommonCurrency(c.code)}
                    className={`pressable rounded-lg border px-2.5 py-1 text-[12px] font-bold ${
                      active
                        ? 'border-[var(--accent-border)] bg-[var(--accent-soft)] text-[var(--accent)]'
                        : 'border-[var(--border-subtle)] bg-[var(--bg-inset)] text-[var(--ink-secondary)]'
                    }`}
                  >
                    {c.code} {c.name}
                  </button>
                );
              })}
            </div>

            {commonCurrencies.length > 0 && (
              <div className="mt-3 space-y-2">
                <div className="text-[12px] font-bold text-[var(--ink-secondary)]">
                  房间自定义参考汇率（仅对新账单生效，留空用实时缓存）
                </div>
                {commonCurrencies.map((code) => (
                  <div
                    key={code}
                    className="flex items-center justify-between rounded-lg bg-[var(--bg-inset)] px-3 py-2 text-[13px]"
                  >
                    <span className="font-bold">
                      1 {code} = ? {room.baseCurrency}
                    </span>
                    <input
                      type="number"
                      inputMode="decimal"
                      step="0.0001"
                      aria-label={`自定义 ${code} 汇率`}
                      value={customRatesText[code] ?? ''}
                      onChange={(e) =>
                        setCustomRatesText((prev) => ({ ...prev, [code]: e.target.value }))
                      }
                      placeholder="自动汇率"
                      className="tnum w-28 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-1 text-right font-bold outline-none"
                    />
                  </div>
                ))}
              </div>
            )}
          </div>

          {/* 4-digit PIN */}
          <div>
            <div className="mb-1.5 text-[12px] font-bold text-[var(--ink-secondary)]">
              4 位房间口令（当前：{room.hasPin ? '已开启' : '未开启'}）
            </div>
            <div className="flex gap-1.5">
              <button
                type="button"
                onClick={() => setPinMode('keep')}
                className={`rounded-lg border px-3 py-1.5 text-[12px] font-bold ${
                  pinMode === 'keep'
                    ? 'border-[var(--accent-border)] bg-[var(--accent-soft)] text-[var(--accent)]'
                    : 'border-[var(--border-subtle)] bg-[var(--bg-inset)] text-[var(--ink-secondary)]'
                }`}
              >
                保持不变
              </button>
              <button
                type="button"
                onClick={() => setPinMode('set')}
                className={`rounded-lg border px-3 py-1.5 text-[12px] font-bold ${
                  pinMode === 'set'
                    ? 'border-[var(--accent-border)] bg-[var(--accent-soft)] text-[var(--accent)]'
                    : 'border-[var(--border-subtle)] bg-[var(--bg-inset)] text-[var(--ink-secondary)]'
                }`}
              >
                {room.hasPin ? '修改口令' : '开启口令'}
              </button>
              {room.hasPin && (
                <button
                  type="button"
                  onClick={() => setPinMode('disable')}
                  className={`rounded-lg border px-3 py-1.5 text-[12px] font-bold ${
                    pinMode === 'disable'
                      ? 'border-[var(--negative)]/40 bg-[var(--negative-soft)] text-[var(--negative)]'
                      : 'border-[var(--border-subtle)] bg-[var(--bg-inset)] text-[var(--ink-secondary)]'
                  }`}
                >
                  关闭口令
                </button>
              )}
            </div>
            {pinMode === 'set' && (
              <input
                type="text"
                inputMode="numeric"
                maxLength={4}
                placeholder="输入新的 4 位数字口令"
                value={newPin}
                onChange={(e) => setNewPin(e.target.value.replace(/\D/g, '').slice(0, 4))}
                className="tnum mt-2 w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-inset)] px-3 py-2 text-[14.5px] font-bold tracking-widest outline-none"
              />
            )}
          </div>

          <button
            type="button"
            disabled={submitting || (pinMode === 'set' && newPin.length !== 4)}
            onClick={handleSave}
            className="pressable w-full rounded-[12px] bg-[var(--accent-solid)] py-3.5 text-[15px] font-bold text-[var(--accent-on)] disabled:opacity-45"
          >
            {submitting ? '保存中…' : '保存行程设置'}
          </button>
        </div>
      </div>
    </div>
  );
}
