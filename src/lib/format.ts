import { formatMinorAmount } from '@shared/currencies';
import type { ExpenseCategory, LedgerSnapshotDTO, SplitMode } from '@shared/schema';

export function getLocalDateString(now = new Date()): string {
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

export function formatDayHeading(dateStr: string): string {
  const today = getLocalDateString();
  const yd = new Date();
  yd.setDate(yd.getDate() - 1);
  const yesterday = getLocalDateString(yd);
  const [, mm, dd] = dateStr.split('-');
  const md = `${Number(mm)}月${Number(dd)}日`;
  if (dateStr === today) return `今天 · ${md}`;
  if (dateStr === yesterday) return `昨天 · ${md}`;
  return md;
}

export const CATEGORY_COLOR_VAR: Record<ExpenseCategory, string> = {
  餐饮: 'var(--cat-food)',
  交通: 'var(--cat-transport)',
  住宿: 'var(--cat-hotel)',
  玩乐: 'var(--cat-play)',
  购物: 'var(--cat-shop)',
  零食日用: 'var(--cat-daily)',
  其他: 'var(--cat-other)',
};

export const CATEGORY_HEX: Record<ExpenseCategory, string> = {
  餐饮: '#D96B27',
  交通: '#0B4F8A',
  住宿: '#2E6F40',
  玩乐: '#7A4B94',
  购物: '#B54708',
  零食日用: '#0E7490',
  其他: '#667085',
};

export const SPLIT_MODE_LABELS: Record<SplitMode, string> = {
  equal_all: '全员均分',
  equal_subset: '指定几人均分',
  mixed: '定向加项+均分',
  exact: '不等额精确分摊',
  personal_self: '自付纯个人',
  personal_for_other: '代付定向独享',
};

export function buildWeChatSettlementText(snapshot: LedgerSnapshotDTO): string {
  const base = snapshot.room.baseCurrency;
  const teamCommonMinor = snapshot.expenses
    .filter((e) => e.splitMode !== 'personal_self' && e.splitMode !== 'personal_for_other')
    .reduce((sum, e) => sum + e.baseAmountMinor, 0);

  const lines: string[] = [
    `【${snapshot.room.name} · AA 抵扣清账单】`,
    `全队共同总花销：${formatMinorAmount(teamCommonMinor, base)}`,
    '',
  ];

  if (snapshot.transfers.length === 0) {
    lines.push('全员账目已结清，无需转账。');
  } else {
    lines.push(`建议转账方案（共 ${snapshot.transfers.length} 笔，已抵扣）：`);
    snapshot.transfers.forEach((tr, idx) => {
      lines.push(
        `${idx + 1}. ${tr.fromMemberName} → ${tr.toMemberName}：${formatMinorAmount(tr.baseAmountMinor, base)}`,
      );
    });
  }

  lines.push('', '成员 AA 净额明细：');
  for (const b of snapshot.balances) {
    const parts = [
      `垫付 ${formatMinorAmount(b.paidMinor, base)}`,
      `应摊 ${formatMinorAmount(b.owedMinor, base)}`,
    ];
    if (b.sentRepayMinor > 0) parts.push(`已还 ${formatMinorAmount(b.sentRepayMinor, base)}`);
    if (b.receivedRepayMinor > 0)
      parts.push(`已收 ${formatMinorAmount(b.receivedRepayMinor, base)}`);
    parts.push(`剩余净额 ${formatMinorAmount(b.netMinor, base, { signed: true })}`);
    lines.push(`- ${b.memberName}：${parts.join('｜')}`);
  }
  return lines.join('\n');
}
