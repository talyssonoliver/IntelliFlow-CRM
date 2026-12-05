'use client';

/**
 * NPS Trend Chart Component - IFC-068
 *
 * Line chart showing NPS/CSAT/CES trends over time using Recharts.
 */

import {
  ResponsiveContainer,
  LineChart,
  Line,
  XAxis,
  YAxis,
  CartesianGrid,
  Tooltip,
  Legend,
} from 'recharts';
import { isEmptySeries } from '@/lib/charts/empty-series';
import { EmptyState } from '@intelliflow/ui';
import type { NpsTrendChartProps } from '@/lib/feedback-survey/types';

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/**
 * The API sends each bucket as Postgres date_trunc text ("2026-09-01 00:00:00"). Shown as
 * "Sep 2026" for months and "1 Sep" for days and weeks; anything else is left as it came.
 */
export function formatPeriodLabel(period: string, granularity: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(period);
  if (!m) return period;
  const month = MONTHS[Number(m[2]) - 1];
  if (!month) return period;
  return granularity === 'month' ? `${month} ${m[1]}` : `${Number(m[3])} ${month}`;
}

export default function NpsTrendChart({ trends, granularity }: Readonly<NpsTrendChartProps>) {
  if (isEmptySeries(trends, ['nps', 'csat', 'ces'], { zeroIsData: true })) {
    return <EmptyState entity="insights" phase="passive" className="py-4" />;
  }

  const data = trends.map((t) => ({
    period: formatPeriodLabel(t.period, granularity),
    NPS: t.nps,
    CSAT: t.csat,
    CES: t.ces,
    Responses: t.responseCount,
  }));

  return (
    <div className="rounded-lg border bg-card p-6">
      <h3 className="mb-4 text-sm font-medium text-muted-foreground">
        Score Trends ({granularity})
      </h3>
      <ResponsiveContainer width="100%" height={300}>
        <LineChart data={data}>
          <CartesianGrid strokeDasharray="3 3" />
          <XAxis dataKey="period" fontSize={12} />
          {/* NPS runs -100..100 and CSAT is a 0..100 percentage, the same numbers as the cards. */}
          <YAxis fontSize={12} domain={[-100, 100]} ticks={[-100, -50, 0, 50, 100]} />
          <Tooltip />
          <Legend />
          <Line type="monotone" dataKey="NPS" stroke="#2563eb" strokeWidth={2} dot={{ r: 3 }} />
          <Line type="monotone" dataKey="CSAT" stroke="#16a34a" strokeWidth={2} dot={{ r: 3 }} />
          <Line type="monotone" dataKey="CES" stroke="#9333ea" strokeWidth={2} dot={{ r: 3 }} />
        </LineChart>
      </ResponsiveContainer>
    </div>
  );
}
