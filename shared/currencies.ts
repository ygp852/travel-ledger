export interface CurrencyInfo {
  code: string;
  name: string;
  symbol: string;
  decimals: number;
  /** Static fallback rate: 1 unit of this currency = X CNY */
  fallbackRateToCNY: number;
}

export const BUILTIN_CURRENCIES: readonly CurrencyInfo[] = [
  { code: 'CNY', name: '人民币', symbol: '¥', decimals: 2, fallbackRateToCNY: 1.0 },
  { code: 'JPY', name: '日元', symbol: '¥', decimals: 0, fallbackRateToCNY: 0.0475 },
  { code: 'USD', name: '美元', symbol: '$', decimals: 2, fallbackRateToCNY: 7.25 },
  { code: 'EUR', name: '欧元', symbol: '€', decimals: 2, fallbackRateToCNY: 7.65 },
  { code: 'GBP', name: '英镑', symbol: '£', decimals: 2, fallbackRateToCNY: 9.15 },
  { code: 'HKD', name: '港币', symbol: 'HK$', decimals: 2, fallbackRateToCNY: 0.932 },
  { code: 'MOP', name: '澳门元', symbol: 'MOP$', decimals: 2, fallbackRateToCNY: 0.905 },
  { code: 'TWD', name: '新台币', symbol: 'NT$', decimals: 2, fallbackRateToCNY: 0.223 },
  { code: 'THB', name: '泰铢', symbol: '฿', decimals: 2, fallbackRateToCNY: 0.212 },
  { code: 'SGD', name: '新加坡元', symbol: 'S$', decimals: 2, fallbackRateToCNY: 5.38 },
  { code: 'MYR', name: '马来西亚林吉特', symbol: 'RM', decimals: 2, fallbackRateToCNY: 1.62 },
  { code: 'KRW', name: '韩元', symbol: '₩', decimals: 0, fallbackRateToCNY: 0.0051 },
  { code: 'VND', name: '越南盾', symbol: '₫', decimals: 0, fallbackRateToCNY: 0.000285 },
  { code: 'AUD', name: '澳元', symbol: 'A$', decimals: 2, fallbackRateToCNY: 4.62 },
  { code: 'CAD', name: '加元', symbol: 'C$', decimals: 2, fallbackRateToCNY: 5.08 },
  { code: 'CHF', name: '瑞士法郎', symbol: 'CHF ', decimals: 2, fallbackRateToCNY: 8.12 },
  { code: 'NZD', name: '新西兰元', symbol: 'NZ$', decimals: 2, fallbackRateToCNY: 4.18 },
  { code: 'AED', name: '阿联酋迪拉姆', symbol: 'AED ', decimals: 2, fallbackRateToCNY: 1.974 },
] as const;

const CURRENCY_MAP = new Map<string, CurrencyInfo>(
  BUILTIN_CURRENCIES.map((c) => [c.code, c]),
);

const ZERO_DECIMAL_SET = new Set(['JPY', 'KRW', 'VND']);

export function normalizeCurrencyCode(code: string): string {
  return code.trim().toUpperCase();
}

export function getCurrencyInfo(code: string): CurrencyInfo | undefined {
  return CURRENCY_MAP.get(normalizeCurrencyCode(code));
}

export function getCurrencyDecimals(code: string): number {
  const norm = normalizeCurrencyCode(code);
  const found = CURRENCY_MAP.get(norm);
  if (found) return found.decimals;
  return ZERO_DECIMAL_SET.has(norm) ? 0 : 2;
}

export function getCurrencySymbol(code: string): string {
  const norm = normalizeCurrencyCode(code);
  const found = CURRENCY_MAP.get(norm);
  return found ? found.symbol : `${norm} `;
}

export function pow10(decimals: number): number {
  return Math.pow(10, decimals);
}

/** Half-Up conversion from user-entered major unit to integer minor unit */
export function majorToMinor(major: number, currencyCode: string): number {
  const factor = pow10(getCurrencyDecimals(currencyCode));
  const sign = major < 0 ? -1 : 1;
  return sign * Math.floor(Math.abs(major) * factor + 0.5 + 1e-9);
}

export function minorToMajor(minor: number, currencyCode: string): number {
  const decimals = getCurrencyDecimals(currencyCode);
  return minor / pow10(decimals);
}

export function formatMinorAmount(
  minor: number,
  currencyCode: string,
  options?: { withSymbol?: boolean; withCode?: boolean; signed?: boolean },
): string {
  const norm = normalizeCurrencyCode(currencyCode);
  const decimals = getCurrencyDecimals(norm);
  const isNeg = minor < 0;
  const absMajor = Math.abs(minor) / pow10(decimals);
  const formatted = absMajor.toLocaleString('en-US', {
    minimumFractionDigits: decimals,
    maximumFractionDigits: decimals,
  });
  const sign = isNeg ? '-' : options?.signed && minor > 0 ? '+' : '';
  if (options?.withCode) {
    return `${sign}${formatted} ${norm}`;
  }
  if (options?.withSymbol !== false) {
    return `${sign}${getCurrencySymbol(norm)}${formatted}`;
  }
  return `${sign}${formatted}`;
}

/** Returns fallback rate: 1 unit of `from` = X units of `to`, rounded to 6 decimals */
export function getStaticFallbackRate(from: string, to: string): number | null {
  const f = normalizeCurrencyCode(from);
  const t = normalizeCurrencyCode(to);
  if (f === t) return 1.0;
  const fromInfo = CURRENCY_MAP.get(f);
  const toInfo = CURRENCY_MAP.get(t);
  if (!fromInfo || !toInfo) return null;
  const raw = fromInfo.fallbackRateToCNY / toInfo.fallbackRateToCNY;
  return Math.round(raw * 1_000_000) / 1_000_000;
}

export function getAllStaticFallbackRates(baseCurrency: string): Record<string, number> {
  const base = normalizeCurrencyCode(baseCurrency);
  const result: Record<string, number> = {};
  for (const item of BUILTIN_CURRENCIES) {
    const rate = getStaticFallbackRate(item.code, base);
    if (rate !== null) {
      result[item.code] = rate;
    }
  }
  return result;
}
