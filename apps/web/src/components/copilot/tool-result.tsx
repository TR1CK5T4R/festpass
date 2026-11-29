'use client';

import type { CopilotToolCall } from '@festpass/shared';
import type { ReactNode } from 'react';
import { Bar, BarChart, CartesianGrid, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts';
import { formatDateTime } from '@/lib/dates';

// Renders a tool's structured result next to the copilot's answer, so the numbers on screen come
// straight from the API, not from the model's retelling of them.

const SERIES = '#3a54d6';
const LINE = '#e2e8f0';
const tick = { fill: '#5b6577', fontSize: 11 };
const clock = (iso: string) =>
  new Date(iso).toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit', hour12: false });

function Table({ head, rows }: { head: string[]; rows: ReactNode[][] }) {
  return (
    <table className="w-full text-left text-sm">
      <thead>
        <tr className="border-b border-line text-muted">
          {head.map((h) => (
            <th key={h} className="py-1 pr-3 font-medium">
              {h}
            </th>
          ))}
        </tr>
      </thead>
      <tbody>
        {rows.map((row, i) => (
          <tr key={i} className="border-b border-line last:border-0">
            {row.map((cell, j) => (
              <td key={j} className="py-1 pr-3 tabular-nums">
                {cell}
              </td>
            ))}
          </tr>
        ))}
      </tbody>
    </table>
  );
}

function Columns({
  data,
  x,
  y,
  label,
}: {
  data: object[];
  x: string;
  y: string;
  label: (v: string) => string;
}) {
  return (
    <ResponsiveContainer width="100%" height={160}>
      <BarChart data={data} margin={{ top: 8, right: 8, left: -20, bottom: 0 }}>
        <CartesianGrid vertical={false} stroke={LINE} />
        <XAxis
          dataKey={x}
          tickFormatter={label}
          tick={tick}
          tickLine={false}
          axisLine={false}
          minTickGap={16}
        />
        <YAxis allowDecimals={false} tick={tick} tickLine={false} axisLine={false} />
        <Tooltip cursor={{ fill: LINE, opacity: 0.5 }} labelFormatter={(v) => label(String(v))} />
        <Bar
          isAnimationActive={false}
          dataKey={y}
          fill={SERIES}
          radius={[4, 4, 0, 0]}
          maxBarSize={24}
        />
      </BarChart>
    </ResponsiveContainer>
  );
}

const TOOL_LABEL: Record<string, string> = {
  listMyEvents: 'Your events',
  getSalesSummary: 'Sales',
  getCheckinTimeline: 'Entries at the gate',
  getSponsorFootfall: 'Sponsor footfall',
  getAttendeeBreakdown: 'Who came in',
  draftAnnouncement: 'Draft announcement',
};

type Row = Record<string, unknown>;
const n = (v: unknown) => (typeof v === 'number' ? v.toLocaleString('en-IN') : String(v ?? '–'));

function Body({ call }: { call: CopilotToolCall }) {
  const data = (call.data ?? {}) as Row;
  switch (call.tool) {
    case 'listMyEvents':
      return (
        <Table
          head={['Event', 'Starts', 'Status', 'Sold']}
          rows={(data.events as Row[]).map((e) => [
            String(e.title),
            formatDateTime(String(e.startsAt)),
            String(e.status),
            `${n(e.sold)} / ${n(e.capacity)}`,
          ])}
        />
      );
    case 'getSalesSummary':
      return data.groupBy === 'tier' ? (
        <Table
          head={['Tier', 'Paid', 'Held', 'Capacity', 'Revenue']}
          rows={(data.tiers as Row[]).map((t) => [
            String(t.name),
            n(t.paid),
            n(t.heldUnpaid),
            n(t.capacity),
            String(t.revenue),
          ])}
        />
      ) : (
        <Columns
          data={data.days as Row[]}
          x="day"
          y="tickets"
          label={(d) =>
            new Date(`${d}T12:00:00Z`).toLocaleDateString('en-IN', {
              day: 'numeric',
              month: 'short',
            })
          }
        />
      );
    case 'getCheckinTimeline':
      return <Columns data={data.timeline as Row[]} x="at" y="count" label={clock} />;
    case 'getAttendeeBreakdown':
      return (
        <Table
          head={[String(data.by), 'People']}
          rows={(data.groups as Row[]).map((g) => [
            g.value === null ? 'Not given' : String(g.value),
            n(g.count),
          ])}
        />
      );
    case 'getSponsorFootfall':
      return (
        <Table
          head={['Sponsor', 'Visitors', 'Came back', 'Visits', 'Share']}
          rows={(data.sponsors as Row[]).map((s) => [
            String(s.name),
            n(s.uniqueVisitors),
            n(s.repeatVisitors),
            n(s.visits),
            s.shareOfAttendance === null
              ? '–'
              : `${Math.round(Number(s.shareOfAttendance) * 100)}%`,
          ])}
        />
      );
    default:
      return null; // drafts are shown as their own card
  }
}

export function ToolResult({ call }: { call: CopilotToolCall }) {
  if (call.tool === 'draftAnnouncement' && call.ok) return null;
  return (
    <div className="rounded-control border border-line bg-surface p-3">
      <p className="mb-1 text-xs font-medium text-muted">
        {TOOL_LABEL[call.tool] ?? call.tool}
        {!call.ok && ' · not available'}
      </p>
      {call.ok ? <Body call={call} /> : <p className="text-sm text-danger">{call.error}</p>}
    </div>
  );
}
