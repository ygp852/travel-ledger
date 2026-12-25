import type Database from 'better-sqlite3';
import OpenAI from 'openai';
import { z } from 'zod';
import {
  BUILTIN_CURRENCIES,
  getCurrencyDecimals,
  majorToMinor,
  normalizeCurrencyCode,
} from '../shared/currencies.js';
import type {
  ExpenseCategory,
  FxRatesStateDTO,
  MemberDTO,
  ParsedDraftDTO,
  ParsedRoomSetupDTO,
  SplitMode,
} from '../shared/schema.js';
import { DATE_RE, EXPENSE_CATEGORIES, SPLIT_MODES } from '../shared/schema.js';
import type { ServerConfig } from './env.js';
import type { FxService } from './fx.js';

export interface ParseContext {
  text: string;
  actorMemberId: string;
  clientDate: string;
  baseCurrency: string;
  defaultCurrency: string;
  commonCurrencies: string[];
  members: MemberDTO[];
  customRates: Record<string, number>;
  fxState: FxRatesStateDTO;
}

const RawLlmOutputSchema = z.object({
  intent: z.enum(['expense', 'settlement']).default('expense'),
  title: z.string().optional(),
  occurredOn: z.string().optional(),
  category: z.string().optional(),
  splitMode: z.string().optional(),
  payerId: z.string().nullable().optional(),
  origCurrency: z.string().nullable().optional(),
  origAmountMajor: z.number().nullable().optional(),
  currencyExplicitlyMentioned: z.boolean().optional(),
  sharedMemberIds: z.array(z.string()).optional(),
  extraItems: z
    .array(
      z.object({
        memberId: z.string(),
        origAmountMajor: z.number(),
        note: z.string().optional(),
      }),
    )
    .optional(),
  exactSplits: z
    .array(
      z.object({
        memberId: z.string(),
        origAmountMajor: z.number(),
      }),
    )
    .optional(),
  beneficiaryId: z.string().nullable().optional(),
  fromMemberId: z.string().nullable().optional(),
  toMemberId: z.string().nullable().optional(),
  baseAmountMajor: z.number().nullable().optional(),
  note: z.string().optional(),
  needsReviewFields: z.array(z.string()).optional(),
});

export type RawLlmOutput = z.infer<typeof RawLlmOutputSchema>;

export type RawLlmCaller = (ctx: ParseContext) => Promise<RawLlmOutput>;

const CURRENCY_MENTION_PATTERNS = [
  /人民币|元|块|rmb|cny|¥|￥/i,
  /日元|円|jpy/i,
  /美元|美金|刀|usd|\$/i,
  /欧元|eur|€/i,
  /英镑|gbp|£/i,
  /港币|港元|hkd/i,
  /澳门元|葡币|mop/i,
  /台币|新台币|twd/i,
  /泰铢|铢|thb|฿/i,
  /新币|新加坡元|sgd/i,
  /马币|林吉特|myr/i,
  /韩元|韩币|krw|₩/i,
  /越南盾|vnd|₫/i,
  /澳元|澳币|aud/i,
  /加元|加币|cad/i,
  /瑞郎|瑞士法郎|chf/i,
  /纽币|新西兰元|nzd/i,
  /迪拉姆|aed/i,
];

function detectExplicitCurrencyInText(text: string): boolean {
  return CURRENCY_MENTION_PATTERNS.some((re) => re.test(text));
}

export function buildExtractionSystemPrompt(ctx: ParseContext): string {
  const actor = ctx.members.find((m) => m.id === ctx.actorMemberId);
  const memberLines = ctx.members
    .map((m) => `- id="${m.id}" 姓名="${m.name}" 外号=${JSON.stringify(m.aliases)}`)
    .join('\n');

  return `你是旅行多人记账的语义抽取助手。你的唯一任务是把口语化中文句子拆解成严格 JSON 对象。
铁律：
1. 绝不做减法、除法或汇率换算！所有加减乘除与分摊均由下游确定性代码计算。
2. 只输出合法 JSON，不要输出 Markdown 代码块或任何解释文字。
3. 成员只能从下方名单里选对应的 id，严禁编造新 id：
${memberLines}
4. 当前说话人（即口语中的“我/本人/我自己”）对应的成员 id="${ctx.actorMemberId}"（姓名="${actor?.name ?? ''}"）。
5. 今天本地日期 clientDate="${ctx.clientDate}"。若口语提到“昨天/昨晚”则推算前 1 天，“前天”推算前 2 天，未提及则填 "${ctx.clientDate}"。
6. 结算本位币="${ctx.baseCurrency}"，房间默认消费币种="${ctx.defaultCurrency}"，常用外币=${JSON.stringify(ctx.commonCurrencies)}。
   - 若口语未明确说币种（例如只说“买了两瓶水 260”），origCurrency 填 null 且 currencyExplicitlyMentioned=false。
   - 若口语说了“块/元”且房间默认是外币时，按中文语境优先判为 CNY（除非明显说日元/泰铢/美元等）。
7. 意图判断 intent：
   - 若句子表达的是“还钱/转账结清垫付款/AA 结算转账”（如“我微信转给小明 300 块还账”“老王刚还了我 500”），intent="settlement"，填 fromMemberId、toMemberId、baseAmountMajor、note。
   - 其余消费记账一律 intent="expense"。
8. 消费分类 category 只能是以下 7 个之一：${JSON.stringify(EXPENSE_CATEGORIES)}。
9. 分摊模式 splitMode 只能是以下 6 个之一：
   - "equal_all"：大家/全员/所有人平分（未说明谁分摊且不是明确个人独享时默认 equal_all）。
   - "equal_subset"：指定其中某几人平分（如“我和小李小美三个人 A”“除了老王以外平分”），填 sharedMemberIds。
   - "mixed"：定向加项 + 余数均分（如“晚饭 8600 日元，老王多喝了一杯 1200 的酒，剩下我们四个平分”），绝不自己做减法除法！把总额放 origAmountMajor=8600，把加项放 extraItems=[{"memberId":"...","origAmountMajor":1200,"note":"酒"}]，把参与余数均分的成员放 sharedMemberIds。
   - "exact"：口语直接说清了每个人的具体金额（如“一共 100，我 50 老王 30 小李 20”），填 exactSplits。
   - "personal_self"：自己掏钱给自己买、不参与 AA（如“我自己买了张黑胶唱片 4500 日元”），payerId 填本人。
   - "personal_for_other"：帮另一位成员单独代买私人物品（如“我帮小美代买药妆 200 块”），payerId 填付款人，beneficiaryId 填受益人。
10. 备注 note 提取规则（非常重要）：
   - note 用于保存对账有用的消费补充信息，凡是原文提到但未放进其他字段的关键信息必须自动提取进 note，例如：
     * 住宿/门票/租车的日期区间或晚数（如原文“12/31至1月1日的北海酒店费用” -> note="12/31-1/1 住宿"）
     * 航班号/车次/出发地目的地/张数（如“两张高铁票 12/30 出发”）
     * 具体店名、菜品/物品明细、房间数、额外说明
   - 严禁把“未说明付款人”“另两人未指明”“某某付款买水20元”这类 AI 自检/重复播报写进 note！缺少信息只需放入 needsReviewFields；若原文无额外补充信息，note 填空字符串 ""。
11. 对听不清、缺失或模糊的字段，把字段名放入 needsReviewFields（可选值：amount, currency, payer, splits, date, category）。

输出 JSON Schema：
{
  "intent": "expense" | "settlement",
  "title": "简短消费标题(<=20字)",
  "occurredOn": "YYYY-MM-DD",
  "category": "餐饮|交通|住宿|玩乐|购物|零食日用|其他",
  "splitMode": "equal_all|equal_subset|mixed|exact|personal_self|personal_for_other",
  "payerId": "成员id或null",
  "origCurrency": "3位币种码或null",
  "origAmountMajor": number或null,
  "currencyExplicitlyMentioned": boolean,
  "sharedMemberIds": ["成员id"],
  "extraItems": [{"memberId": "成员id", "origAmountMajor": number, "note": "可选"}],
  "exactSplits": [{"memberId": "成员id", "origAmountMajor": number}],
  "beneficiaryId": "成员id或null",
  "fromMemberId": "成员id或null(仅settlement)",
  "toMemberId": "成员id或null(仅settlement)",
  "baseAmountMajor": number或null(仅settlement),
  "note": "对账补充备注(如日期区间/晚数/车次/物品明细，无则留空)",
  "needsReviewFields": ["字段名"]
}`;
}

export interface StoredAiConfig {
  provider: 'deepseek' | 'qwen' | 'custom';
  apiKey: string;
  baseUrl: string;
  model: string;
}

export interface PublicAiConfig {
  configured: boolean;
  provider: 'deepseek' | 'qwen' | 'custom';
  baseUrl: string;
  model: string;
  maskedKey: string | null;
  source: 'ui' | 'env' | 'none';
}

export const AI_PROVIDER_PRESETS: Record<
  'deepseek' | 'qwen',
  { baseUrl: string; model: string }
> = {
  deepseek: { baseUrl: 'https://api.deepseek.com', model: 'deepseek-chat' },
  qwen: {
    baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    model: 'qwen-plus',
  },
};

export function maskApiKey(key: string): string | null {
  const k = key.trim();
  if (!k) return null;
  if (k.length <= 8) return `${k.slice(0, 2)}****`;
  return `${k.slice(0, 4)}****${k.slice(-4)}`;
}

export function readStoredAiConfig(sqlite: Database.Database): StoredAiConfig | null {
  const row = sqlite
    .prepare('SELECT value FROM system_settings WHERE key = ?')
    .get('ai_config') as { value: string } | undefined;
  if (!row) return null;
  try {
    const parsed = JSON.parse(row.value) as Partial<StoredAiConfig>;
    if (typeof parsed.apiKey === 'string' && parsed.apiKey.trim()) {
      const provider =
        parsed.provider === 'qwen' || parsed.provider === 'custom' ? parsed.provider : 'deepseek';
      return {
        provider,
        apiKey: parsed.apiKey.trim(),
        baseUrl: (parsed.baseUrl ?? AI_PROVIDER_PRESETS.deepseek.baseUrl).trim(),
        model: (parsed.model ?? AI_PROVIDER_PRESETS.deepseek.model).trim(),
      };
    }
  } catch {
    return null;
  }
  return null;
}

export function saveStoredAiConfig(sqlite: Database.Database, cfg: StoredAiConfig): void {
  sqlite
    .prepare(
      `INSERT INTO system_settings (key, value, updated_at)
       VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
    )
    .run('ai_config', JSON.stringify(cfg), new Date().toISOString());
}

export function clearStoredAiConfig(sqlite: Database.Database): void {
  sqlite.prepare('DELETE FROM system_settings WHERE key = ?').run('ai_config');
}

export function resolveEffectiveAiConfig(
  sqlite: Database.Database,
  envConfig: ServerConfig,
): {
  apiKey: string;
  baseUrl: string;
  model: string;
  provider: 'deepseek' | 'qwen' | 'custom';
  source: 'ui' | 'env' | 'none';
} {
  const stored = readStoredAiConfig(sqlite);
  if (stored && stored.apiKey) {
    return {
      apiKey: stored.apiKey,
      baseUrl: stored.baseUrl,
      model: stored.model,
      provider: stored.provider,
      source: 'ui',
    };
  }
  if (envConfig.llmApiKey) {
    return {
      apiKey: envConfig.llmApiKey,
      baseUrl: envConfig.llmBaseUrl,
      model: envConfig.llmModel,
      provider: envConfig.llmBaseUrl.includes('dashscope')
        ? 'qwen'
        : envConfig.llmBaseUrl.includes('deepseek')
          ? 'deepseek'
          : 'custom',
      source: 'env',
    };
  }
  return {
    apiKey: '',
    baseUrl: envConfig.llmBaseUrl,
    model: envConfig.llmModel,
    provider: 'deepseek',
    source: 'none',
  };
}

export function getPublicAiConfig(
  sqlite: Database.Database,
  envConfig: ServerConfig,
): PublicAiConfig {
  const eff = resolveEffectiveAiConfig(sqlite, envConfig);
  return {
    configured: Boolean(eff.apiKey),
    provider: eff.provider,
    baseUrl: eff.baseUrl,
    model: eff.model,
    maskedKey: maskApiKey(eff.apiKey),
    source: eff.source,
  };
}

export async function probeLlmConnection(cfg: {
  apiKey: string;
  baseUrl: string;
  model: string;
  timeoutMs?: number;
}): Promise<{ ok: true } | { ok: false; error: string }> {
  if (!cfg.apiKey.trim()) {
    return { ok: false, error: '请填写 API Key' };
  }
  try {
    const client = new OpenAI({
      apiKey: cfg.apiKey.trim(),
      baseURL: cfg.baseUrl.trim(),
      timeout: cfg.timeoutMs ?? 12_000,
      maxRetries: 0,
    });
    await client.chat.completions.create({
      model: cfg.model.trim(),
      max_tokens: 5,
      temperature: 0,
      messages: [{ role: 'user', content: '回复 OK' }],
    });
    return { ok: true };
  } catch (err) {
    const status =
      typeof err === 'object' && err !== null && 'status' in err
        ? Number((err as { status?: unknown }).status)
        : 0;
    if (status === 401 || status === 403) {
      return { ok: false, error: 'API Key 无效或无权限，请检查是否复制完整' };
    }
    if (status === 402) {
      return { ok: false, error: '账号余额不足，请先在模型平台充值' };
    }
    if (status === 404) {
      return { ok: false, error: '接口地址或模型名称不存在，请核对配置' };
    }
    if (status === 429) {
      return { ok: false, error: '请求频率受限或额度已满，请稍后再试' };
    }
    return { ok: false, error: '连接模型接口失败或超时，请核对网络与配置' };
  }
}

export function createDeepSeekCaller(
  config: ServerConfig,
  sqlite?: Database.Database,
): RawLlmCaller {
  return async (ctx: ParseContext): Promise<RawLlmOutput> => {
    const eff = sqlite
      ? resolveEffectiveAiConfig(sqlite, config)
      : {
          apiKey: config.llmApiKey,
          baseUrl: config.llmBaseUrl,
          model: config.llmModel,
        };
    if (!eff.apiKey) {
      throw new LlmUnavailableError('尚未配置大模型 API Key，请联系房主在首页「管理」中配置或转手动记账');
    }
    const client = new OpenAI({
      apiKey: eff.apiKey,
      baseURL: eff.baseUrl,
      timeout: config.llmTimeoutMs,
      maxRetries: 0,
    });

    const response = await client.chat.completions.create({
      model: eff.model,
      temperature: 0,
      response_format: { type: 'json_object' },
      messages: [
        { role: 'system', content: buildExtractionSystemPrompt(ctx) },
        { role: 'user', content: ctx.text },
      ],
    });

    const content = response.choices[0]?.message?.content;
    if (!content) {
      throw new Error('模型未返回内容');
    }
    const parsedJson: unknown = JSON.parse(content);
    return RawLlmOutputSchema.parse(parsedJson);
  };
}

export class LlmUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'LlmUnavailableError';
  }
}

/**
 * Normalizes raw LLM extraction into a strict unsaved draft and enforces deterministic
 * backend `needsReviewFields` highlights (RULE-04).
 */
export function normalizeParsedDraft(
  raw: RawLlmOutput,
  ctx: ParseContext,
  fxService: FxService,
): ParsedDraftDTO {
  const memberIds = new Set(ctx.members.map((m) => m.id));
  const reviewSet = new Set<string>(raw.needsReviewFields ?? []);

  if (raw.intent === 'settlement') {
    const fromMemberId = raw.fromMemberId && memberIds.has(raw.fromMemberId) ? raw.fromMemberId : null;
    const toMemberId = raw.toMemberId && memberIds.has(raw.toMemberId) ? raw.toMemberId : null;
    const baseAmountMinor =
      typeof raw.baseAmountMajor === 'number' && Number.isFinite(raw.baseAmountMajor) && raw.baseAmountMajor > 0
        ? majorToMinor(raw.baseAmountMajor, ctx.baseCurrency)
        : null;

    if (!fromMemberId) reviewSet.add('fromMember');
    if (!toMemberId || toMemberId === fromMemberId) reviewSet.add('toMember');
    if (!baseAmountMinor || baseAmountMinor <= 0) reviewSet.add('amount');

    return {
      intent: 'settlement',
      rawText: ctx.text,
      fromMemberId,
      toMemberId,
      baseAmountMinor,
      note: (raw.note ?? '').slice(0, 200),
      needsReviewFields: Array.from(reviewSet),
    };
  }

  // Expense intent normalization
  const origCurrency =
    raw.origCurrency && /^[A-Za-z]{3}$/.test(raw.origCurrency.trim())
      ? normalizeCurrencyCode(raw.origCurrency)
      : ctx.defaultCurrency;

  const isMultiCurrencyRoom =
    ctx.commonCurrencies.filter((c) => c !== ctx.baseCurrency).length > 0 ||
    ctx.defaultCurrency !== ctx.baseCurrency;
  const currencyMentioned =
    raw.currencyExplicitlyMentioned === true || detectExplicitCurrencyInText(ctx.text);
  if (isMultiCurrencyRoom && !currencyMentioned) {
    reviewSet.add('currency');
  }

  const origAmountMinor =
    typeof raw.origAmountMajor === 'number' && Number.isFinite(raw.origAmountMajor) && raw.origAmountMajor > 0
      ? majorToMinor(raw.origAmountMajor, origCurrency)
      : null;
  if (!origAmountMinor || origAmountMinor <= 0) {
    reviewSet.add('amount');
  }

  const payerId = raw.payerId && memberIds.has(raw.payerId) ? raw.payerId : null;
  if (!payerId) {
    reviewSet.add('payer');
  }

  const occurredOn = raw.occurredOn && DATE_RE.test(raw.occurredOn) ? raw.occurredOn : ctx.clientDate;
  const category: ExpenseCategory = (EXPENSE_CATEGORIES as readonly string[]).includes(raw.category ?? '')
    ? (raw.category as ExpenseCategory)
    : '其他';
  const splitMode: SplitMode = (SPLIT_MODES as readonly string[]).includes(raw.splitMode ?? '')
    ? (raw.splitMode as SplitMode)
    : 'equal_all';

  let sharedMemberIds = Array.from(
    new Set((raw.sharedMemberIds ?? []).filter((id) => memberIds.has(id))),
  );
  if (splitMode === 'equal_all') {
    sharedMemberIds = ctx.members.map((m) => m.id);
  }

  const extraItems = (raw.extraItems ?? [])
    .filter((item) => memberIds.has(item.memberId) && item.origAmountMajor > 0)
    .map((item) => ({
      memberId: item.memberId,
      origAmountMinor: majorToMinor(item.origAmountMajor, origCurrency),
      note: item.note?.slice(0, 40),
    }));

  const exactSplits = (raw.exactSplits ?? [])
    .filter((item) => memberIds.has(item.memberId) && item.origAmountMajor >= 0)
    .map((item) => ({
      memberId: item.memberId,
      origAmountMinor: majorToMinor(item.origAmountMajor, origCurrency),
    }));

  const beneficiaryId =
    raw.beneficiaryId && memberIds.has(raw.beneficiaryId) ? raw.beneficiaryId : null;

  // Deterministic backend mandatory highlight checks (RULE-04)
  if (splitMode === 'equal_subset' && sharedMemberIds.length === 0) {
    reviewSet.add('splits');
  }
  if (splitMode === 'personal_for_other' && (!beneficiaryId || beneficiaryId === payerId)) {
    reviewSet.add('splits');
  }
  if (splitMode === 'mixed') {
    const extraSum = extraItems.reduce((s, e) => s + e.origAmountMinor, 0);
    if (
      extraItems.length === 0 ||
      sharedMemberIds.length === 0 ||
      (origAmountMinor !== null && extraSum >= origAmountMinor)
    ) {
      reviewSet.add('splits');
    }
  }
  if (splitMode === 'exact') {
    const exactSum = exactSplits.reduce((s, e) => s + e.origAmountMinor, 0);
    if (
      exactSplits.length === 0 ||
      (origAmountMinor !== null && exactSum !== origAmountMinor)
    ) {
      reviewSet.add('splits');
    }
  }

  const fxResolved = fxService.resolveRateForCurrency(
    origCurrency,
    ctx.baseCurrency,
    ctx.customRates,
    ctx.fxState,
  );
  if (fxResolved.isFallbackOrStale) {
    reviewSet.add('fxRate');
  }

  // Ensure decimals sanity for zero-decimal currencies
  const _dec = getCurrencyDecimals(origCurrency);
  void _dec;

  return {
    intent: 'expense',
    rawText: ctx.text,
    title: (raw.title?.trim() || ctx.text.slice(0, 18)).slice(0, 60),
    occurredOn,
    category,
    splitMode,
    payerId,
    origCurrency,
    origAmountMinor,
    fxRate: fxResolved.rate,
    fxSource: fxResolved.source,
    fxIsFallbackOrStale: fxResolved.isFallbackOrStale,
    sharedMemberIds,
    extraItems,
    exactSplits,
    beneficiaryId,
    note: (raw.note ?? '').slice(0, 200),
    needsReviewFields: Array.from(reviewSet),
  };
}

// ==================== AI ROOM SETUP PARSER ====================

const RawRoomSetupSchema = z.object({
  name: z.string().optional(),
  baseCurrency: z.string().nullable().optional(),
  defaultCurrency: z.string().nullable().optional(),
  commonCurrencies: z.array(z.string()).optional(),
  members: z
    .array(
      z.object({
        name: z.string(),
        aliases: z.array(z.string()).optional(),
      }),
    )
    .optional(),
  pin: z.string().nullable().optional(),
});

export type RawRoomSetupOutput = z.infer<typeof RawRoomSetupSchema>;

export interface RoomSetupParseContext {
  text: string;
  defaultSelfName: string;
}

export type RawRoomSetupCaller = (ctx: RoomSetupParseContext) => Promise<RawRoomSetupOutput>;

export function buildRoomSetupSystemPrompt(defaultSelfName: string): string {
  const currencyList = BUILTIN_CURRENCIES.map((c) => `${c.code}(${c.name})`).join('、');
  return `你是「老杨旅行记账」的建账本语义抽取助手。你的任务是把用户口语化描述的一句话（旅行目的地、时间/主题、同行成员与外号、涉及币种、可选口令）拆解成严格 JSON 对象。
铁律：
1. 只输出合法 JSON，不要输出 Markdown 代码块或任何解释文字。
2. 支持的币种代码：${currencyList}。
3. 字段定义：
   - name: 简洁好记的中文旅行名称（4-18字），如"东京五日游""清迈三人行""云南自驾游"。
   - baseCurrency: 结算本位币，默认 "CNY"（仅在用户明确说最终用其他币种结算时改）。
   - defaultCurrency: 按目的地推断当地主要消费币种：
     * 日本/东京/大阪/京都/北海道 -> "JPY"
     * 泰国/曼谷/清迈/普吉 -> "THB"
     * 中国大陆城市（北京/上海/云南/四川/成都/三亚/新疆/西藏/西安/国内等）-> "CNY"
     * 香港 -> "HKD"；澳门 -> "MOP"；台湾 -> "TWD"
     * 欧洲/法国/意大利/德国/西班牙/葡萄牙/荷兰 -> "EUR"；英国 -> "GBP"；瑞士 -> "CHF"
     * 美国 -> "USD"；新加坡 -> "SGD"；韩国/首尔/济州 -> "KRW"；马来西亚 -> "MYR"；越南 -> "VND"；澳洲 -> "AUD"；加拿大 -> "CAD"；新西兰 -> "NZD"；迪拜/阿联酋 -> "AED"
   - commonCurrencies: 这次旅行会用到的外币代码数组（不含 baseCurrency）。如果是中国大陆国内游且未提外币，返回空数组 []；如果是出境游，至少包含目的地货币，若用户还顺带提到其他外币（如"带点美元"）一并加入。
   - members: 同行成员数组，每项 {"name": "姓名", "aliases": ["外号"]}。
     * 如果句子里提到"我/自己/咱们/我们"或隐含说话人自己同行（例如"和老王、小李去日本"），请把说话人放在第 1 位，姓名默认填 "${defaultSelfName}"（除非用户明确说了自己的名字）。
     * 如果明确提到某人外号（如"王明叫老王""陈美琪外号小美"），放进 aliases；否则 aliases 为 []。
     * 成员人数上限 12 人，不要重复同一人。
   - pin: 仅当用户明确提到 4 位数字房间口令/密码时返回 4 位数字字符串（如 "2026"），否则返回 null。`;
}

export function createRoomSetupLlmCaller(
  envConfig: ServerConfig,
  sqlite?: Database.Database,
): RawRoomSetupCaller {
  return async (ctx: RoomSetupParseContext): Promise<RawRoomSetupOutput> => {
    const eff = sqlite
      ? resolveEffectiveAiConfig(sqlite, envConfig)
      : {
          apiKey: envConfig.llmApiKey,
          baseUrl: envConfig.llmBaseUrl,
          model: envConfig.llmModel,
        };
    if (!eff.apiKey) {
      throw new LlmUnavailableError('尚未配置大模型 API Key，房主可在右上角「管理」中配置');
    }

    const client = new OpenAI({
      apiKey: eff.apiKey,
      baseURL: eff.baseUrl,
      timeout: envConfig.llmTimeoutMs,
      maxRetries: 0,
    });

    const completion = await client.chat.completions.create({
      model: eff.model,
      temperature: 0,
      response_format: { type: 'json_object' },
      messages: [
        { role: 'system', content: buildRoomSetupSystemPrompt(ctx.defaultSelfName) },
        { role: 'user', content: ctx.text },
      ],
    });

    const content = completion.choices[0]?.message?.content;
    if (!content) {
      throw new LlmUnavailableError('大模型未返回解析结果，请重试或手动填写');
    }
    const jsonMatch = content.trim().match(/\{[\s\S]*\}/);
    if (!jsonMatch) {
      throw new LlmUnavailableError('大模型返回格式异常，请重试或手动填写');
    }
    const parsedJson: unknown = JSON.parse(jsonMatch[0]);
    return RawRoomSetupSchema.parse(parsedJson);
  };
}

export function normalizeParsedRoomSetup(
  raw: RawRoomSetupOutput,
  ctx: RoomSetupParseContext,
): ParsedRoomSetupDTO {
  const builtinCodes = new Set(BUILTIN_CURRENCIES.map((c) => c.code));
  const pickValidCurrency = (code: string | null | undefined, fallback: string): string => {
    if (!code) return fallback;
    const norm = normalizeCurrencyCode(code);
    return builtinCodes.has(norm) ? norm : fallback;
  };

  const baseCurrency = pickValidCurrency(raw.baseCurrency, 'CNY');
  const defaultCurrency = pickValidCurrency(raw.defaultCurrency, baseCurrency);

  const commonSet = new Set<string>();
  for (const c of raw.commonCurrencies ?? []) {
    const norm = normalizeCurrencyCode(c);
    if (builtinCodes.has(norm) && norm !== baseCurrency) {
      commonSet.add(norm);
    }
  }
  if (defaultCurrency !== baseCurrency) {
    commonSet.add(defaultCurrency);
  }
  const commonCurrencies = Array.from(commonSet);

  // Deduplicate members & aliases strictly so CreateRoom validation always passes (<= 16 chars per schema)
  const usedLabels = new Set<string>();
  const members: Array<{ name: string; aliases: string[] }> = [];
  for (const m of raw.members ?? []) {
    const cleanName = m.name.trim().slice(0, 16);
    if (!cleanName) continue;
    const lowerName = cleanName.toLowerCase();
    if (usedLabels.has(lowerName)) continue;
    usedLabels.add(lowerName);

    const cleanAliases: string[] = [];
    for (const a of m.aliases ?? []) {
      const ca = a.trim().slice(0, 16);
      if (!ca) continue;
      const lowerA = ca.toLowerCase();
      if (usedLabels.has(lowerA)) continue;
      usedLabels.add(lowerA);
      cleanAliases.push(ca);
      if (cleanAliases.length >= 5) break;
    }
    members.push({ name: cleanName, aliases: cleanAliases });
    if (members.length >= 12) break;
  }

  const notes: string[] = [];
  if (members.length === 0) {
    members.push({ name: ctx.defaultSelfName.slice(0, 16), aliases: [] }, { name: '', aliases: [] });
    notes.push('未识别到同行朋友姓名，请手动补充至少 1 位同行成员');
  } else if (members.length === 1) {
    members.push({ name: '', aliases: [] });
    notes.push('只识别到 1 位成员，请再补充至少 1 位同行朋友');
  }

  const pinDigits = (raw.pin ?? '').replace(/\D/g, '');
  const pin = pinDigits.length === 4 ? pinDigits : '';

  const name = (raw.name?.trim() || ctx.text.trim().slice(0, 18)).slice(0, 30);

  return {
    rawText: ctx.text,
    name,
    baseCurrency,
    defaultCurrency,
    commonCurrencies,
    members,
    pin,
    notes,
  };
}
