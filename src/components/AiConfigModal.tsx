import { useEffect, useState } from 'react';
import { CheckCircle2, ExternalLink, KeyRound, Trash2, X } from 'lucide-react';
import { ApiError, api } from '../lib/api';

type ProviderId = 'deepseek' | 'qwen' | 'custom';

interface AiConfigModalProps {
  onClose: () => void;
  onStatusChange?: (configured: boolean) => void;
}

const PROVIDERS: Array<{
  id: ProviderId;
  title: string;
  desc: string;
  keyUrl?: string;
  keyUrlLabel?: string;
}> = [
  {
    id: 'deepseek',
    title: 'DeepSeek',
    desc: '推荐 · 中文拆账快且便宜',
    keyUrl: 'https://platform.deepseek.com/api_keys',
    keyUrlLabel: '去 DeepSeek 获取 Key',
  },
  {
    id: 'qwen',
    title: '通义千问（百炼）',
    desc: '阿里云国内直连稳定',
    keyUrl: 'https://bailian.console.aliyun.com/?apiKey=1#/api-key',
    keyUrlLabel: '去阿里云百炼获取 Key',
  },
  {
    id: 'custom',
    title: '自定义兼容接口',
    desc: '其他 OpenAI 协议模型',
  },
];

export function AiConfigModal({ onClose, onStatusChange }: AiConfigModalProps) {
  const [loading, setLoading] = useState(true);
  const [provider, setProvider] = useState<ProviderId>('deepseek');
  const [apiKey, setApiKey] = useState('');
  const [maskedKey, setMaskedKey] = useState<string | null>(null);
  const [configured, setConfigured] = useState(false);
  const [source, setSource] = useState<'ui' | 'env' | 'none'>('none');
  const [baseUrl, setBaseUrl] = useState('');
  const [model, setModel] = useState('');
  const [showAdvanced, setShowAdvanced] = useState(false);
  const [testing, setTesting] = useState(false);
  const [statusMsg, setStatusMsg] = useState<{ kind: 'ok' | 'err'; text: string } | null>(null);

  useEffect(() => {
    let active = true;
    void (async () => {
      try {
        const { config } = await api.getAiConfig();
        if (!active) return;
        setProvider(config.provider);
        setMaskedKey(config.maskedKey);
        setConfigured(config.configured);
        setSource(config.source);
        setBaseUrl(config.baseUrl);
        setModel(config.model);
      } catch {
        // Ignore initial load error
      } finally {
        if (active) setLoading(false);
      }
    })();
    return () => {
      active = false;
    };
  }, []);

  const currentProvider = PROVIDERS.find((p) => p.id === provider) ?? PROVIDERS[0];

  const handleSaveAndTest = async (e: React.FormEvent) => {
    e.preventDefault();
    setStatusMsg(null);
    if (!apiKey.trim() && !configured) {
      setStatusMsg({ kind: 'err', text: '请先粘贴你的 API Key' });
      return;
    }
    setTesting(true);
    try {
      const res = await api.saveAndTestAiConfig({
        provider,
        apiKey: apiKey.trim() || undefined,
        baseUrl: provider === 'custom' || showAdvanced ? baseUrl.trim() || undefined : undefined,
        model: provider === 'custom' || showAdvanced ? model.trim() || undefined : undefined,
      });
      setConfigured(res.config.configured);
      setMaskedKey(res.config.maskedKey);
      setSource(res.config.source);
      setBaseUrl(res.config.baseUrl);
      setModel(res.config.model);
      setApiKey('');
      onStatusChange?.(res.config.configured);

      if (res.ok) {
        setStatusMsg({ kind: 'ok', text: '连接测试通过，AI 一句话拆账已启用' });
      } else {
        setStatusMsg({
          kind: 'err',
          text: `Key 已保存，但测通失败：${res.error ?? '请检查 Key 是否有效'}`,
        });
      }
    } catch (err) {
      setStatusMsg({
        kind: 'err',
        text: err instanceof ApiError ? err.message : '保存或测试失败，请稍后重试',
      });
    } finally {
      setTesting(false);
    }
  };

  const handleClear = async () => {
    setTesting(true);
    setStatusMsg(null);
    try {
      const res = await api.clearAiConfig();
      setConfigured(res.config.configured);
      setMaskedKey(res.config.maskedKey);
      setSource(res.config.source);
      setApiKey('');
      onStatusChange?.(res.config.configured);
      setStatusMsg({ kind: 'ok', text: '已清除本机保存的 API Key' });
    } catch (err) {
      setStatusMsg({
        kind: 'err',
        text: err instanceof ApiError ? err.message : '清除失败',
      });
    } finally {
      setTesting(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-end justify-center bg-[#101828]/45"
      onClick={onClose}
      role="dialog"
      aria-modal="true"
      aria-label="配置 AI 拆账模型"
    >
      <div
        className="w-full max-w-[430px] max-h-[88dvh] overflow-y-auto rounded-t-[24px] bg-[var(--bg-surface)] px-5 pb-[max(1.5rem,env(safe-area-inset-bottom))] pt-3 shadow-[var(--shadow-sheet)]"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="mx-auto mb-3 h-1 w-9 rounded-full bg-[var(--border-strong)]" />

        <div className="mb-3 flex items-center justify-between">
          <div className="flex items-center gap-2">
            <KeyRound className="h-5 w-5 text-[var(--accent)]" strokeWidth={2} />
            <h2 className="text-[17px] font-extrabold text-[var(--ink-primary)]">
              配置 AI 一句话拆账
            </h2>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="关闭 AI 配置"
            className="pressable inline-flex h-8 w-8 items-center justify-center rounded-full text-[var(--ink-muted)]"
          >
            <X className="h-5 w-5" strokeWidth={1.8} />
          </button>
        </div>

        {loading ? (
          <div className="py-10 text-center text-[13.5px] text-[var(--ink-muted)]">读取配置中…</div>
        ) : (
          <form onSubmit={handleSaveAndTest} className="space-y-4">
            {/* Current Status */}
            {configured && maskedKey && (
              <div className="flex items-center justify-between rounded-[12px] bg-[var(--positive-soft)] px-3.5 py-2.5 text-[13px]">
                <div className="flex items-center gap-2 font-bold text-[var(--positive)]">
                  <CheckCircle2 className="h-4 w-4 shrink-0" />
                  <span className="tnum">当前已配置：{maskedKey}</span>
                </div>
                {source === 'ui' && (
                  <button
                    type="button"
                    disabled={testing}
                    onClick={handleClear}
                    className="inline-flex items-center gap-1 text-[12px] font-bold text-[var(--negative)]"
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                    清除
                  </button>
                )}
              </div>
            )}

            {/* Provider Cards (Whole-card tap, zero radio circles) */}
            <div>
              <div className="mb-2 text-[12px] font-bold text-[var(--ink-secondary)]">
                选择模型服务商
              </div>
              <div className="space-y-2">
                {PROVIDERS.map((p) => {
                  const selected = provider === p.id;
                  return (
                    <button
                      key={p.id}
                      type="button"
                      onClick={() => {
                        setProvider(p.id);
                        setStatusMsg(null);
                      }}
                      className={`pressable flex w-full items-center justify-between rounded-[14px] border px-3.5 py-3 text-left ${
                        selected
                          ? 'border-[var(--accent)] bg-[var(--accent-soft)]'
                          : 'border-[var(--border-subtle)] bg-[var(--bg-inset)]'
                      }`}
                    >
                      <div>
                        <div className="text-[14.5px] font-extrabold text-[var(--ink-primary)]">
                          {p.title}
                        </div>
                        <div className="mt-0.5 text-[12px] text-[var(--ink-muted)]">{p.desc}</div>
                      </div>
                      {selected && (
                        <span className="rounded-full bg-[var(--accent-solid)] px-2.5 py-0.5 text-[11px] font-bold text-white">
                          已选
                        </span>
                      )}
                    </button>
                  );
                })}
              </div>
            </div>

            {/* API Key Input */}
            <div>
              <div className="mb-1.5 flex items-center justify-between">
                <label
                  htmlFor="ai-api-key"
                  className="text-[12px] font-bold text-[var(--ink-secondary)]"
                >
                  API Key（仅存本机服务端，不向同行展示明文）
                </label>
                {currentProvider.keyUrl && (
                  <a
                    href={currentProvider.keyUrl}
                    target="_blank"
                    rel="noreferrer"
                    className="inline-flex items-center gap-0.5 text-[12px] font-bold text-[var(--accent)]"
                  >
                    {currentProvider.keyUrlLabel}
                    <ExternalLink className="h-3 w-3" />
                  </a>
                )}
              </div>
              <input
                id="ai-api-key"
                type="password"
                autoComplete="off"
                value={apiKey}
                onChange={(e) => setApiKey(e.target.value)}
                placeholder={maskedKey ? `已保存 ${maskedKey}（留空保持不变，或输入新 Key 替换）` : '粘贴你的 sk-... 密钥'}
                className="tnum w-full rounded-[var(--radius-inner)] border border-[var(--border-subtle)] bg-[var(--bg-inset)] px-3.5 py-2.5 text-[14px] font-semibold outline-none focus:border-[var(--accent)] focus:bg-[var(--bg-surface)]"
              />
            </div>

            {/* Progressive Disclosure: Advanced / Custom fields */}
            {provider !== 'custom' && (
              <button
                type="button"
                onClick={() => setShowAdvanced((v) => !v)}
                className="text-[12px] font-semibold text-[var(--ink-muted)] underline-offset-2 hover:underline"
              >
                {showAdvanced ? '收起高级参数' : '高级参数（一般无需修改）'}
              </button>
            )}

            {(provider === 'custom' || showAdvanced) && (
              <div className="space-y-2.5 rounded-[12px] border border-[var(--border-subtle)] bg-[var(--bg-inset)] p-3">
                <div>
                  <label className="mb-1 block text-[11.5px] font-bold text-[var(--ink-secondary)]">
                    接口地址
                  </label>
                  <input
                    value={baseUrl}
                    onChange={(e) => setBaseUrl(e.target.value)}
                    placeholder="https://api.deepseek.com"
                    className="w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-2 text-[13px] outline-none"
                  />
                </div>
                <div>
                  <label className="mb-1 block text-[11.5px] font-bold text-[var(--ink-secondary)]">
                    模型名称
                  </label>
                  <input
                    value={model}
                    onChange={(e) => setModel(e.target.value)}
                    placeholder="deepseek-chat"
                    className="w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-2 text-[13px] outline-none"
                  />
                </div>
              </div>
            )}

            {statusMsg && (
              <div
                className={`rounded-[10px] px-3 py-2.5 text-[13px] font-bold ${
                  statusMsg.kind === 'ok'
                    ? 'bg-[var(--positive-soft)] text-[var(--positive)]'
                    : 'bg-[var(--negative-soft)] text-[var(--negative)]'
                }`}
              >
                {statusMsg.text}
              </div>
            )}

            <button
              type="submit"
              disabled={testing}
              className="pressable w-full rounded-[12px] bg-[var(--accent-solid)] py-3.5 text-[15px] font-bold text-[var(--accent-on)] disabled:opacity-50"
            >
              {testing ? '正在保存并测试连接…' : '保存并测试连接'}
            </button>
          </form>
        )}
      </div>
    </div>
  );
}
