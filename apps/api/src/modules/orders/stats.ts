import { Counter } from 'prom-client';
import { registry } from '../../lib/metrics.js';

/**
 * How bookings ended, on /metrics: proof that the gate does its job (in a flash sale most refusals
 * should come from Redis, not from a Postgres transaction).
 */
export const bookingOutcomes = new Counter({
  name: 'festpass_booking_outcomes_total',
  help: 'Booking attempts by outcome: booked, refused by the Redis gate, or refused by Postgres',
  labelNames: ['outcome'] as const,
  registers: [registry],
});

/** The gate's own events: skipped (Redis down or no stock key yet) and compensated (stock given back). */
export const bookingGate = new Counter({
  name: 'festpass_booking_gate_total',
  help: 'Redis gate events: skipped, or stock given back after Postgres refused',
  labelNames: ['event'] as const,
  registers: [registry],
});

// Start every series at 0, so a dashboard shows "0 refusals" instead of "no data".
for (const outcome of ['booked', 'rejected_gate', 'rejected_postgres'])
  bookingOutcomes.inc({ outcome }, 0);
for (const event of ['skipped', 'compensated']) bookingGate.inc({ event }, 0);

/** The counters as plain numbers, for tests that compare before and after. */
export async function bookingCounts() {
  const value = async (c: Counter<string>, label: string, key: string) =>
    (await c.get()).values.find((v) => v.labels[label] === key)?.value ?? 0;
  return {
    booked: await value(bookingOutcomes, 'outcome', 'booked'),
    rejectedAtGate: await value(bookingOutcomes, 'outcome', 'rejected_gate'),
    rejectedAtPostgres: await value(bookingOutcomes, 'outcome', 'rejected_postgres'),
    gateSkipped: await value(bookingGate, 'event', 'skipped'),
    compensated: await value(bookingGate, 'event', 'compensated'),
  };
}
