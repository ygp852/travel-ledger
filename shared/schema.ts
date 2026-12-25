import { z } from 'zod';

export const EXPENSE_CATEGORIES = [
  '餐饮',
  '交通',
  '住宿',
  '玩乐',
  '购物',
  '零食日用',
  '其他',
] as const;

export type ExpenseCategory = (typeof EXPENSE_CATEGORIES)[number];

export const SPLIT_MODES = [
  'equal_all',
  'equal_subset',
  'mixed',
  'exact',
  'personal_self',
  'personal_for_other',
] as const;

export type SplitMode = (typeof SPLIT_MODES)[number];

export const FX_SOURCES = ['custom', 'live', 'fallback', 'manual', 'same'] as const;
export type FxSource = (typeof FX_SOURCES)[number];

export const ISO_CURRENCY_RE = /^[A-Z]{3}$/;
export const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
export const PIN_RE = /^\d{4}$/;

export const CurrencyCodeSchema = z
  .string()
  .trim()
  .transform((v) => v.toUpperCase())
  .refine((v) => ISO_CURRENCY_RE.test(v), '币种须为 3 位字母代码（如 CNY、JPY）');

export const MemberInputSchema = z.object({
  id: z.string().trim().min(1).optional(),
  name: z.string().trim().min(1, '成员名称不能为空').max(16, '成员名称最多 16 字'),
  aliases: z
    .array(z.string().trim().min(1).max(16))
    .max(10)
    .default([]),
});

export const CreateRoomSchema = z.object({
  name: z.string().trim().min(1, '请填写旅行名称').max(30, '旅行名称最多 30 字'),
  baseCurrency: CurrencyCodeSchema.default('CNY'),
  commonCurrencies: z.array(CurrencyCodeSchema).max(18).default([]),
  defaultCurrency: CurrencyCodeSchema.optional(),
  members: z
    .array(MemberInputSchema)
    .min(2, '至少添加 2 位同行成员')
    .max(12, '单房间最多 12 位成员'),
  pin: z
    .string()
    .trim()
    .refine((v) => v === '' || PIN_RE.test(v), '房间口令须为 4 位数字')
    .optional(),
});

export const VerifyPinSchema = z.object({
  pin: z.string().trim().regex(PIN_RE, '请输入 4 位数字口令'),
});

export const UpdateSettingsSchema = z.object({
  name: z.string().trim().min(1).max(30).optional(),
  defaultCurrency: CurrencyCodeSchema.optional(),
  commonCurrencies: z.array(CurrencyCodeSchema).max(18).optional(),
  members: z
    .array(
      z.object({
        id: z.string().trim().min(1).optional(),
        name: z.string().trim().min(1, '成员名称不能为空').max(16, '成员名称最多 16 字'),
        aliases: z.array(z.string().trim().min(1).max(16)).max(10).default([]),
      }),
    )
    .min(2, '房间至少保留 2 位成员')
    .max(12, '单房间最多 12 位成员')
    .optional(),
  customRates: z
    .record(
      z.string(),
      z.number().positive('自定义汇率必须大于 0').nullable(),
    )
    .optional(),
  pinAction: z
    .discriminatedUnion('type', [
      z.object({ type: z.literal('keep') }),
      z.object({ type: z.literal('disable') }),
      z.object({ type: z.literal('set'), pin: z.string().trim().regex(PIN_RE, '口令须为 4 位数字') }),
    ])
    .optional(),
});

export const ExtraItemSchema = z.object({
  memberId: z.string().min(1),
  origAmountMinor: z.number().int().positive('定向加项金额必须大于 0'),
  note: z.string().trim().max(40).optional(),
});

export const ExactSplitSchema = z.object({
  memberId: z.string().min(1),
  origAmountMinor: z.number().int().nonnegative('分摊金额不能为负'),
});

export const ExpenseMutationSchema = z.object({
  clientRequestId: z.string().trim().min(1).max(100),
  title: z.string().trim().min(1, '请填写消费说明').max(60, '消费说明最多 60 字'),
  occurredOn: z.string().regex(DATE_RE, '日期格式须为 YYYY-MM-DD'),
  category: z.enum(EXPENSE_CATEGORIES),
  splitMode: z.enum(SPLIT_MODES),
  payerId: z.string().min(1, '请选择付款人'),
  origCurrency: CurrencyCodeSchema,
  origAmountMinor: z.number().int().positive('消费金额必须大于 0'),
  fxRate: z.number().positive('汇率必须大于 0'),
  fxSource: z.enum(FX_SOURCES).default('live'),
  sharedMemberIds: z.array(z.string().min(1)).default([]),
  extraItems: z.array(ExtraItemSchema).default([]),
  exactSplits: z.array(ExactSplitSchema).default([]),
  beneficiaryId: z.string().min(1).optional(),
  rawText: z.string().trim().max(500).optional(),
  note: z.string().trim().max(200, '备注最多 200 字').default(''),
  actorName: z.string().trim().min(1).max(20),
});

export const UpdateExpenseSchema = ExpenseMutationSchema.extend({
  version: z.number().int().positive('缺少有效版本号'),
});

export const CreateSettlementSchema = z.object({
  clientRequestId: z.string().trim().min(1).max(100),
  fromMemberId: z.string().min(1, '请选择还款人'),
  toMemberId: z.string().min(1, '请选择收款人'),
  baseAmountMinor: z.number().int().positive('还款金额必须大于 0'),
  note: z.string().trim().max(200, '备注最多 200 字').default(''),
  actorName: z.string().trim().min(1).max(20),
});

export const ParseRequestSchema = z.object({
  text: z.string().trim().min(1, '请输入记账内容').max(500, '单次输入不能超过 500 字'),
  actorMemberId: z.string().min(1),
  clientDate: z.string().regex(DATE_RE, '本地日期格式无效'),
});

export interface MemberDTO {
  id: string;
  name: string;
  aliases: string[];
  sortOrder: number;
}

export interface ExpenseSplitDTO {
  memberId: string;
  origShareMinor: number;
  baseShareMinor: number;
  extraOrigMinor: number;
}

export interface ExpenseDTO {
  id: string;
  roomId: string;
  clientRequestId: string;
  title: string;
  occurredOn: string;
  category: ExpenseCategory;
  splitMode: SplitMode;
  payerId: string;
  origCurrency: string;
  origAmountMinor: number;
  fxRate: number;
  fxSource: FxSource;
  baseAmountMinor: number;
  rawText: string | null;
  note: string;
  createdByName: string;
  updatedByName: string;
  version: number;
  createdAt: string;
  splits: ExpenseSplitDTO[];
}

export interface SettlementDTO {
  id: string;
  roomId: string;
  clientRequestId: string;
  fromMemberId: string;
  toMemberId: string;
  baseAmountMinor: number;
  note: string;
  createdByName: string;
  createdAt: string;
}

export interface RoomMetaDTO {
  id: string;
  name: string;
  baseCurrency: string;
  defaultCurrency: string;
  commonCurrencies: string[];
  hasPin: boolean;
  members: MemberDTO[];
  customRates: Record<string, number>;
  aiCallsToday: number;
  aiDailyLimit: number;
  llmConfigured: boolean;
}

export interface RoomSummaryDTO {
  id: string;
  name: string;
  baseCurrency: string;
  defaultCurrency: string;
  memberCount: number;
  hasPin: boolean;
  createdAt: string;
}

export interface MemberBalanceDTO {
  memberId: string;
  memberName: string;
  paidMinor: number;
  owedMinor: number;
  sentRepayMinor: number;
  receivedRepayMinor: number;
  netMinor: number;
}

export interface SuggestedTransferDTO {
  fromMemberId: string;
  fromMemberName: string;
  toMemberId: string;
  toMemberName: string;
  baseAmountMinor: number;
}

export interface FxRatesStateDTO {
  baseCurrency: string;
  rates: Record<string, number>;
  fetchedAt: string | null;
  source: 'live' | 'fallback';
  isStaleOrFallback: boolean;
}

export interface LedgerSnapshotDTO {
  room: RoomMetaDTO;
  expenses: ExpenseDTO[];
  settlements: SettlementDTO[];
  fx: FxRatesStateDTO;
  balances: MemberBalanceDTO[];
  transfers: SuggestedTransferDTO[];
}

export interface ParsedExpenseDraftDTO {
  intent: 'expense';
  rawText: string;
  title: string;
  occurredOn: string;
  category: ExpenseCategory;
  splitMode: SplitMode;
  payerId: string | null;
  origCurrency: string;
  origAmountMinor: number | null;
  fxRate: number;
  fxSource: FxSource;
  fxIsFallbackOrStale: boolean;
  sharedMemberIds: string[];
  extraItems: Array<{ memberId: string; origAmountMinor: number; note?: string }>;
  exactSplits: Array<{ memberId: string; origAmountMinor: number }>;
  beneficiaryId: string | null;
  note: string;
  needsReviewFields: string[];
}

export interface ParsedSettlementDraftDTO {
  intent: 'settlement';
  rawText: string;
  fromMemberId: string | null;
  toMemberId: string | null;
  baseAmountMinor: number | null;
  note: string;
  needsReviewFields: string[];
}

export type ParsedDraftDTO = ParsedExpenseDraftDTO | ParsedSettlementDraftDTO;

export const ParseRoomSetupSchema = z.object({
  text: z
    .string()
    .trim()
    .min(1, '请先说出或输入这次旅行和同行朋友')
    .max(500, '单次输入不能超过 500 字'),
  defaultSelfName: z.string().trim().min(1).max(20).optional().default('老杨'),
});

export interface ParsedRoomSetupDTO {
  rawText: string;
  name: string;
  baseCurrency: string;
  defaultCurrency: string;
  commonCurrencies: string[];
  members: Array<{ name: string; aliases: string[] }>;
  pin: string;
  notes: string[];
}
