import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { formatMinorAmount } from '@shared/currencies';
import { computeAnalytics } from '@shared/ledger-math';
import {
  EXPENSE_CATEGORIES,
  type ExpenseCategory,
  type ExpenseDTO,
  type LedgerSnapshotDTO,
  type ParsedDraftDTO,
  type SettlementDTO,
  type SuggestedTransferDTO,
} from '@shared/schema';
import {
  Check,
  ChevronDown,
  ChevronLeft,
  CreditCard,
  FileText,
  Lock,
  Mic,
  PieChart as PieChartIcon,
  RefreshCw,
  Send,
  Settings,
  Share2,
  Trash2,
  WifiOff,
} from 'lucide-react';
import laoyangAvatar from '../assets/avatar-laoyang.jpg';
import { AnalyticsTab } from '../components/AnalyticsTab';
import { ConfirmSheet } from '../components/ConfirmSheet';
import { ManualSheet } from '../components/ManualSheet';
import { SettingsDrawer } from '../components/SettingsDrawer';
import { SettlementTab } from '../components/SettlementTab';
import { VoiceTextarea } from '../components/VoiceTextarea';
import { ApiError, api, generateClientRequestId } from '../lib/api';
import { appPath } from '../lib/base';
import {
  loadActorMemberId,
  loadOfflineDrafts,
  removeOfflineDraft,
  saveActorMemberId,
  saveOfflineDraft,
  upsertRecentRoom,
  type OfflineDraftItem,
} from '../lib/drafts';
import {
  CATEGORY_COLOR_VAR,
  SPLIT_MODE_LABELS,
  formatDayHeading,
  getLocalDateString,
} from '../lib/format';

interface RoomPageProps {
  token: string;
  onGoHome: () => void;
}

type ActiveTab = 'ledger' | 'analytics' | 'settle';

export function RoomPage({ token, onGoHome }: RoomPageProps) {
  const [phase, setPhase] = useState<'loading' | 'not_found' | 'pin' | 'claim' | 'ready'>(
    'loading',
  );
  const [snapshot, setSnapshot] = useState<LedgerSnapshotDTO | null>(null);
  const [actorMemberId, setActorMemberId] = useState<string | null>(() => loadActorMemberId(token));

  // PIN gate state
  const [pinInput, setPinInput] = useState('');
  const [pinError, setPinError] = useState<string | null>(null);
  const [pinSubmitting, setPinSubmitting] = useState(false);

  // Main UI state
  const [activeTab, setActiveTab] = useState<ActiveTab>('ledger');
  const [onlyMine, setOnlyMine] = useState(false);
  const [filterCategory, setFilterCategory] = useState<ExpenseCategory | 'all'>('all');
  const [filterMemberId, setFilterMemberId] = useState<string>('all');
  const [refreshing, setRefreshing] = useState(false);
  const [identityPickerOpen, setIdentityPickerOpen] = useState(false);

  // Voice / Parse bar state
  const [voiceText, setVoiceText] = useState('');
  const [parsing, setParsing] = useState(false);
  const [autoParseCancelTick, setAutoParseCancelTick] = useState(0);
  const voiceInputRef = useRef<HTMLTextAreaElement | null>(null);
  const [parseFallbackBanner, setParseFallbackBanner] = useState<string | null>(null);
  const [activeDraft, setActiveDraft] = useState<{
    draft: ParsedDraftDTO;
    clientRequestId: string;
    revision: number;
  } | null>(null);
  const [sheetError, setSheetError] = useState<string | null>(null);
  const [mutating, setMutating] = useState(false);

  // Manual create / edit sheet state
  const [manualModal, setManualModal] = useState<{
    mode: 'create' | 'edit';
    expense?: ExpenseDTO;
    initialText?: string;
    clientRequestId: string;
  } | null>(null);

  // Settings drawer state
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [settingsError, setSettingsError] = useState<string | null>(null);

  // Offline drafts
  const [offlineDrafts, setOfflineDrafts] = useState<OfflineDraftItem[]>(() =>
    loadOfflineDrafts(token),
  );

  // Toast
  const [toastMsg, setToastMsg] = useState<string | null>(null);
  const toastTimerRef = useRef<number | null>(null);

  const showToast = useCallback((msg: string) => {
    setToastMsg(msg);
    if (toastTimerRef.current) window.clearTimeout(toastTimerRef.current);
    toastTimerRef.current = window.setTimeout(() => setToastMsg(null), 2600);
  }, []);

  const loadLedger = useCallback(
    async (silent = false) => {
      if (!silent) setRefreshing(true);
      try {
        const data = await api.getLedger(token);
        setSnapshot(data);
        const savedId = loadActorMemberId(token);
        const validMember = data.room.members.find((m) => m.id === savedId);
        if (validMember) {
          setActorMemberId(validMember.id);
          setPhase('ready');
        } else {
          setActorMemberId(null);
          setPhase('claim');
        }
      } catch (err) {
        if (err instanceof ApiError) {
          if (err.status === 404) {
            setPhase('not_found');
            return;
          }
          if (err.status === 403 && err.pinRequired) {
            setPhase('pin');
            return;
          }
        }
        if (!silent) showToast(err instanceof Error ? err.message : '同步失败，请稍后重试');
      } finally {
        if (!silent) setRefreshing(false);
      }
    },
    [token, showToast],
  );

  useEffect(() => {
    void loadLedger();
  }, [loadLedger]);

  // Auto-sync when returning to foreground (R04-01)
  useEffect(() => {
    const onVisible = () => {
      if (document.visibilityState === 'visible' && phase === 'ready') {
        void loadLedger(true);
      }
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => document.removeEventListener('visibilitychange', onVisible);
  }, [phase, loadLedger]);

  // Remember visited/updated trips locally so user can switch trips from Home in 1 tap
  useEffect(() => {
    if (!snapshot) return;
    upsertRecentRoom({
      id: snapshot.room.id,
      name: snapshot.room.name,
      baseCurrency: snapshot.room.baseCurrency,
      defaultCurrency: snapshot.room.defaultCurrency,
      memberCount: snapshot.room.members.length,
      hasPin: snapshot.room.hasPin,
    });
    if (
      filterMemberId !== 'all' &&
      !snapshot.room.members.some((m) => m.id === filterMemberId)
    ) {
      setFilterMemberId('all');
    }
  }, [snapshot, filterMemberId]);

  const hasOpenModal = Boolean(
    activeDraft || manualModal || settingsOpen || identityPickerOpen,
  );
  const modalHistoryPushedRef = useRef(false);

  // Android / mobile Back button closes topmost modal instead of kicking user out of the room
  useEffect(() => {
    if (hasOpenModal && !modalHistoryPushedRef.current) {
      window.history.pushState({ tlModal: true }, '');
      modalHistoryPushedRef.current = true;
    } else if (!hasOpenModal && modalHistoryPushedRef.current) {
      modalHistoryPushedRef.current = false;
      if (window.history.state && (window.history.state as { tlModal?: boolean }).tlModal) {
        window.history.back();
      }
    }
  }, [hasOpenModal]);

  useEffect(() => {
    const onPopState = () => {
      if (modalHistoryPushedRef.current) {
        modalHistoryPushedRef.current = false;
        if (activeDraft) {
          setActiveDraft(null);
          setSheetError(null);
        } else if (manualModal) {
          setManualModal(null);
          setSheetError(null);
        } else if (settingsOpen) {
          setSettingsOpen(false);
        } else if (identityPickerOpen) {
          setIdentityPickerOpen(false);
        }
      }
    };
    window.addEventListener('popstate', onPopState);
    return () => window.removeEventListener('popstate', onPopState);
  }, [activeDraft, manualModal, settingsOpen, identityPickerOpen]);

  // Silent foreground polling every 20s so tablemates see each other's new bills/settlements automatically
  useEffect(() => {
    if (phase !== 'ready') return;
    const timer = setInterval(() => {
      if (
        document.visibilityState === 'visible' &&
        !hasOpenModal &&
        !mutating &&
        !parsing
      ) {
        void loadLedger(true);
      }
    }, 20_000);
    return () => clearInterval(timer);
  }, [phase, hasOpenModal, mutating, parsing, loadLedger]);

  const handleVerifyPin = async (e: React.FormEvent) => {
    e.preventDefault();
    setPinError(null);
    if (pinInput.length !== 4) {
      setPinError('请输入 4 位数字口令');
      return;
    }
    setPinSubmitting(true);
    try {
      await api.verifyPin(token, pinInput);
      setPinInput('');
      await loadLedger();
    } catch (err) {
      setPinError(err instanceof ApiError ? err.message : '校验失败，请重试');
    } finally {
      setPinSubmitting(false);
    }
  };

  const handleClaimMember = (memberId: string) => {
    saveActorMemberId(token, memberId);
    setActorMemberId(memberId);
    setPhase('ready');
    setIdentityPickerOpen(false);
  };

  const actorMember = useMemo(() => {
    if (!snapshot) return null;
    return (
      snapshot.room.members.find((m) => m.id === actorMemberId) ?? snapshot.room.members[0] ?? null
    );
  }, [snapshot, actorMemberId]);

  const myBalance = useMemo(() => {
    if (!snapshot || !actorMember) return null;
    return snapshot.balances.find((b) => b.memberId === actorMember.id) ?? null;
  }, [snapshot, actorMember]);

  const myActualSpendMinor = useMemo(() => {
    if (!snapshot || !actorMember) return 0;
    return computeAnalytics(snapshot.expenses, 'personal', actorMember.id, false).totalMinor;
  }, [snapshot, actorMember]);

  const teamCommonMinor = useMemo(() => {
    if (!snapshot) return 0;
    return computeAnalytics(snapshot.expenses, 'team', null, false).totalMinor;
  }, [snapshot]);

  const filteredExpenses = useMemo(() => {
    if (!snapshot) return [];
    return snapshot.expenses.filter((exp) => {
      if (onlyMine && actorMember) {
        const involved =
          exp.payerId === actorMember.id || exp.splits.some((s) => s.memberId === actorMember.id);
        if (!involved) return false;
      }
      if (filterCategory !== 'all' && exp.category !== filterCategory) return false;
      if (filterMemberId !== 'all') {
        const matchMember =
          exp.payerId === filterMemberId || exp.splits.some((s) => s.memberId === filterMemberId);
        if (!matchMember) return false;
      }
      return true;
    });
  }, [snapshot, onlyMine, actorMember, filterCategory, filterMemberId]);

  const groupedByDate = useMemo(() => {
    const groups: Array<{ date: string; subtotalMinor: number; items: ExpenseDTO[] }> = [];
    const map = new Map<string, { date: string; subtotalMinor: number; items: ExpenseDTO[] }>();
    for (const exp of filteredExpenses) {
      let g = map.get(exp.occurredOn);
      if (!g) {
        g = { date: exp.occurredOn, subtotalMinor: 0, items: [] };
        map.set(exp.occurredOn, g);
        groups.push(g);
      }
      g.items.push(exp);
      g.subtotalMinor += exp.baseAmountMinor;
    }
    return groups;
  }, [filteredExpenses]);

  const handleCopyShareLink = async () => {
    if (!snapshot) return;
    const url = `${window.location.origin}${appPath(`/r/${snapshot.room.id}`)}`;
    const text = snapshot.room.hasPin
      ? `【老杨旅行记账 · ${snapshot.room.name}】一起来记账：${url}（需输入 4 位房间口令）`
      : `【老杨旅行记账 · ${snapshot.room.name}】一起来记账：${url}`;
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      document.body.removeChild(ta);
    }
    showToast('已复制房间链接，发到微信群即可联机');
  };

  // Parse voice/text via DeepSeek
  const handleParseText = async (
    inputText: string,
    reuseReqId?: string,
    fromSheet = false,
  ): Promise<boolean> => {
    if (parsing || !snapshot || !actorMember) return false;
    const text = inputText.trim();
    if (!text) return false;
    if (text.length > 500) {
      const msg = '单次输入不能超过 500 字';
      if (fromSheet) setSheetError(msg);
      else showToast(msg);
      return false;
    }
    setParsing(true);
    setParseFallbackBanner(null);
    setSheetError(null);
    try {
      const { draft } = await api.parseText(token, {
        text,
        actorMemberId: actorMember.id,
        clientDate: getLocalDateString(),
      });
      setActiveDraft((prev) => ({
        draft,
        clientRequestId: reuseReqId ?? generateClientRequestId('exp'),
        revision: (prev?.revision ?? 0) + 1,
      }));
      return true;
    } catch (err) {
      if (err instanceof ApiError) {
        if (err.status === 403 && err.pinRequired) {
          setActiveDraft(null);
          setManualModal(null);
          setPhase('pin');
          return false;
        }
        if (err.isNetworkOrTimeout) {
          if (fromSheet) {
            setSheetError(err.message);
            return false;
          }
          const cid = reuseReqId ?? generateClientRequestId('parse');
          const updated = saveOfflineDraft(token, {
            id: cid,
            kind: 'parse',
            clientRequestId: cid,
            label: `待解析：${text.slice(0, 22)}`,
            createdAt: new Date().toISOString(),
            payload: { text, actorMemberId: actorMember.id, clientDate: getLocalDateString() },
          });
          setOfflineDrafts(updated);
          showToast('网络中断，已暂存到本地草稿箱');
          return false;
        }
        if (fromSheet) {
          setSheetError(err.message);
          return false;
        }
        if (err.fallbackManual || err.status === 503 || err.status === 429) {
          setParseFallbackBanner(err.message);
          return false;
        }
        showToast(err.message);
        return false;
      } else {
        const fallbackMsg = '智能解析暂时不可用，已保留原文，可一键转手动记账';
        if (fromSheet) setSheetError('重新解析失败，请稍后重试或直接修改下方字段');
        else setParseFallbackBanner(fallbackMsg);
        return false;
      }
    } finally {
      setParsing(false);
    }
  };

  const handleSubmitExpense = async (
    payload: Record<string, unknown>,
    label: string,
    mode: 'create' | 'edit',
    expenseId?: string,
  ) => {
    setMutating(true);
    setSheetError(null);
    try {
      if (mode === 'create') {
        const res = await api.createExpense(token, payload);
        setSnapshot(res.snapshot);
        setActiveDraft(null);
        setManualModal(null);
        setVoiceText('');
        setParseFallbackBanner(null);
        showToast(res.duplicate ? '该笔账单已入账（已防重复）' : '已入账，账本与清账单已更新');
      } else if (expenseId) {
        const res = await api.updateExpense(token, expenseId, payload);
        setSnapshot(res.snapshot);
        setManualModal(null);
        showToast('修改已保存并重算');
      }
    } catch (err) {
      if (err instanceof ApiError) {
        if (err.status === 403 && err.pinRequired) {
          setActiveDraft(null);
          setManualModal(null);
          setPhase('pin');
          return;
        }
        if (err.isNetworkOrTimeout && mode === 'create') {
          const cid = String(payload.clientRequestId ?? generateClientRequestId('exp'));
          const updated = saveOfflineDraft(token, {
            id: cid,
            kind: 'expense',
            clientRequestId: cid,
            label,
            createdAt: new Date().toISOString(),
            payload,
          });
          setOfflineDrafts(updated);
          setActiveDraft(null);
          setManualModal(null);
          showToast('网络异常，账单已暂存草稿箱，联网后可一键重发');
          return;
        }
        setSheetError(err.message);
      } else {
        setSheetError('提交失败，请重试');
      }
    } finally {
      setMutating(false);
    }
  };

  const handleDeleteExpense = async (exp: ExpenseDTO) => {
    setMutating(true);
    setSheetError(null);
    try {
      const res = await api.deleteExpense(token, exp.id);
      setSnapshot(res.snapshot);
      setManualModal(null);
      showToast(`已删除「${exp.title}」`);
    } catch (err) {
      if (err instanceof ApiError && err.status === 403 && err.pinRequired) {
        setManualModal(null);
        setPhase('pin');
        return;
      }
      setSheetError(err instanceof ApiError ? err.message : '删除失败');
    } finally {
      setMutating(false);
    }
  };

  const handleSubmitSettlement = async (payload: Record<string, unknown>) => {
    setMutating(true);
    setSheetError(null);
    try {
      const res = await api.createSettlement(token, payload);
      setSnapshot(res.snapshot);
      setActiveDraft(null);
      setVoiceText('');
      showToast('已记入独立还款记录，不污染消费图表');
    } catch (err) {
      if (err instanceof ApiError && err.status === 403 && err.pinRequired) {
        setActiveDraft(null);
        setPhase('pin');
        return;
      }
      const msg = err instanceof ApiError ? err.message : '登记还款失败';
      if (activeDraft) setSheetError(msg);
      else showToast(msg);
    } finally {
      setMutating(false);
    }
  };

  const handleMarkSettled = async (tr: SuggestedTransferDTO, clientRequestId: string) => {
    if (!actorMember) return;
    await handleSubmitSettlement({
      clientRequestId,
      fromMemberId: tr.fromMemberId,
      toMemberId: tr.toMemberId,
      baseAmountMinor: tr.baseAmountMinor,
      note: '一键标记已结清',
      actorName: actorMember.name,
    });
  };

  const handleDeleteSettlement = async (st: SettlementDTO) => {
    setMutating(true);
    try {
      const res = await api.deleteSettlement(token, st.id);
      setSnapshot(res.snapshot);
      showToast('已撤销该笔还款记录');
    } catch (err) {
      if (err instanceof ApiError && err.status === 403 && err.pinRequired) {
        setPhase('pin');
        return;
      }
      showToast(err instanceof ApiError ? err.message : '撤销失败');
    } finally {
      setMutating(false);
    }
  };

  const handleSaveSettings = async (payload: Record<string, unknown>) => {
    setMutating(true);
    setSettingsError(null);
    try {
      await api.updateSettings(token, payload);
      await loadLedger(true);
      setSettingsOpen(false);
      showToast('行程设置已保存');
    } catch (err) {
      if (err instanceof ApiError && err.status === 403 && err.pinRequired) {
        setSettingsOpen(false);
        setPhase('pin');
        return;
      }
      setSettingsError(err instanceof ApiError ? err.message : '保存设置失败');
    } finally {
      setMutating(false);
    }
  };

  const handleResendOfflineDraft = async (item: OfflineDraftItem) => {
    if (item.kind === 'parse') {
      const text = String(item.payload.text ?? '');
      // Preserve text in voice box before attempting reparse so fallback manual never loses it
      setVoiceText(text);
      const ok = await handleParseText(text, item.clientRequestId);
      if (ok) {
        setOfflineDrafts(removeOfflineDraft(token, item.id));
      }
      return;
    }
    setMutating(true);
    try {
      const res = await api.createExpense(token, item.payload);
      setSnapshot(res.snapshot);
      setOfflineDrafts(removeOfflineDraft(token, item.id));
      showToast('草稿已重发入账');
    } catch (err) {
      if (err instanceof ApiError && err.status === 403 && err.pinRequired) {
        setPhase('pin');
        return;
      }
      showToast(err instanceof ApiError ? err.message : '重发失败，请确认网络已恢复');
    } finally {
      setMutating(false);
    }
  };

  const memberName = (id: string) =>
    snapshot?.room.members.find((m) => m.id === id)?.name ?? '未知';

  // ==================== NON-READY PHASES ====================
  if (phase === 'loading') {
    return (
      <div className="mx-auto flex min-h-dvh w-full max-w-[430px] items-center justify-center text-[14px] font-semibold text-[var(--ink-muted)]">
        正在打开旅行账本…
      </div>
    );
  }

  if (phase === 'not_found') {
    return (
      <div className="mx-auto flex min-h-dvh w-full max-w-[430px] flex-col items-center justify-center px-6 text-center">
        <div className="mb-3 text-[19px] font-extrabold">房间不存在或链接有误</div>
        <p className="mb-6 text-[14px] text-[var(--ink-secondary)]">
          请核对微信群里的完整链接，或直接新建一本旅行账本
        </p>
        <button
          type="button"
          onClick={onGoHome}
          className="pressable rounded-[12px] bg-[var(--accent-solid)] px-6 py-3 text-[14.5px] font-bold text-[var(--accent-on)]"
        >
          返回新建账本
        </button>
      </div>
    );
  }

  if (phase === 'pin') {
    return (
      <div className="mx-auto flex min-h-dvh w-full max-w-[430px] flex-col justify-center px-6">
        <button
          type="button"
          onClick={onGoHome}
          className="pressable mb-4 inline-flex items-center gap-1 self-start rounded-full border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-1.5 text-[12.5px] font-bold text-[var(--ink-secondary)] shadow-2xs"
        >
          <ChevronLeft className="h-4 w-4" />
          返回全部账本
        </button>
        <div className="rounded-[var(--radius-card)] bg-[var(--bg-surface)] p-6 shadow-[var(--shadow-card)]">
          <div className="mb-4 inline-flex h-11 w-11 items-center justify-center rounded-[14px] bg-[var(--accent-solid)] text-[var(--accent-on)]">
            <Lock className="h-5 w-5" strokeWidth={2} />
          </div>
          <h1 className="text-[22px] font-extrabold text-[var(--ink-primary)]">
            输入 4 位房间口令
          </h1>
          <p className="mt-1 text-[13.5px] text-[var(--ink-secondary)]">
            验证通过后即可进入同行账本，本机自动记住会话
          </p>

          <form onSubmit={handleVerifyPin} className="mt-5 space-y-4">
            <input
              type="text"
              inputMode="numeric"
              maxLength={4}
              autoFocus
              value={pinInput}
              onChange={(e) => setPinInput(e.target.value.replace(/\D/g, '').slice(0, 4))}
              placeholder="••••"
              aria-label="4位房间口令"
              className="tnum w-full rounded-[12px] border border-[var(--border-strong)] bg-[var(--bg-inset)] py-3.5 text-center font-mono text-[26px] font-extrabold tracking-[0.55em] outline-none focus:border-[var(--accent)] focus:bg-[var(--bg-surface)]"
            />
            {pinError && (
              <div className="rounded-[10px] bg-[var(--negative-soft)] px-3 py-2 text-[13px] font-bold text-[var(--negative)]">
                {pinError}
              </div>
            )}
            <button
              type="submit"
              disabled={pinSubmitting || pinInput.length !== 4}
              className="pressable w-full rounded-[12px] bg-[var(--accent-solid)] py-3.5 text-[15px] font-bold text-[var(--accent-on)] disabled:opacity-45"
            >
              {pinSubmitting ? '验证中…' : '验证并进房'}
            </button>
          </form>
        </div>
      </div>
    );
  }

  if (phase === 'claim' && snapshot) {
    return (
      <div className="mx-auto flex min-h-dvh w-full max-w-[430px] flex-col px-5 pb-10 pt-8">
        <div className="mb-4 flex items-center justify-between">
          <button
            type="button"
            onClick={onGoHome}
            className="pressable inline-flex items-center gap-1 rounded-full border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-1.5 text-[12.5px] font-bold text-[var(--ink-secondary)] shadow-2xs"
          >
            <ChevronLeft className="h-4 w-4" />
            返回全部账本
          </button>
        </div>
        <div className="mb-3 flex items-center gap-3">
          <img
            src={laoyangAvatar}
            alt="老杨旅行记账"
            className="h-12 w-12 shrink-0 rounded-[14px] border border-[var(--border-subtle)] bg-[#F5F3EE] object-cover shadow-[var(--shadow-card)]"
          />
          <span className="text-[12px] font-bold text-[var(--accent)]">老杨旅行记账</span>
        </div>
        <h1 className="text-[26px] font-extrabold tracking-tight text-[var(--ink-primary)]">
          {snapshot.room.name}
        </h1>
        <p className="mt-1.5 mb-6 text-[14px] text-[var(--ink-secondary)]">
          点选你的身份，即刻一起联机记账
        </p>

        <div className="space-y-2.5">
          {snapshot.room.members.map((m) => (
            <button
              key={m.id}
              type="button"
              onClick={() => handleClaimMember(m.id)}
              className="pressable flex w-full items-center justify-between rounded-[var(--radius-card)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-4 py-3.5 text-left shadow-[var(--shadow-card)] hover:border-[var(--accent-border)]"
            >
              <div className="flex items-center gap-3">
                <div className="flex h-10 w-10 items-center justify-center rounded-[12px] bg-[var(--bg-subtle)] text-[15px] font-extrabold text-[var(--accent)] ring-1 ring-inset ring-[var(--media-ring)]">
                  {m.name.slice(0, 1)}
                </div>
                <div>
                  <div className="text-[15.5px] font-extrabold text-[var(--ink-primary)]">
                    {m.name}
                  </div>
                  {m.aliases.length > 0 && (
                    <div className="text-[12.5px] text-[var(--ink-muted)]">
                      外号：{m.aliases.join(' / ')}
                    </div>
                  )}
                </div>
              </div>
              <Check className="h-4 w-4 text-[var(--accent)] opacity-60" />
            </button>
          ))}
        </div>
      </div>
    );
  }

  if (!snapshot || !actorMember) return null;

  // ==================== MAIN ROOM SHELL (P03) ====================
  return (
    <div className="relative mx-auto flex min-h-dvh w-full max-w-[430px] flex-col bg-[var(--bg-canvas)]">
      {/* Toast */}
      {toastMsg && (
        <div
          role="status"
          className="fixed left-1/2 top-4 z-50 max-w-[92vw] -translate-x-1/2 rounded-2xl bg-[var(--ink-primary)] px-4 py-2 text-center text-[13px] font-semibold text-white shadow-lg"
        >
          {toastMsg}
        </div>
      )}

      {/* Top Header (<= 2 icon actions on right + back-to-home on left) */}
      <header className="sticky top-0 z-20 flex items-center justify-between gap-2 bg-[var(--bg-canvas)]/95 px-4 pb-3 pt-4 backdrop-blur-xs">
        <div className="flex min-w-0 items-center gap-2">
          <button
            type="button"
            onClick={onGoHome}
            aria-label="返回首页切换账本"
            className="pressable inline-flex h-10 w-9 shrink-0 items-center justify-center rounded-full border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--ink-primary)] shadow-2xs"
          >
            <ChevronLeft className="h-5 w-5" strokeWidth={2.2} />
          </button>
          <img
            src={laoyangAvatar}
            alt="老杨旅行记账"
            onClick={onGoHome}
            className="h-9 w-9 shrink-0 cursor-pointer rounded-[11px] border border-[var(--border-subtle)] bg-[#F5F3EE] object-cover shadow-2xs"
          />
          <div className="min-w-0">
            <h1 className="truncate text-[18px] font-extrabold leading-tight tracking-tight text-[var(--ink-primary)]">
              {snapshot.room.name}
            </h1>
            <button
              type="button"
              onClick={() => setIdentityPickerOpen(true)}
              className="pressable mt-0.5 inline-flex max-w-full items-center gap-1 text-[12px] font-bold text-[var(--accent)]"
            >
              <span className="truncate">当前身份：{actorMember.name}（我）</span>
              <ChevronDown className="h-3.5 w-3.5 shrink-0" strokeWidth={2.2} />
            </button>
          </div>
        </div>

        <div className="flex shrink-0 items-center gap-2">
          <button
            type="button"
            onClick={handleCopyShareLink}
            aria-label="复制房间链接"
            className="pressable inline-flex h-10 w-10 items-center justify-center rounded-full border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--ink-primary)] shadow-2xs"
          >
            <Share2 className="h-[18px] w-[18px]" strokeWidth={1.75} />
          </button>
          <button
            type="button"
            onClick={() => {
              setSettingsError(null);
              setSettingsOpen(true);
            }}
            aria-label="行程设置"
            className="pressable inline-flex h-10 w-10 items-center justify-center rounded-full border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--ink-primary)] shadow-2xs"
          >
            <Settings className="h-[18px] w-[18px]" strokeWidth={1.75} />
          </button>
        </div>
      </header>

      {/* Main Scrollable Content */}
      <main className="flex-1 px-4 pb-44 pt-1">
        {/* Offline Draft Box Banner (R02-05) */}
        {offlineDrafts.length > 0 && (
          <div className="mb-3 rounded-[14px] border border-[var(--warn-border)] bg-[var(--warn-soft)] p-3">
            <div className="mb-2 flex items-center gap-1.5 text-[12.5px] font-extrabold text-[var(--warn)]">
              <WifiOff className="h-4 w-4" />
              <span>本机草稿箱有 {offlineDrafts.length} 条待发记录</span>
            </div>
            <div className="space-y-1.5">
              {offlineDrafts.map((d) => (
                <div
                  key={d.id}
                  className="flex items-center justify-between gap-2 rounded-lg bg-[var(--bg-surface)] px-2.5 py-2 text-[12.5px]"
                >
                  <span className="truncate font-semibold text-[var(--ink-primary)]">
                    {d.label}
                  </span>
                  <div className="flex shrink-0 items-center gap-1.5">
                    <button
                      type="button"
                      disabled={mutating || parsing}
                      onClick={() => void handleResendOfflineDraft(d)}
                      className="pressable rounded-md bg-[var(--accent-solid)] px-2.5 py-1 text-[11.5px] font-bold text-white"
                    >
                      一键重发
                    </button>
                    <button
                      type="button"
                      onClick={() => setOfflineDrafts(removeOfflineDraft(token, d.id))}
                      aria-label="删除草稿"
                      className="p-1 text-[var(--ink-muted)]"
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </button>
                  </div>
                </div>
              ))}
            </div>
          </div>
        )}

        {/* ================= TAB 1: LEDGER ================= */}
        {activeTab === 'ledger' && (
          <div>
            {/* Summary Strip */}
            <div className="mb-4 grid grid-cols-[1fr_1px_1fr] items-center gap-3.5 rounded-[var(--radius-card)] bg-[var(--bg-surface)] px-4.5 py-4 shadow-[var(--shadow-card)]">
              <div>
                <div className="text-[12px] font-medium text-[var(--ink-muted)]">我实际花销</div>
                <div
                  data-testid="my-spend"
                  className="tnum mt-1 text-[22px] font-extrabold leading-tight tracking-tight text-[var(--ink-primary)]"
                >
                  {formatMinorAmount(myActualSpendMinor, snapshot.room.baseCurrency)}
                </div>
                <div className="tnum mt-0.5 text-[11.5px] text-[var(--ink-muted)]">
                  全队共同 {formatMinorAmount(teamCommonMinor, snapshot.room.baseCurrency)}
                </div>
              </div>
              <div className="h-9 bg-[var(--border-subtle)]" />
              <div>
                <div className="text-[12px] font-medium text-[var(--ink-muted)]">我的 AA 净额</div>
                <div
                  data-testid="my-net"
                  className="tnum mt-1 text-[22px] font-extrabold leading-tight tracking-tight"
                  style={{
                    color:
                      (myBalance?.netMinor ?? 0) > 0
                        ? 'var(--positive)'
                        : (myBalance?.netMinor ?? 0) < 0
                          ? 'var(--negative)'
                          : 'var(--ink-primary)',
                  }}
                >
                  {formatMinorAmount(myBalance?.netMinor ?? 0, snapshot.room.baseCurrency, {
                    signed: true,
                  })}
                </div>
                <div className="mt-0.5 text-[11.5px] text-[var(--ink-muted)]">
                  {(myBalance?.netMinor ?? 0) > 0
                    ? '队友共需转给我'
                    : (myBalance?.netMinor ?? 0) < 0
                      ? '我共需转给队友'
                      : '当前已结清'}
                </div>
              </div>
            </div>

            {/* Fixed Refresh + Scrollable Filter Row */}
            <div className="mb-3.5 flex items-center gap-2">
              <button
                type="button"
                onClick={() => void loadLedger()}
                aria-label="刷新同步"
                className="pressable inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-full border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--ink-secondary)] shadow-2xs"
              >
                <RefreshCw className={`h-3.5 w-3.5 ${refreshing ? 'animate-spin' : ''}`} />
              </button>
              <div className="no-scrollbar flex min-w-0 flex-1 items-center gap-2 overflow-x-auto pb-0.5">
                <button
                  type="button"
                  onClick={() => {
                    setOnlyMine(false);
                    setFilterCategory('all');
                    setFilterMemberId('all');
                  }}
                  className={`pressable shrink-0 rounded-full border px-3 py-1.5 text-[12.5px] font-bold ${
                    !onlyMine && filterCategory === 'all' && filterMemberId === 'all'
                      ? 'border-[var(--accent-border)] bg-[var(--accent-soft)] text-[var(--accent)]'
                      : 'border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--ink-secondary)]'
                  }`}
                >
                  全部 {snapshot.expenses.length} 笔
                </button>
                <button
                  type="button"
                  onClick={() => setOnlyMine((v) => !v)}
                  className={`pressable shrink-0 rounded-full border px-3 py-1.5 text-[12.5px] font-bold ${
                    onlyMine
                      ? 'border-[var(--accent-border)] bg-[var(--accent-soft)] text-[var(--accent)]'
                      : 'border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--ink-secondary)]'
                  }`}
                >
                  与我相关
                </button>
                {EXPENSE_CATEGORIES.map((cat) => (
                  <button
                    key={cat}
                    type="button"
                    onClick={() => setFilterCategory((prev) => (prev === cat ? 'all' : cat))}
                    className={`pressable shrink-0 rounded-full border px-3 py-1.5 text-[12.5px] font-bold ${
                      filterCategory === cat
                        ? 'border-[var(--accent-border)] bg-[var(--accent-soft)] text-[var(--accent)]'
                        : 'border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--ink-secondary)]'
                    }`}
                  >
                    {cat}
                  </button>
                ))}
                <select
                  aria-label="按成员筛选"
                  value={filterMemberId}
                  onChange={(e) => setFilterMemberId(e.target.value)}
                  className="shrink-0 rounded-full border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1.5 text-[12.5px] font-bold text-[var(--ink-secondary)]"
                >
                  <option value="all">全部成员</option>
                  {snapshot.room.members.map((m) => (
                    <option key={m.id} value={m.id}>
                      {m.name}
                    </option>
                  ))}
                </select>
              </div>
            </div>

            {/* Expense List */}
            {groupedByDate.length === 0 ? (
              <div className="rounded-[var(--radius-card)] bg-[var(--bg-surface)] px-5 py-10 text-center shadow-[var(--shadow-card)]">
                <div className="text-[15.5px] font-extrabold text-[var(--ink-primary)]">
                  {snapshot.expenses.length === 0 ? '账本还是空的' : '当前筛选条件下没有账单'}
                </div>
                <p className="mt-1.5 text-[13.5px] text-[var(--ink-secondary)]">
                  {snapshot.expenses.length === 0
                    ? '在下方直接说一句消费，或点「手记」记下第一笔花销'
                    : '试试切换筛选条件查看其他消费'}
                </p>
              </div>
            ) : (
              groupedByDate.map((grp) => (
                <div key={grp.date} className="mb-4">
                  <div className="flex items-center justify-between px-1 pb-2 text-[12.5px] font-semibold text-[var(--ink-muted)]">
                    <span>{formatDayHeading(grp.date)}</span>
                    <span className="tnum">
                      小计 {formatMinorAmount(grp.subtotalMinor, snapshot.room.baseCurrency)}
                    </span>
                  </div>

                  <div className="overflow-hidden rounded-[var(--radius-card)] bg-[var(--bg-surface)] shadow-[var(--shadow-card)] divide-y divide-[var(--border-subtle)]">
                    {grp.items.map((exp) => (
                      <div
                        key={exp.id}
                        role="button"
                        tabIndex={0}
                        onClick={() => {
                          setSheetError(null);
                          setManualModal({
                            mode: 'edit',
                            expense: exp,
                            clientRequestId: exp.clientRequestId,
                          });
                        }}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') {
                            setSheetError(null);
                            setManualModal({
                              mode: 'edit',
                              expense: exp,
                              clientRequestId: exp.clientRequestId,
                            });
                          }
                        }}
                        className="pressable cursor-pointer px-4 py-3.5"
                      >
                        <div className="flex items-baseline justify-between gap-2">
                          <span className="truncate text-[15.5px] font-bold text-[var(--ink-primary)]">
                            {exp.title}
                          </span>
                          <span className="tnum shrink-0 text-[16px] font-extrabold text-[var(--ink-primary)]">
                            {formatMinorAmount(exp.baseAmountMinor, snapshot.room.baseCurrency)}
                          </span>
                        </div>

                        <div className="mt-1 flex items-center justify-between gap-2 text-[12.5px] text-[var(--ink-secondary)]">
                          <span className="flex min-w-0 items-center gap-1.5 truncate">
                            <i
                              className="h-1.5 w-1.5 shrink-0 rounded-full"
                              style={{ background: CATEGORY_COLOR_VAR[exp.category] }}
                            />
                            <span className="truncate">
                              {exp.category} · {memberName(exp.payerId)}付 ·{' '}
                              {SPLIT_MODE_LABELS[exp.splitMode]}
                            </span>
                          </span>
                          <span className="tnum shrink-0 text-[12px] text-[var(--ink-muted)]">
                            {exp.origCurrency === snapshot.room.baseCurrency
                              ? exp.origCurrency
                              : formatMinorAmount(exp.origAmountMinor, exp.origCurrency, {
                                  withCode: true,
                                })}
                          </span>
                        </div>

                        {exp.note && exp.note.trim() && (
                          <div className="mt-1 truncate text-[12px] text-[var(--ink-muted)]">
                            备注：{exp.note}
                          </div>
                        )}

                        <div className="mt-1 flex items-center justify-between text-[11px] text-[var(--ink-muted)]">
                          <span>
                            由 {exp.createdByName} 记录
                            {exp.updatedByName !== exp.createdByName
                              ? ` · ${exp.updatedByName} 修改`
                              : ''}
                          </span>
                          {exp.splitMode === 'personal_self' && (
                            <span className="rounded-md bg-[var(--bg-subtle)] px-1.5 py-0.5 font-semibold text-[var(--ink-secondary)]">
                              纯个人 · 不参与 AA
                            </span>
                          )}
                          {exp.splitMode === 'personal_for_other' && (
                            <span className="rounded-md bg-[var(--accent-soft)] px-1.5 py-0.5 font-semibold text-[var(--accent)]">
                              代付独享
                            </span>
                          )}
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              ))
            )}
          </div>
        )}

        {/* ================= TAB 2: ANALYTICS ================= */}
        {activeTab === 'analytics' && (
          <AnalyticsTab
            room={snapshot.room}
            expenses={snapshot.expenses}
            actorMember={actorMember}
            refreshing={refreshing}
            onRefresh={() => void loadLedger()}
          />
        )}

        {/* ================= TAB 3: SETTLEMENT ================= */}
        {activeTab === 'settle' && (
          <SettlementTab
            snapshot={snapshot}
            actorMember={actorMember}
            submitting={mutating}
            refreshing={refreshing}
            onRefresh={() => void loadLedger()}
            onMarkSettled={handleMarkSettled}
            onCreatePartialSettlement={handleSubmitSettlement}
            onDeleteSettlement={handleDeleteSettlement}
            onCopied={() => showToast('已复制纯文本清账单，可直接粘贴微信群')}
          />
        )}
      </main>

      {/* Bottom Floating Voice Capsule + 3 Tabs */}
      <div className="pointer-events-none fixed bottom-0 left-1/2 z-30 flex w-full max-w-[430px] -translate-x-1/2 flex-col gap-2.5 bg-gradient-to-t from-[var(--bg-canvas)] via-[var(--bg-canvas)]/95 to-transparent px-3.5 pb-[max(0.75rem,env(safe-area-inset-bottom))] pt-4">
        {parseFallbackBanner && (
          <div className="pointer-events-auto flex items-center justify-between gap-2 rounded-[14px] border border-[var(--warn-border)] bg-[var(--warn-soft)] px-3 py-2 text-[12.5px] shadow-sm">
            <span className="min-w-0 flex-1 font-semibold text-[var(--warn)]">
              {parseFallbackBanner}
            </span>
            <div className="flex shrink-0 items-center gap-1.5">
              <button
                type="button"
                onClick={() => {
                  setParseFallbackBanner(null);
                  setSheetError(null);
                  setManualModal({
                    mode: 'create',
                    initialText: voiceInputRef.current?.value ?? voiceText,
                    clientRequestId: generateClientRequestId('exp'),
                  });
                }}
                className="pressable rounded-lg bg-[var(--accent-solid)] px-2.5 py-1 text-[12px] font-bold text-white"
              >
                一键转手动记账
              </button>
            </div>
          </div>
        )}

        <form
          onSubmit={(e) => {
            e.preventDefault();
            setAutoParseCancelTick((n) => n + 1);
            void handleParseText(voiceInputRef.current?.value ?? voiceText);
          }}
          className="pointer-events-auto flex items-end gap-2 rounded-[22px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] py-1.5 pl-3 pr-1.5 shadow-[var(--shadow-float)]"
        >
          <button
            type="button"
            onClick={() => voiceInputRef.current?.focus()}
            aria-label="聚焦语音记账输入框"
            className="mb-1.5 inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-full text-[var(--accent)]"
          >
            <Mic className="h-[18px] w-[18px]" strokeWidth={2} />
          </button>
          <VoiceTextarea
            inputRef={voiceInputRef}
            rows={1}
            maxHeightPx={104}
            disabled={parsing}
            value={voiceText}
            onValueChange={setVoiceText}
            onSubmitText={(text) => {
              setAutoParseCancelTick((n) => n + 1);
              void handleParseText(text);
            }}
            autoSubmitEnabled={
              Boolean(snapshot.room.llmConfigured) && !parsing && !activeDraft && !manualModal
            }
            autoSubmitDelayMs={2600}
            minAutoSubmitLength={6}
            autoSubmitPattern={/[0-9一二两三四五六七八九十百千万]/}
            cancelSignal={autoParseCancelTick}
            maxLength={500}
            placeholder="说一句记账：买水 260 日元…"
            ariaLabel="语音或一句话记账输入框"
            className="min-w-0 flex-1 resize-none bg-transparent py-1.5 text-[14px] font-medium leading-snug text-[var(--ink-primary)] placeholder:text-[var(--ink-muted)] outline-none disabled:opacity-60"
          />
          <button
            type="button"
            onClick={() => {
              setAutoParseCancelTick((n) => n + 1);
              setSheetError(null);
              setManualModal({
                mode: 'create',
                initialText: voiceInputRef.current?.value ?? voiceText,
                clientRequestId: generateClientRequestId('exp'),
              });
            }}
            className="pressable mb-0.5 shrink-0 rounded-[14px] bg-[var(--bg-subtle)] px-2.5 py-2 text-[12px] font-bold text-[var(--ink-secondary)]"
          >
            手记
          </button>
          <button
            type="submit"
            disabled={parsing || !voiceText.trim()}
            aria-label="智能解析"
            className="pressable inline-flex h-[38px] w-[38px] shrink-0 items-center justify-center rounded-[15px] bg-[var(--accent-solid)] text-[var(--accent-on)] disabled:opacity-45"
          >
            <Send className="h-4 w-4" strokeWidth={2.2} />
          </button>
        </form>

        <nav className="pointer-events-auto grid grid-cols-3 rounded-[18px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-1.5 shadow-[var(--shadow-card)]">
          <button
            type="button"
            onClick={() => setActiveTab('ledger')}
            className={`pressable flex flex-col items-center gap-1 rounded-[12px] py-1.5 text-[12px] font-bold ${
              activeTab === 'ledger'
                ? 'bg-[var(--accent-soft)] text-[var(--accent)]'
                : 'text-[var(--ink-muted)]'
            }`}
          >
            <FileText className="h-[18px] w-[18px]" strokeWidth={1.85} />
            <span>账本</span>
          </button>
          <button
            type="button"
            onClick={() => setActiveTab('analytics')}
            className={`pressable flex flex-col items-center gap-1 rounded-[12px] py-1.5 text-[12px] font-bold ${
              activeTab === 'analytics'
                ? 'bg-[var(--accent-soft)] text-[var(--accent)]'
                : 'text-[var(--ink-muted)]'
            }`}
          >
            <PieChartIcon className="h-[18px] w-[18px]" strokeWidth={1.85} />
            <span>分析</span>
          </button>
          <button
            type="button"
            onClick={() => setActiveTab('settle')}
            className={`pressable flex flex-col items-center gap-1 rounded-[12px] py-1.5 text-[12px] font-bold ${
              activeTab === 'settle'
                ? 'bg-[var(--accent-soft)] text-[var(--accent)]'
                : 'text-[var(--ink-muted)]'
            }`}
          >
            <CreditCard className="h-[18px] w-[18px]" strokeWidth={1.85} />
            <span>结算</span>
          </button>
        </nav>
      </div>

      {/* Identity Quick Switcher Sheet */}
      {identityPickerOpen && (
        <div
          className="fixed inset-0 z-40 flex items-end justify-center bg-[#101828]/45"
          onClick={() => setIdentityPickerOpen(false)}
          role="dialog"
          aria-modal="true"
          aria-label="切换当前身份"
        >
          <div
            className="w-full max-w-[430px] rounded-t-[24px] bg-[var(--bg-surface)] px-5 pb-[max(1.5rem,env(safe-area-inset-bottom))] pt-3 shadow-[var(--shadow-sheet)]"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="mx-auto mb-3 h-1 w-9 rounded-full bg-[var(--border-strong)]" />
            <h2 className="mb-3 text-[16px] font-extrabold">切换当前身份</h2>
            <div className="space-y-2">
              {snapshot.room.members.map((m) => {
                const selected = m.id === actorMember.id;
                return (
                  <button
                    key={m.id}
                    type="button"
                    onClick={() => handleClaimMember(m.id)}
                    className={`pressable flex w-full items-center justify-between rounded-[14px] border px-4 py-3 text-left ${
                      selected
                        ? 'border-[var(--accent)] bg-[var(--accent-soft)]'
                        : 'border-[var(--border-subtle)] bg-[var(--bg-inset)]'
                    }`}
                  >
                    <span className="text-[15px] font-bold text-[var(--ink-primary)]">
                      {m.name}
                      {m.aliases.length > 0 && (
                        <span className="ml-2 text-[12.5px] font-medium text-[var(--ink-muted)]">
                          {m.aliases.join(' / ')}
                        </span>
                      )}
                    </span>
                    {selected && <Check className="h-4 w-4 text-[var(--accent)]" strokeWidth={2.5} />}
                  </button>
                );
              })}
            </div>
          </div>
        </div>
      )}

      {/* 3-Second Confirmation Sheet (AI Parsed Draft) */}
      {activeDraft && (
        <ConfirmSheet
          key={activeDraft.revision}
          draft={activeDraft.draft}
          room={snapshot.room}
          fx={snapshot.fx}
          actorMember={actorMember}
          clientRequestId={activeDraft.clientRequestId}
          reparseLoading={parsing}
          submitting={mutating}
          errorMsg={sheetError}
          onClose={() => {
            setActiveDraft(null);
            setSheetError(null);
          }}
          onReparse={(newText) => void handleParseText(newText, activeDraft.clientRequestId, true)}
          onSubmitExpense={(payload, label) => void handleSubmitExpense(payload, label, 'create')}
          onSubmitSettlement={(payload) => void handleSubmitSettlement(payload)}
        />
      )}

      {/* Manual Create / Edit Sheet */}
      {manualModal && (
        <ManualSheet
          mode={manualModal.mode}
          initialExpense={manualModal.expense}
          initialNoteOrTitle={manualModal.initialText}
          room={snapshot.room}
          fx={snapshot.fx}
          actorMember={actorMember}
          clientRequestId={manualModal.clientRequestId}
          submitting={mutating}
          errorMsg={sheetError}
          onClose={() => {
            setManualModal(null);
            setSheetError(null);
          }}
          onSubmit={(payload, label) =>
            void handleSubmitExpense(payload, label, manualModal.mode, manualModal.expense?.id)
          }
          onDelete={(exp) => void handleDeleteExpense(exp)}
        />
      )}

      {/* Settings Drawer */}
      {settingsOpen && (
        <SettingsDrawer
          room={snapshot.room}
          submitting={mutating}
          errorMsg={settingsError}
          onClose={() => setSettingsOpen(false)}
          onSave={(payload) => void handleSaveSettings(payload)}
          onCopyLink={() => void handleCopyShareLink()}
        />
      )}
    </div>
  );
}
