import crypto from 'node:crypto';
import path from 'node:path';

export interface ServerConfig {
  port: number;
  dbPath: string;
  sessionSecret: string;
  llmApiKey: string;
  llmBaseUrl: string;
  llmModel: string;
  llmTimeoutMs: number;
  aiDailyLimit: number;
  forceFxFallback: boolean;
  adminPasscode: string;
}

let cachedFallbackSecret: string | null = null;

export function loadServerConfig(overrides?: Partial<ServerConfig>): ServerConfig {
  if (!cachedFallbackSecret) {
    cachedFallbackSecret = crypto.randomBytes(32).toString('hex');
  }
  const port = Number(process.env.PORT ?? 3100);
  const dbPath = path.resolve(process.env.DB_PATH ?? './data/travel-ledger.db');
  const sessionSecret = process.env.SESSION_SECRET?.trim() || cachedFallbackSecret;
  const llmApiKey = (process.env.LLM_API_KEY ?? process.env.DEEPSEEK_API_KEY ?? '').trim();
  const llmBaseUrl = (process.env.LLM_BASE_URL ?? 'https://api.deepseek.com').trim();
  const llmModel = (process.env.LLM_MODEL ?? 'deepseek-chat').trim();
  const llmTimeoutMs = Number(process.env.LLM_TIMEOUT_MS ?? 15_000);
  const aiDailyLimit = Number(process.env.AI_DAILY_LIMIT ?? 300);
  const forceFxFallback = process.env.FORCE_FX_FALLBACK === '1';
  const adminPasscode = (process.env.ADMIN_PASSCODE ?? '').trim();

  return {
    port: Number.isFinite(port) && port > 0 ? port : 3100,
    dbPath,
    sessionSecret,
    llmApiKey,
    llmBaseUrl,
    llmModel,
    llmTimeoutMs: Number.isFinite(llmTimeoutMs) && llmTimeoutMs > 0 ? llmTimeoutMs : 15_000,
    aiDailyLimit: Number.isFinite(aiDailyLimit) && aiDailyLimit > 0 ? aiDailyLimit : 300,
    forceFxFallback,
    adminPasscode,
    ...overrides,
  };
}

/** Redacted startup summary — never prints plaintext secrets */
export function formatSafeStartupSummary(cfg: ServerConfig): string {
  const keyStatus = cfg.llmApiKey
    ? `configured (len=${cfg.llmApiKey.length}, model=${cfg.llmModel})`
    : 'not-configured (fallback to manual mode)';
  return `[travel-ledger] port=${cfg.port} db=${cfg.dbPath} llm=${keyStatus}`;
}
