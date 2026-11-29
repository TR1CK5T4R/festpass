import { randomUUID } from 'node:crypto';
import { prisma } from '@festpass/db';
import { truncateAll } from '@festpass/db/testing';
import { pino } from 'pino';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { EmailMessage, EmailProvider } from '../src/email/provider.js';
import { processJob, sendAnnouncement, type WorkerDeps } from '../src/processors.js';

const log = pino({ level: 'silent' });

beforeEach(() => truncateAll(prisma));
afterAll(() => prisma.$disconnect());

function fakeEmail(failFor?: string) {
  const sent: EmailMessage[] = [];
  const email: EmailProvider = {
    send: vi.fn(async (m: EmailMessage) => {
      if (m.to.email === failFor) throw new Error('provider down');
      sent.push(m);
    }),
  };
  const deps: WorkerDeps = { log, email };
  return { sent, deps };
}

/** Three ticketed orders (one checked in), plus an expired order that must never be emailed. */
async function eventWithBuyers() {
  const org = await prisma.organization.create({
    data: { name: 'Club', slug: `club-${randomUUID()}` },
  });
  const event = await prisma.event.create({
    data: {
      orgId: org.id,
      title: 'TechFest 2026',
      slug: `techfest-${randomUUID()}`,
      description: '',
      venue: 'Hall',
      startsAt: new Date('2026-12-12T04:30:00Z'),
      endsAt: new Date('2026-12-12T12:30:00Z'),
      saleStartsAt: new Date('2026-11-01T00:00:00Z'),
      saleEndsAt: new Date('2026-12-11T00:00:00Z'),
      status: 'PUBLISHED',
      tiers: { create: { name: 'Regular', pricePaise: 100, capacity: 10 } },
    },
    include: { tiers: true },
  });
  const tierId = event.tiers[0]!.id;
  const buyers = [];
  for (const [i, status, checkedIn] of [
    [0, 'TICKETED', true],
    [1, 'TICKETED', false],
    [2, 'TICKETED', false],
    [3, 'EXPIRED', false],
  ] as const) {
    const user = await prisma.user.create({
      data: { email: `buyer${i}-${randomUUID()}@test.dev`, name: `Buyer ${i}`, passwordHash: 'x' },
    });
    const order = await prisma.order.create({
      data: { userId: user.id, eventId: event.id, status, amountPaise: 100, expiresAt: new Date() },
    });
    if (status === 'TICKETED') {
      await prisma.ticket.create({
        data: {
          orderId: order.id,
          eventId: event.id,
          tierId,
          ownerUserId: user.id,
          seq: 1,
          code: `T-${randomUUID().slice(0, 8)}`,
          checkedInAt: checkedIn ? new Date() : null,
        },
      });
    }
    buyers.push(user);
  }
  return { eventId: event.id, buyers };
}

const job = (eventId: string, audience: 'ticket_holders' | 'checked_in' | 'not_checked_in') => ({
  eventId,
  draftId: randomUUID(),
  audience,
  subject: 'Gate times',
  body: 'Gates open at 9:30.',
});

describe('send-announcement', () => {
  it('emails the buyer of each ticketed order once, with the text the organizer approved', async () => {
    const { eventId, buyers } = await eventWithBuyers();
    const { sent, deps } = fakeEmail();

    expect(await sendAnnouncement(job(eventId, 'ticket_holders'), deps)).toEqual({ sent: 3 });

    expect(sent.map((m) => m.to.email).sort()).toEqual(
      buyers
        .slice(0, 3)
        .map((b) => b.email)
        .sort(),
    );
    expect(sent[0]).toMatchObject({
      template: 'announcement',
      data: { eventTitle: 'TechFest 2026', subject: 'Gate times', body: 'Gates open at 9:30.' },
    });
  });

  it('picks the audience: checked in, or not checked in', async () => {
    const { eventId, buyers } = await eventWithBuyers();
    const inside = fakeEmail();
    const outside = fakeEmail();

    await sendAnnouncement(job(eventId, 'checked_in'), inside.deps);
    await sendAnnouncement(job(eventId, 'not_checked_in'), outside.deps);

    expect(inside.sent.map((m) => m.to.email)).toEqual([buyers[0]!.email]);
    expect(outside.sent).toHaveLength(2);
  });

  it('is idempotent per draft: a retry or a second run sends nothing twice', async () => {
    const { eventId } = await eventWithBuyers();
    const announcement = job(eventId, 'ticket_holders');
    const { sent, deps } = fakeEmail();

    await sendAnnouncement(announcement, deps);
    await Promise.all([sendAnnouncement(announcement, deps), sendAnnouncement(announcement, deps)]);

    expect(sent).toHaveLength(3);
  });

  it('a failed send throws for a retry, which finishes only the ones that were missed', async () => {
    const { eventId, buyers } = await eventWithBuyers();
    const announcement = job(eventId, 'ticket_holders');
    const flaky = fakeEmail(buyers[1]!.email);

    await expect(sendAnnouncement(announcement, flaky.deps)).rejects.toThrow('provider down');
    const retry = fakeEmail();
    await sendAnnouncement(announcement, retry.deps);

    const everyone = [...flaky.sent, ...retry.sent].map((m) => m.to.email).sort();
    expect(everyone).toEqual(
      buyers
        .slice(0, 3)
        .map((b) => b.email)
        .sort(),
    );
  });

  it('is routed by job name', async () => {
    const { eventId } = await eventWithBuyers();
    const { deps } = fakeEmail();
    const result = await processJob(
      {
        id: '1',
        name: 'send-announcement',
        data: job(eventId, 'ticket_holders'),
        attemptsMade: 0,
      } as never,
      deps,
    );
    expect(result).toEqual({ sent: 3 });
  });
});
