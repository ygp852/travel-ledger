import { useCallback, useEffect, useRef, useState } from 'react';
import { BUILTIN_CURRENCIES, getCurrencyInfo } from '@shared/currencies';
import type { RoomSummaryDTO } from '@shared/schema';
import {
  CheckCircle2,
  ChevronRight,
  Loader2,
  Lock,
  Plus,
  ShieldCheck,
  Sparkles,
  Trash2,
  X,
} from 'lucide-react';
import laoyangAvatar from '../assets/avatar-laoyang.jpg';
import { AdminModal } from '../components/AdminModal';
import { AiConfigModal } from '../components/AiConfigModal';
import { VoiceTextarea } from '../components/VoiceTextarea';
import { ApiError, api } from '../lib/api';
import {
  loadRecentRooms,
  removeRecentRoom,
  saveActorMemberId,
  upsertRecentRoom,
} from '../lib/drafts';

interface HomeCreatePageProps {
  onRoomCreated: (roomToken: string) => void;
  onOpenRoom: (roomToken: string) => void;
}

export function HomeCreatePage({ onRoomCreated, onOpenRoom }: HomeCreatePageProps) {
  const [name, setName] = useState('');
  const [baseCurrency, setBaseCurrency] = useState('CNY');
  const [commonCurrencies, setCommonCurrencies] = useState<string[]>(['JPY']);
  const [defaultCurrency, setDefaultCurrency] = useState('JPY');
  const [members, setMembers] = useState<Array<{ name: string; aliasesText: string }>>([
    { name: '', aliasesText: '' },
    { name: '', aliasesText: '' },
  ]);
  const [pin, setPin] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [aiModalOpen, setAiModalOpen] = useState(false);
  const [adminModalOpen, setAdminModalOpen] = useState(false);
  const [aiConfigured, setAiConfigured] = useState(false);
  const [showAllCurrencies, setShowAllCurrencies] = useState(false);
  const [roomsList, setRoomsList] = useState<RoomSummaryDTO[]>(() =>
    loadRecentRooms().map((r) => ({
      id: r.id,
      name: r.name,
      baseCurrency: r.baseCurrency,
      defaultCurrency: r.defaultCurrency,
      memberCount: r.memberCount,
      hasPin: r.hasPin,
      createdAt: r.lastVisitedAt,
    })),
  );
  const [aiPromptText, setAiPromptText] = useState('');
  const [aiParsing, setAiParsing] = useState(false);
  const [autoFillCancelTick, setAutoFillCancelTick] = useState(0);
  const aiInputRef = useRef<HTMLTextAreaElement | null>(null);
  const [aiFillNotice, setAiFillNotice] = useState<{
    summary: string;
    notes: string[];
  } | null>(null);
  const [aiParseError, setAiParseError] = useState<string | null>(null);

  const mergeRecoveredRooms = useCallback((cloudRooms: RoomSummaryDTO[]) => {
    // Upsert newest cloud rooms into localStorage (oldest first so newest sits at top)
    const reversed = [...cloudRooms].reverse();
    for (const r of reversed) {
      upsertRecentRoom({
        id: r.id,
        name: r.name,
        baseCurrency: r.baseCurrency,
        defaultCurrency: r.defaultCurrency,
        memberCount: r.memberCount,
        hasPin: r.hasPin,
      });
    }
    setRoomsList(
      loadRecentRooms().map((r) => ({
        id: r.id,
        name: r.name,
        baseCurrency: r.baseCurrency,
        defaultCurrency: r.defaultCurrency,
        memberCount: r.memberCount,
        hasPin: r.hasPin,
        createdAt: r.lastVisitedAt,
      })),
    );
  }, []);

  useEffect(() => {
    const refreshHome = async () => {
      void api
        .getAiConfig()
        .then((res) => setAiConfigured(res.config.configured))
        .catch(() => {});

      const local = loadRecentRooms();
      if (local.length > 0) {
        void api
          .getRoomSummaries(local.map((r) => r.id))
          .then((res) => {
            // Sync live room names/counts for rooms this device already holds
            const validIds = new Set(res.rooms.map((r) => r.id));
            for (const old of local) {
              if (!validIds.has(old.id)) removeRecentRoom(old.id);
            }
            setRoomsList(res.rooms);
          })
          .catch(() => {});
      }

      // If this device already has an active owner admin session, silently keep cloud trips synced too
      void api
        .getAdminStatus()
        .then(async (st) => {
          if (st.configured && st.authenticated) {
            const { rooms } = await api.getAdminRooms();
            mergeRecoveredRooms(rooms);
          }
        })
        .catch(() => {});
    };
    void refreshHome();
    const onVisible = () => {
      if (document.visibilityState === 'visible') void refreshHome();
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => document.removeEventListener('visibilitychange', onVisible);
  }, [mergeRecoveredRooms]);

  const allForeign = BUILTIN_CURRENCIES.filter((c) => c.code !== baseCurrency);
  const topForeign = allForeign.slice(0, 8);
  const extraSelectedForeign = allForeign.filter(
    (c) =>
      commonCurrencies.includes(c.code) && !topForeign.some((t) => t.code === c.code),
  );
  const foreignChoices = showAllCurrencies
    ? allForeign
    : [...topForeign, ...extraSelectedForeign];

  const handleAiFillSetup = useCallback(
    async (overrideText?: string) => {
      if (aiParsing) return;
      const raw = (overrideText ?? aiInputRef.current?.value ?? aiPromptText).trim();
      if (!raw) {
        setAiParseError('先说一句这次去哪玩、和谁一起，再点 AI 自动填入');
        return;
      }
      setAutoFillCancelTick((n) => n + 1);
      setAiParsing(true);
      setAiParseError(null);
      setAiFillNotice(null);
      setErrorMsg(null);
      try {
        const { setup } = await api.parseRoomSetup({
          text: raw,
          defaultSelfName: '老杨',
        });
        setName(setup.name);
        setBaseCurrency(setup.baseCurrency);
        setCommonCurrencies(setup.commonCurrencies);
        setDefaultCurrency(setup.defaultCurrency);
        setMembers(
          setup.members.map((m) => ({
            name: m.name,
            aliasesText: m.aliases.join('、'),
          })),
        );
        setPin(setup.pin);
        const validMemberCount = setup.members.filter((m) => m.name.trim()).length;
        const baseName = getCurrencyInfo(setup.baseCurrency)?.name ?? setup.baseCurrency;
        const currencyText =
          setup.commonCurrencies.length > 0
            ? `${setup.defaultCurrency} 等 ${setup.commonCurrencies.length} 种外币`
            : `${setup.baseCurrency} ${baseName}`;
        setAiFillNotice({
          summary: `已自动填好「${setup.name}」（${currencyText} · ${validMemberCount} 位成员），核对无误点最下方创建即可`,
          notes: setup.notes,
        });
      } catch (err) {
        setAiParseError(
          err instanceof ApiError ? err.message : 'AI 解析失败，请稍后重试或直接手动填写',
        );
      } finally {
        setAiParsing(false);
      }
    },
    [aiParsing, aiPromptText],
  );

  const toggleForeign = (code: string) => {
    setCommonCurrencies((prev) => {
      const next = prev.includes(code) ? prev.filter((c) => c !== code) : [...prev, code];
      if (!next.includes(defaultCurrency) && defaultCurrency !== baseCurrency) {
        setDefaultCurrency(next[0] ?? baseCurrency);
      }
      return next;
    });
  };

  const fillExample = () => {
    setName('东京红叶四人行');
    setBaseCurrency('CNY');
    setCommonCurrencies(['JPY', 'USD']);
    setDefaultCurrency('JPY');
    setMembers([
      { name: '林屿', aliasesText: '阿屿' },
      { name: '王明', aliasesText: '老王' },
      { name: '周小李', aliasesText: '小李' },
      { name: '陈美琪', aliasesText: '小美' },
    ]);
    setPin('2026');
    setErrorMsg(null);
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrorMsg(null);
    const cleanedMembers = members
      .filter((m) => m.name.trim() !== '')
      .map((m) => ({
        name: m.name.trim(),
        aliases: m.aliasesText
          .split(/[,，、\s]+/)
          .map((a) => a.trim())
          .filter(Boolean),
      }));

    if (!name.trim()) {
      setErrorMsg('请填写旅行名称');
      return;
    }
    if (cleanedMembers.length < 2) {
      setErrorMsg('至少填写 2 位同行成员');
      return;
    }
    if (pin && pin.length !== 4) {
      setErrorMsg('房间口令需为 4 位数字，或留空不设口令');
      return;
    }

    setSubmitting(true);
    try {
      const { room } = await api.createRoom({
        name: name.trim(),
        baseCurrency,
        commonCurrencies,
        defaultCurrency,
        members: cleanedMembers,
        pin: pin || undefined,
      });
      if (room.members[0]) {
        saveActorMemberId(room.id, room.members[0].id);
      }
      upsertRecentRoom({
        id: room.id,
        name: room.name,
        baseCurrency: room.baseCurrency,
        defaultCurrency: room.defaultCurrency,
        memberCount: room.members.length,
        hasPin: room.hasPin,
      });
      onRoomCreated(room.id);
    } catch (err) {
      setErrorMsg(err instanceof ApiError ? err.message : '创建房间失败，请稍后重试');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="mx-auto flex min-h-dvh w-full max-w-[430px] flex-col px-5 pb-10 pt-8">
      <div className="mb-6 flex items-start justify-between gap-3">
        <div className="min-w-0">
          <div className="mb-3 flex items-center gap-3">
            <img
              src={laoyangAvatar}
              alt="老杨旅行记账"
              className="h-14 w-14 shrink-0 rounded-[16px] border border-[var(--border-subtle)] bg-[#F5F3EE] object-cover shadow-[var(--shadow-card)]"
            />
            <div className="min-w-0">
              <div className="text-[11px] font-bold tracking-[0.06em] text-[var(--accent)]">
                TRAVEL LEDGER
              </div>
              <h1 className="whitespace-nowrap text-[21px] font-extrabold leading-tight tracking-tight text-[var(--ink-primary)]">
                老杨旅行记账
              </h1>
            </div>
          </div>
          <p className="text-[13.5px] text-[var(--ink-secondary)]">
            免注册发链接联机记账，语音一句话自动拆账抵扣
          </p>
        </div>
        <div className="flex shrink-0 flex-col items-end gap-1.5">
          <button
            type="button"
            onClick={() => setAdminModalOpen(true)}
            aria-label="房主管理与云端找回"
            className="pressable inline-flex items-center gap-1 rounded-full border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-1.5 text-[12px] font-bold text-[var(--ink-secondary)] shadow-2xs"
          >
            <ShieldCheck className="h-3.5 w-3.5 text-[var(--accent)]" />
            管理
          </button>
          <button
            type="button"
            onClick={fillExample}
            className="pressable rounded-full border border-[var(--accent-border)] bg-[var(--accent-soft)] px-3 py-1.5 text-[12px] font-bold text-[var(--accent)]"
          >
            填入示例
          </button>
        </div>
      </div>

      {/* Privacy-Safe Local + Owner-Synced Trips List */}
      {roomsList.length > 0 && (
        <section
          aria-label="我的旅行账本"
          className="mb-4 rounded-[var(--radius-card)] bg-[var(--bg-surface)] p-4 shadow-[var(--shadow-card)]"
        >
          <div className="mb-2.5 flex items-center justify-between">
            <h2 className="text-[13.5px] font-extrabold text-[var(--ink-primary)]">
              我的旅行账本（{roomsList.length}）
            </h2>
            <span className="text-[11.5px] font-semibold text-[var(--ink-muted)]">
              点一下进入
            </span>
          </div>
          <div className="space-y-2">
            {roomsList.map((r) => (
              <div
                key={r.id}
                className="flex items-center gap-1 rounded-[12px] border border-[var(--border-subtle)] bg-[var(--bg-inset)] p-1"
              >
                <button
                  type="button"
                  onClick={() => onOpenRoom(r.id)}
                  className="pressable flex min-w-0 flex-1 items-center justify-between gap-2 rounded-[10px] px-2.5 py-2 text-left"
                >
                  <div className="min-w-0">
                    <div className="flex items-center gap-1.5">
                      <span className="truncate text-[14.5px] font-extrabold text-[var(--ink-primary)]">
                        {r.name}
                      </span>
                      {r.hasPin && (
                        <Lock className="h-3.5 w-3.5 shrink-0 text-[var(--ink-muted)]" />
                      )}
                    </div>
                    <div className="mt-0.5 text-[11.5px] font-semibold text-[var(--ink-muted)]">
                      {r.memberCount} 人 · 默认 {r.defaultCurrency}
                      {r.createdAt ? ` · ${r.createdAt.slice(5, 10)}` : ''}
                    </div>
                  </div>
                  <ChevronRight className="h-4 w-4 shrink-0 text-[var(--accent)]" />
                </button>
                <button
                  type="button"
                  onClick={() => {
                    const updated = removeRecentRoom(r.id);
                    setRoomsList(
                      updated.map((item) => ({
                        id: item.id,
                        name: item.name,
                        baseCurrency: item.baseCurrency,
                        defaultCurrency: item.defaultCurrency,
                        memberCount: item.memberCount,
                        hasPin: item.hasPin,
                        createdAt: item.lastVisitedAt,
                      })),
                    );
                  }}
                  aria-label={`从本机列表移除 ${r.name}`}
                  className="pressable rounded-[8px] p-2 text-[var(--ink-muted)] hover:text-[var(--negative)]"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              </div>
            ))}
          </div>
        </section>
      )}

      {/* One-Sentence AI Room Setup Card */}
      <section
        aria-label="一句话 AI 自动建账本"
        className="mb-4 rounded-[var(--radius-card)] border border-[var(--accent-border)] bg-[var(--bg-surface)] p-4 shadow-[var(--shadow-card)]"
      >
        <div className="mb-2 flex items-center gap-1.5 text-[13.5px] font-extrabold text-[var(--ink-primary)]">
          <Sparkles className="h-4 w-4 text-[var(--accent)]" />
          <span>一句话 AI 自动建账本</span>
        </div>

        <VoiceTextarea
          inputRef={aiInputRef}
          rows={2}
          maxHeightPx={128}
          disabled={aiParsing}
          value={aiPromptText}
          onValueChange={(next) => {
            setAiPromptText(next);
            if (aiParseError) setAiParseError(null);
          }}
          onSubmitText={(text) => {
            void handleAiFillSetup(text);
          }}
          autoSubmitEnabled={aiConfigured && !aiParsing && !name.trim()}
          autoSubmitDelayMs={2600}
          minAutoSubmitLength={10}
          cancelSignal={autoFillCancelTick}
          ariaLabel="一句话 AI 建账本输入框"
          placeholder="直接用语音说去哪、和谁一起，说完自动帮你填好"
          className="w-full resize-none rounded-[var(--radius-inner)] border border-[var(--border-subtle)] bg-[var(--bg-inset)] px-3 py-2.5 text-[14px] leading-relaxed text-[var(--ink-primary)] outline-none placeholder:text-[var(--ink-muted)] focus:border-[var(--accent)] focus:bg-[var(--bg-surface)] disabled:opacity-60"
        />

        <div className="mt-2 flex flex-wrap items-center gap-1.5">
          {[
            { label: '日本东京', text: '下周我和老王、小李、小美去日本东京玩五天，口令 2026' },
            { label: '泰国清迈', text: '我和老婆还有阿强去泰国清迈玩，平时花泰铢，也带点美元' },
            { label: '云南自驾', text: '国庆我和大伟、小周、阿琳去云南自驾游一周' },
          ].map((ex) => (
            <button
              key={ex.label}
              type="button"
              onClick={() => {
                setAiPromptText(ex.text);
                setAiParseError(null);
              }}
              className="pressable rounded-full border border-[var(--border-subtle)] bg-[var(--bg-inset)] px-2.5 py-1 text-[11.5px] font-semibold text-[var(--ink-secondary)]"
            >
              试一句：{ex.label}
            </button>
          ))}
        </div>

        {aiParseError && (
          <div className="mt-2.5 flex items-center justify-between gap-2 rounded-[10px] bg-[var(--warn-soft)] px-3 py-2 text-[12.5px] font-bold text-[var(--warn)]">
            <span className="min-w-0 flex-1">{aiParseError}</span>
            {!aiConfigured && (
              <button
                type="button"
                onClick={() => setAdminModalOpen(true)}
                className="pressable shrink-0 rounded-full bg-[var(--accent-solid)] px-2.5 py-1 text-[11.5px] font-bold text-[var(--accent-on)]"
              >
                去配置 AI
              </button>
            )}
          </div>
        )}

        {aiFillNotice && (
          <div className="mt-2.5 rounded-[10px] border border-[var(--positive)]/25 bg-[var(--positive-soft)] px-3 py-2 text-[12.5px] font-bold text-[var(--positive)]">
            <div className="flex items-start gap-1.5">
              <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0" />
              <span>{aiFillNotice.summary}</span>
            </div>
            {aiFillNotice.notes.map((n, i) => (
              <div key={i} className="mt-1 pl-5 text-[12px] font-semibold text-[var(--warn)]">
                • {n}
              </div>
            ))}
          </div>
        )}

        <button
          type="button"
          disabled={aiParsing || !aiPromptText.trim()}
          onClick={() => void handleAiFillSetup()}
          className="pressable mt-2.5 inline-flex w-full items-center justify-center gap-1.5 rounded-[12px] bg-[var(--accent)] py-2.5 text-[14px] font-bold text-white disabled:opacity-45"
        >
          {aiParsing ? (
            <>
              <Loader2 className="h-4 w-4 animate-spin" />
              <span>AI 正在识别行程、币种和朋友…</span>
            </>
          ) : (
            <>
              <Sparkles className="h-4 w-4" />
              <span>AI 自动填入下方账本</span>
            </>
          )}
        </button>
      </section>

      <form
        onSubmit={handleSubmit}
        className="space-y-4 rounded-[var(--radius-card)] bg-[var(--bg-surface)] p-5 shadow-[var(--shadow-card)]"
      >
        {errorMsg && (
          <div className="rounded-[10px] bg-[var(--negative-soft)] px-3 py-2 text-[13px] font-bold text-[var(--negative)]">
            {errorMsg}
          </div>
        )}

        <div>
          <label
            htmlFor="trip-name"
            className="mb-1.5 block text-[12.5px] font-bold text-[var(--ink-secondary)]"
          >
            旅行名称
          </label>
          <input
            id="trip-name"
            value={name}
            onChange={(e) => setName(e.target.value)}
            maxLength={30}
            placeholder="如：东京红叶四人行"
            className="w-full rounded-[var(--radius-inner)] border border-[var(--border-subtle)] bg-[var(--bg-inset)] px-3.5 py-2.5 text-[15px] font-bold text-[var(--ink-primary)] outline-none focus:border-[var(--accent)] focus:bg-[var(--bg-surface)]"
          />
        </div>

        <div className="grid grid-cols-2 gap-2.5">
          <div>
            <label
              htmlFor="base-currency"
              className="mb-1.5 block text-[12.5px] font-bold text-[var(--ink-secondary)]"
            >
              结算本位币
            </label>
            <select
              id="base-currency"
              value={baseCurrency}
              onChange={(e) => {
                const next = e.target.value;
                setBaseCurrency(next);
                setCommonCurrencies((prev) => prev.filter((c) => c !== next));
                if (defaultCurrency === baseCurrency) setDefaultCurrency(next);
              }}
              className="w-full rounded-[var(--radius-inner)] border border-[var(--border-subtle)] bg-[var(--bg-inset)] px-3 py-2.5 text-[14px] font-bold"
            >
              {BUILTIN_CURRENCIES.map((c) => (
                <option key={c.code} value={c.code}>
                  {c.code} {c.name}
                </option>
              ))}
            </select>
          </div>

          <div>
            <label
              htmlFor="default-currency"
              className="mb-1.5 block text-[12.5px] font-bold text-[var(--ink-secondary)]"
            >
              默认消费币种
            </label>
            <select
              id="default-currency"
              value={defaultCurrency}
              onChange={(e) => setDefaultCurrency(e.target.value)}
              className="w-full rounded-[var(--radius-inner)] border border-[var(--border-subtle)] bg-[var(--bg-inset)] px-3 py-2.5 text-[14px] font-bold"
            >
              {[baseCurrency, ...commonCurrencies].map((code) => (
                <option key={code} value={code}>
                  {code}
                </option>
              ))}
            </select>
          </div>
        </div>

        <div>
          <div className="mb-1.5 flex items-center justify-between">
            <span className="text-[12.5px] font-bold text-[var(--ink-secondary)]">
              常用外币（可多选）
            </span>
            {allForeign.length > topForeign.length && (
              <button
                type="button"
                onClick={() => setShowAllCurrencies((v) => !v)}
                className="text-[12px] font-bold text-[var(--accent)]"
              >
                {showAllCurrencies ? '收起' : `更多币种（共 ${allForeign.length} 种）`}
              </button>
            )}
          </div>
          <div className="flex flex-wrap gap-1.5">
            {foreignChoices.map((c) => {
              const active = commonCurrencies.includes(c.code);
              return (
                <button
                  key={c.code}
                  type="button"
                  onClick={() => toggleForeign(c.code)}
                  className={`pressable rounded-[10px] border px-2.5 py-1.5 text-[12.5px] font-bold ${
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
        </div>

        <div>
          <div className="mb-2 flex items-center justify-between">
            <span className="text-[12.5px] font-bold text-[var(--ink-secondary)]">
              同行成员与外号（2–12 人）
            </span>
            {members.length < 12 && (
              <button
                type="button"
                onClick={() => setMembers((prev) => [...prev, { name: '', aliasesText: '' }])}
                className="pressable inline-flex items-center gap-0.5 text-[12.5px] font-bold text-[var(--accent)]"
              >
                <Plus className="h-3.5 w-3.5" /> 加成员
              </button>
            )}
          </div>
          <div className="space-y-2">
            {members.map((m, idx) => (
              <div key={idx} className="flex items-center gap-1.5">
                <input
                  value={m.name}
                  onChange={(e) =>
                    setMembers((prev) =>
                      prev.map((row, i) => (i === idx ? { ...row, name: e.target.value } : row)),
                    )
                  }
                  placeholder={`成员 ${idx + 1} 姓名`}
                  maxLength={16}
                  className="w-28 rounded-[10px] border border-[var(--border-subtle)] bg-[var(--bg-inset)] px-2.5 py-2 text-[13.5px] font-bold outline-none focus:border-[var(--accent)] focus:bg-[var(--bg-surface)]"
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
                  placeholder="外号（选填，逗号分）"
                  className="min-w-0 flex-1 rounded-[10px] border border-[var(--border-subtle)] bg-[var(--bg-inset)] px-2.5 py-2 text-[13px] outline-none focus:border-[var(--accent)] focus:bg-[var(--bg-surface)]"
                />
                <button
                  type="button"
                  disabled={members.length <= 2}
                  onClick={() => setMembers((prev) => prev.filter((_, i) => i !== idx))}
                  className="p-1.5 text-[var(--ink-muted)] disabled:opacity-30"
                  aria-label="删除成员行"
                >
                  <Trash2 className="h-4 w-4" />
                </button>
              </div>
            ))}
          </div>
        </div>

        <div>
          <label
            htmlFor="room-pin"
            className="mb-1.5 block text-[12.5px] font-bold text-[var(--ink-secondary)]"
          >
            可选 4 位房间口令（防误进，留空则直进）
          </label>
          <input
            id="room-pin"
            type="text"
            inputMode="numeric"
            maxLength={4}
            value={pin}
            onChange={(e) => setPin(e.target.value.replace(/\D/g, '').slice(0, 4))}
            placeholder="例如 2026"
            className="tnum w-full rounded-[var(--radius-inner)] border border-[var(--border-subtle)] bg-[var(--bg-inset)] px-3.5 py-2.5 text-[15px] font-bold tracking-widest outline-none focus:border-[var(--accent)] focus:bg-[var(--bg-surface)]"
          />
        </div>

        <button
          type="submit"
          disabled={submitting}
          className="pressable mt-2 w-full rounded-[14px] bg-[var(--accent-solid)] py-3.5 text-[15px] font-bold text-[var(--accent-on)] disabled:opacity-50"
        >
          {submitting ? '正在创建…' : '创建并进入旅行账本'}
        </button>
      </form>

      {adminModalOpen && (
        <AdminModal
          onClose={() => setAdminModalOpen(false)}
          onRecoveredRooms={mergeRecoveredRooms}
          onOpenAiConfig={() => {
            setAdminModalOpen(false);
            setAiModalOpen(true);
          }}
        />
      )}

      {aiModalOpen && (
        <AiConfigModal
          onClose={() => setAiModalOpen(false)}
          onStatusChange={(ok) => setAiConfigured(ok)}
        />
      )}
    </div>
  );
}
