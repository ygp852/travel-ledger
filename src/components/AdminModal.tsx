import { useEffect, useState } from 'react';
import type { RoomSummaryDTO } from '@shared/schema';
import {
  CheckCircle2,
  CloudDownload,
  KeyRound,
  Loader2,
  LogOut,
  ShieldCheck,
  X,
} from 'lucide-react';
import { ApiError, api } from '../lib/api';

interface AdminModalProps {
  onClose: () => void;
  onRecoveredRooms: (rooms: RoomSummaryDTO[]) => void;
  onOpenAiConfig: () => void;
  onAuthChange?: (authenticated: boolean) => void;
}

export function AdminModal({
  onClose,
  onRecoveredRooms,
  onOpenAiConfig,
  onAuthChange,
}: AdminModalProps) {
  const [loading, setLoading] = useState(true);
  const [configured, setConfigured] = useState(false);
  const [authenticated, setAuthenticated] = useState(false);
  const [passcode, setPasscode] = useState('');
  const [newPasscode, setNewPasscode] = useState('');
  const [showChangePwd, setShowChangePwd] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [syncing, setSyncing] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  useEffect(() => {
    void api
      .getAdminStatus()
      .then((res) => {
        setConfigured(res.configured);
        setAuthenticated(res.authenticated);
      })
      .catch(() => setErrorMsg('无法连接服务器，请稍后重试'))
      .finally(() => setLoading(false));
  }, []);

  const handleAuthSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const cleaned = passcode.trim();
    if (cleaned.length < 4) {
      setErrorMsg('请输入至少 4 位管理密码');
      return;
    }
    setSubmitting(true);
    setErrorMsg(null);
    setNotice(null);
    try {
      if (!configured) {
        await api.setupAdmin(cleaned);
        setConfigured(true);
        setAuthenticated(true);
        onAuthChange?.(true);
        setPasscode('');
        setNotice('房主管理密码已设置并登录，现在可以找回全部云端账本或配置 AI 密钥');
      } else {
        await api.loginAdmin(cleaned);
        setAuthenticated(true);
        onAuthChange?.(true);
        setPasscode('');
      }
      // Automatically pull all cloud rooms right after unlocking!
      const { rooms } = await api.getAdminRooms();
      onRecoveredRooms(rooms);
      setNotice(`验证通过，已同步云端 ${rooms.length} 本旅行账本到本机`);
    } catch (err) {
      setErrorMsg(err instanceof ApiError ? err.message : '验证失败，请重试');
    } finally {
      setSubmitting(false);
    }
  };

  const handleSyncCloudRooms = async () => {
    setSyncing(true);
    setErrorMsg(null);
    setNotice(null);
    try {
      const { rooms } = await api.getAdminRooms();
      onRecoveredRooms(rooms);
      setNotice(`已同步云端全部 ${rooms.length} 本旅行账本到本机`);
    } catch (err) {
      if (err instanceof ApiError && err.adminRequired) {
        setAuthenticated(false);
        onAuthChange?.(false);
      }
      setErrorMsg(err instanceof ApiError ? err.message : '同步失败，请稍后重试');
    } finally {
      setSyncing(false);
    }
  };

  const handleChangePasscode = async (e: React.FormEvent) => {
    e.preventDefault();
    const cleaned = newPasscode.trim();
    if (cleaned.length < 4) {
      setErrorMsg('新管理密码至少 4 位');
      return;
    }
    setSubmitting(true);
    setErrorMsg(null);
    setNotice(null);
    try {
      await api.changeAdminPasscode(cleaned);
      setNewPasscode('');
      setShowChangePwd(false);
      setNotice('管理密码已更新，其他旧设备需重新验证');
    } catch (err) {
      setErrorMsg(err instanceof ApiError ? err.message : '修改失败');
    } finally {
      setSubmitting(false);
    }
  };

  const handleLogout = async () => {
    await api.logoutAdmin().catch(() => {});
    setAuthenticated(false);
    onAuthChange?.(false);
    setNotice('已退出房主管理态（本机已同步的账本仍保留在首页）');
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-end justify-center bg-[#101828]/50 backdrop-blur-[2px]"
      onClick={onClose}
      role="dialog"
      aria-modal="true"
      aria-label="房主管理"
    >
      <div
        className="w-full max-w-[430px] max-h-[88dvh] overflow-y-auto rounded-t-[24px] bg-[var(--bg-surface)] px-5 pb-[max(1.5rem,env(safe-area-inset-bottom))] pt-3 shadow-[var(--shadow-sheet)]"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="mx-auto mb-3 h-1 w-9 rounded-full bg-[var(--border-strong)]" />

        <div className="mb-3 flex items-center justify-between">
          <div className="flex items-center gap-2">
            <ShieldCheck className="h-5 w-5 text-[var(--accent)]" />
            <h2 className="text-[17px] font-extrabold text-[var(--ink-primary)]">房主管理</h2>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="关闭房主管理"
            className="pressable inline-flex h-8 w-8 items-center justify-center rounded-full text-[var(--ink-muted)]"
          >
            <X className="h-5 w-5" />
          </button>
        </div>

        {loading ? (
          <div className="py-8 text-center text-[13.5px] text-[var(--ink-muted)]">正在检查权限…</div>
        ) : !authenticated ? (
          <form onSubmit={handleAuthSubmit} className="space-y-3">
            <p className="text-[13px] leading-relaxed text-[var(--ink-secondary)]">
              {configured
                ? '输入房主管理密码，即可一键找回云端全部旅行账本，或修改服务器 AI 密钥（普通同行朋友看不到你的其他账本，也无法改动 AI 密钥）。'
                : '首次使用请设置一个房主管理密码（4–32 位），用于保护 AI 密钥与换机找回云端全部账本。'}
            </p>

            <input
              type="password"
              autoFocus
              value={passcode}
              onChange={(e) => {
                setPasscode(e.target.value);
                if (errorMsg) setErrorMsg(null);
              }}
              placeholder={configured ? '输入房主管理密码' : '设置 4–32 位管理密码'}
              className="w-full rounded-[12px] border border-[var(--border-strong)] bg-[var(--bg-inset)] px-3.5 py-3 text-[15px] font-bold text-[var(--ink-primary)] outline-none focus:border-[var(--accent)] focus:bg-[var(--bg-surface)]"
            />

            {errorMsg && (
              <div className="rounded-[10px] bg-[var(--negative-soft)] px-3 py-2 text-[12.5px] font-bold text-[var(--negative)]">
                {errorMsg}
              </div>
            )}

            <button
              type="submit"
              disabled={submitting || passcode.trim().length < 4}
              className="pressable inline-flex w-full items-center justify-center gap-1.5 rounded-[12px] bg-[var(--accent-solid)] py-3 text-[14.5px] font-bold text-[var(--accent-on)] disabled:opacity-45"
            >
              {submitting && <Loader2 className="h-4 w-4 animate-spin" />}
              <span>{configured ? '验证并同步云端账本' : '设置管理密码并登录'}</span>
            </button>
          </form>
        ) : (
          <div className="space-y-3">
            {notice && (
              <div className="flex items-start gap-1.5 rounded-[10px] border border-[var(--positive)]/25 bg-[var(--positive-soft)] px-3 py-2 text-[12.5px] font-bold text-[var(--positive)]">
                <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0" />
                <span>{notice}</span>
              </div>
            )}
            {errorMsg && (
              <div className="rounded-[10px] bg-[var(--negative-soft)] px-3 py-2 text-[12.5px] font-bold text-[var(--negative)]">
                {errorMsg}
              </div>
            )}

            <button
              type="button"
              disabled={syncing}
              onClick={() => void handleSyncCloudRooms()}
              className="pressable flex w-full items-center justify-between rounded-[14px] border border-[var(--accent-border)] bg-[var(--accent-soft)] px-4 py-3.5 text-left"
            >
              <div className="flex items-center gap-2.5">
                {syncing ? (
                  <Loader2 className="h-4.5 w-4.5 animate-spin text-[var(--accent)]" />
                ) : (
                  <CloudDownload className="h-4.5 w-4.5 text-[var(--accent)]" />
                )}
                <div>
                  <div className="text-[14px] font-extrabold text-[var(--ink-primary)]">
                    找回 / 同步云端全部账本
                  </div>
                  <div className="text-[11.5px] text-[var(--ink-secondary)]">
                    把服务器上所有历史旅行拉回本机首页清单
                  </div>
                </div>
              </div>
            </button>

            <button
              type="button"
              onClick={onOpenAiConfig}
              className="pressable flex w-full items-center justify-between rounded-[14px] border border-[var(--border-subtle)] bg-[var(--bg-inset)] px-4 py-3.5 text-left"
            >
              <div className="flex items-center gap-2.5">
                <KeyRound className="h-4.5 w-4.5 text-[var(--accent)]" />
                <div>
                  <div className="text-[14px] font-extrabold text-[var(--ink-primary)]">
                    配置 AI 模型密钥
                  </div>
                  <div className="text-[11.5px] text-[var(--ink-secondary)]">
                    更换 DeepSeek / 通义千问或自定义接口密钥
                  </div>
                </div>
              </div>
            </button>

            <div className="rounded-[14px] border border-[var(--border-subtle)] bg-[var(--bg-inset)] p-3">
              <button
                type="button"
                onClick={() => setShowChangePwd((v) => !v)}
                className="w-full text-left text-[13px] font-bold text-[var(--ink-secondary)]"
              >
                {showChangePwd ? '收起修改管理密码' : '修改房主管理密码'}
              </button>
              {showChangePwd && (
                <form onSubmit={handleChangePasscode} className="mt-2.5 flex gap-2">
                  <input
                    type="password"
                    value={newPasscode}
                    onChange={(e) => setNewPasscode(e.target.value)}
                    placeholder="输入新密码（4–32位）"
                    className="min-w-0 flex-1 rounded-[10px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-2 text-[13.5px] font-bold outline-none focus:border-[var(--accent)]"
                  />
                  <button
                    type="submit"
                    disabled={submitting || newPasscode.trim().length < 4}
                    className="pressable shrink-0 rounded-[10px] bg-[var(--accent-solid)] px-3.5 py-2 text-[13px] font-bold text-[var(--accent-on)] disabled:opacity-45"
                  >
                    保存
                  </button>
                </form>
              )}
            </div>

            <button
              type="button"
              onClick={() => void handleLogout()}
              className="pressable inline-flex w-full items-center justify-center gap-1.5 rounded-[12px] border border-[var(--border-subtle)] py-2.5 text-[13px] font-bold text-[var(--ink-muted)]"
            >
              <LogOut className="h-4 w-4" />
              退出房主验证
            </button>
          </div>
        )}
      </div>
    </div>
  );
}
