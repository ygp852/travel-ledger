import { useEffect, useMemo, useState } from 'react';
import { formatMinorAmount, getCurrencyDecimals, minorToMajor } from '@shared/currencies';
import { computeAnalytics } from '@shared/ledger-math';
import type { ExpenseDTO, MemberDTO, RoomMetaDTO } from '@shared/schema';
import { RefreshCw } from 'lucide-react';
import { Bar, BarChart, Cell, Pie, PieChart, ResponsiveContainer, Tooltip, XAxis } from 'recharts';
import { CATEGORY_COLOR_VAR, CATEGORY_HEX } from '../lib/format';

interface AnalyticsTabProps {
  room: RoomMetaDTO;
  expenses: ExpenseDTO[];
  actorMember: MemberDTO;
  refreshing?: boolean;
  onRefresh?: () => void;
}

export function AnalyticsTab({
  room,
  expenses,
  actorMember,
  refreshing = false,
  onRefresh,
}: AnalyticsTabProps) {
  const [view, setView] = useState<'personal' | 'team'>('personal');
  const [selectedMemberId, setSelectedMemberId] = useState(actorMember.id);
  const [includePersonalInTeam, setIncludePersonalInTeam] = useState(false);

  // Sync viewed member whenever current actor identity changes
  useEffect(() => {
    setSelectedMemberId(actorMember.id);
  }, [actorMember.id]);

  const baseDecimals = getCurrencyDecimals(room.baseCurrency);

  const effectiveMemberId = room.members.some((m) => m.id === selectedMemberId)
    ? selectedMemberId
    : actorMember.id;
  const targetMember = room.members.find((m) => m.id === effectiveMemberId) ?? actorMember;

  const data = useMemo(
    () => computeAnalytics(expenses, view, effectiveMemberId, includePersonalInTeam),
    [expenses, view, effectiveMemberId, includePersonalInTeam],
  );

  const pieData = data.byCategory.map((item) => ({
    name: item.category,
    value: minorToMajor(item.amountMinor, room.baseCurrency),
    color: CATEGORY_HEX[item.category],
  }));

  const barData = data.byDate.map((item) => ({
    date: item.date.slice(5).replace('-', '/'),
    amount: minorToMajor(item.amountMinor, room.baseCurrency),
    amountMinor: item.amountMinor,
  }));

  return (
    <div className="space-y-3.5">
      {/* Segmented View Switcher + Refresh */}
      <div className="flex items-center gap-2">
        <div className="grid flex-1 grid-cols-2 rounded-[14px] bg-[var(--bg-subtle)] p-1">
          <button
            type="button"
            onClick={() => setView('personal')}
            className={`pressable rounded-[10px] py-2.5 text-[13.5px] font-bold ${
              view === 'personal'
                ? 'bg-[var(--bg-surface)] text-[var(--ink-primary)] shadow-xs'
                : 'text-[var(--ink-secondary)]'
            }`}
          >
            我个人实际花销
          </button>
          <button
            type="button"
            onClick={() => setView('team')}
            className={`pressable rounded-[10px] py-2.5 text-[13.5px] font-bold ${
              view === 'team'
                ? 'bg-[var(--bg-surface)] text-[var(--ink-primary)] shadow-xs'
                : 'text-[var(--ink-secondary)]'
            }`}
          >
            全队共同花销
          </button>
        </div>
        {onRefresh && (
          <button
            type="button"
            onClick={onRefresh}
            aria-label="刷新分析数据"
            className="pressable inline-flex h-10 w-10 shrink-0 items-center justify-center rounded-[12px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--ink-secondary)] shadow-2xs"
          >
            <RefreshCw className={`h-4 w-4 ${refreshing ? 'animate-spin' : ''}`} />
          </button>
        )}
      </div>

      {/* Main Summary & Category Donut */}
      <div className="rounded-[var(--radius-card)] bg-[var(--bg-surface)] p-4 shadow-[var(--shadow-card)]">
        <div className="mb-4 flex items-start justify-between gap-2">
          <div>
            <div className="text-[12px] font-medium text-[var(--ink-muted)]">
              {view === 'personal'
                ? `${targetMember.name}实际应摊与自付消费`
                : includePersonalInTeam
                  ? `全队 ${room.members.length} 人总花销`
                  : `全队 ${room.members.length} 人共同消费总额`}
            </div>
            <div
              data-testid="analytics-total"
              className="tnum mt-1 text-[30px] font-extrabold leading-tight tracking-tight text-[var(--ink-primary)]"
            >
              {formatMinorAmount(data.totalMinor, room.baseCurrency)}
            </div>
          </div>

          {view === 'personal' ? (
            <select
              aria-label="切换查看成员"
              value={effectiveMemberId}
              onChange={(e) => setSelectedMemberId(e.target.value)}
              className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-inset)] px-2.5 py-1.5 text-[12.5px] font-bold text-[var(--accent)]"
            >
              {room.members.map((m) => (
                <option key={m.id} value={m.id}>
                  {m.id === actorMember.id ? `${m.name}（我）` : m.name}
                </option>
              ))}
            </select>
          ) : (
            <label className="inline-flex cursor-pointer items-center gap-1.5 rounded-lg bg-[var(--bg-inset)] px-2.5 py-1.5 text-[12px] font-semibold text-[var(--ink-secondary)]">
              <input
                type="checkbox"
                checked={includePersonalInTeam}
                onChange={(e) => setIncludePersonalInTeam(e.target.checked)}
                className="h-3.5 w-3.5"
              />
              含个人独享消费
            </label>
          )}
        </div>

        {data.totalMinor === 0 ? (
          <div className="py-8 text-center text-[13.5px] text-[var(--ink-muted)]">
            当前视角暂无消费记录，记一笔后这里实时出图
          </div>
        ) : (
          <div className="flex items-center gap-4">
            <div className="h-[132px] w-[132px] shrink-0 flex items-center justify-center">
              <PieChart width={132} height={132}>
                <Pie
                  data={pieData}
                  dataKey="value"
                  nameKey="name"
                  cx={66}
                  cy={66}
                  innerRadius={38}
                  outerRadius={58}
                  paddingAngle={2}
                  stroke="none"
                  isAnimationActive={false}
                >
                  {pieData.map((entry) => (
                    <Cell key={entry.name} fill={entry.color} />
                  ))}
                </Pie>
                <Tooltip
                  formatter={(val) => `${Number(val).toFixed(baseDecimals)} ${room.baseCurrency}`}
                />
              </PieChart>
            </div>

            <div className="min-w-0 flex-1 space-y-2.5">
              {data.byCategory.map((item) => (
                <div key={item.category} className="flex items-center justify-between text-[13px]">
                  <span className="flex items-center gap-2 font-semibold text-[var(--ink-primary)]">
                    <i
                      className="h-1.5 w-1.5 rounded-full"
                      style={{ background: CATEGORY_COLOR_VAR[item.category] }}
                    />
                    {item.category}
                  </span>
                  <span className="tnum font-bold text-[var(--ink-secondary)]">
                    {formatMinorAmount(item.amountMinor, room.baseCurrency)}{' '}
                    <span className="text-[11.5px] font-medium text-[var(--ink-muted)]">
                      {item.percent}%
                    </span>
                  </span>
                </div>
              ))}
            </div>
          </div>
        )}
      </div>

      {/* Daily Trend Bar Chart */}
      <div className="rounded-[var(--radius-card)] bg-[var(--bg-surface)] p-4 shadow-[var(--shadow-card)]">
        <div className="mb-3 text-[13px] font-bold text-[var(--ink-secondary)]">
          按日消费趋势（{room.baseCurrency}）
        </div>
        {barData.length === 0 ? (
          <div className="py-6 text-center text-[13px] text-[var(--ink-muted)]">暂无按日数据</div>
        ) : (
          <div className="h-[148px] w-full">
            <ResponsiveContainer width="100%" height="100%">
              <BarChart data={barData} margin={{ top: 8, right: 6, left: 6, bottom: 0 }}>
                <XAxis
                  dataKey="date"
                  axisLine={false}
                  tickLine={false}
                  tick={{ fontSize: 11.5, fill: '#667085', fontWeight: 600 }}
                />
                <Tooltip
                  cursor={{ fill: 'rgba(15, 45, 82, 0.06)' }}
                  formatter={(val) => [
                    `${Number(val).toFixed(baseDecimals)} ${room.baseCurrency}`,
                    '当日花销',
                  ]}
                />
                <Bar
                  dataKey="amount"
                  fill="#0F2D52"
                  radius={[7, 7, 3, 3]}
                  maxBarSize={32}
                  isAnimationActive={false}
                />
              </BarChart>
            </ResponsiveContainer>
          </div>
        )}
      </div>
    </div>
  );
}
