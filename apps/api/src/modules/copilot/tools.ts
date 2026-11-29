import { randomUUID } from 'node:crypto';
import type Anthropic from '@anthropic-ai/sdk';
import { findAnnouncementRecipients } from '@festpass/db/announcements';
import { sponsorAnalytics } from '@festpass/mongo';
import {
  copilotToolSchemas,
  formatPaise,
  type CopilotDraft,
  type CopilotToolCall,
  type CopilotToolName,
} from '@festpass/shared';
import { z } from 'zod';
import { AppError } from '../../lib/errors.js';
import { logger } from '../../lib/logger.js';
import * as analytics from '../analytics/service.js';
import { eventBelongsToOrg } from '../analytics/repository.js';
import * as events from '../events/service.js';
import * as sponsors from '../sponsors/service.js';

// The copilot's only way to touch data: a fixed set of typed tools that call the same services the
// dashboard uses. The model never writes a query. Every call is validated with Zod and checked against
// the caller's club on the server, here, before anything runs; the prompt is not a security boundary.

export interface ToolContext {
  /** The club the conversation belongs to; the route already checked the caller may read its analytics. */
  orgId: string;
  userId: string;
  /** Drafts created during this question; the service saves them with the conversation. */
  drafts: CopilotDraft[];
}

type Input<N extends CopilotToolName> = z.infer<(typeof copilotToolSchemas)[N]>;

/** Text that attendees typed (their college, their branch) is cut short before the model reads it. */
const attendeeText = (value: string | number | null) =>
  typeof value === 'string' ? value.slice(0, 40) : value;

const runners: { [N in CopilotToolName]: (ctx: ToolContext, input: Input<N>) => Promise<unknown> } =
  {
    async listMyEvents(ctx) {
      const page = await events.listOrgEvents(ctx.orgId, undefined, 50);
      return {
        events: page.items.map((e) => ({
          id: e.id,
          title: e.title,
          startsAt: e.startsAt,
          status: e.status,
          sold: e.soldCount,
          capacity: e.capacity,
        })),
      };
    },

    async getSalesSummary(ctx, { eventId, groupBy }) {
      const sales = await analytics.sales(ctx.orgId, eventId);
      const totals = {
        ticketsSold: sales.totals.tickets,
        revenue: formatPaise(sales.totals.revenuePaise),
        revenuePaise: sales.totals.revenuePaise,
      };
      if (groupBy === 'tier') {
        return {
          groupBy,
          totals,
          tiers: sales.tiers.map((t) => ({
            name: t.name,
            capacity: t.capacity,
            paid: t.paid,
            heldUnpaid: t.held,
            revenue: formatPaise(t.revenuePaise),
            revenuePaise: t.revenuePaise,
          })),
        };
      }
      return {
        groupBy,
        totals,
        days: sales.days.slice(-60).map((d) => ({
          day: d.day,
          tickets: d.tickets,
          revenue: formatPaise(d.revenuePaise),
          revenuePaise: d.revenuePaise,
        })),
      };
    },

    async getCheckinTimeline(ctx, { eventId, bucketMinutes }) {
      const c = await analytics.checkins(ctx.orgId, eventId, bucketMinutes);
      return {
        bucketMinutes,
        entered: c.totals.entered,
        peak: c.peak,
        results: c.results,
        timeline: c.timeline.slice(-96),
      };
    },

    async getSponsorFootfall(ctx, { eventId, sponsorId }) {
      const [event, list] = await Promise.all([
        events.getEvent(ctx.orgId, eventId),
        sponsors.listSponsors(ctx.orgId, eventId),
      ]);
      const chosen = sponsorId ? list.filter((s) => s.id === sponsorId) : list;
      if (sponsorId && chosen.length === 0)
        throw new AppError(404, 'NOT_FOUND', 'No such sponsor at this event');
      const stats = await Promise.all(
        chosen.map((s) =>
          sponsorAnalytics({
            id: s.id,
            name: s.name,
            tier: s.tier,
            booths: s.booths,
            event: {
              id: event.id,
              title: event.title,
              startsAt: new Date(event.startsAt),
              status: event.status,
            },
          }),
        ),
      );
      // Counts only, like the sponsor's own dashboard: no visitor or sponsor-user details.
      return {
        sponsors: stats.map((a) => ({
          id: a.sponsor.id,
          name: a.sponsor.name,
          tier: a.sponsor.tier,
          ...a.totals,
          booths: a.booths.map((b) => ({
            name: b.name,
            visits: b.visits,
            uniqueVisitors: b.uniqueVisitors,
          })),
        })),
      };
    },

    async getAttendeeBreakdown(ctx, { eventId, by }) {
      const c = await analytics.checkins(ctx.orgId, eventId, 15);
      return {
        by,
        entered: c.totals.entered,
        groups: c.breakdown[by].map((g) => ({ value: attendeeText(g.value), count: g.count })),
      };
    },

    /**
     * Only ever a draft, kept with the conversation. Sending is a separate request the organizer makes
     * by clicking Send (POST /orgs/:orgId/copilot/drafts/:draftId/send); this tool queues nothing.
     */
    async draftAnnouncement(ctx, { eventId, audience, intent }) {
      const [event, recipients] = await Promise.all([
        events.getEvent(ctx.orgId, eventId),
        findAnnouncementRecipients(eventId, audience),
      ]);
      const draft: CopilotDraft = {
        id: randomUUID(),
        eventId,
        eventTitle: event.title,
        audience,
        subject: `${event.title}: an update from the organizers`.slice(0, 150),
        body: intent,
        recipientCount: recipients.length,
        status: 'draft',
        sentAt: null,
      };
      ctx.drafts.push(draft);
      return {
        draftId: draft.id,
        status: 'draft',
        audience,
        recipientCount: draft.recipientCount,
        subject: draft.subject,
        body: draft.body,
        note: 'Not sent. The organizer reviews this draft and decides whether to click Send.',
      };
    },
  };

/** The tool list in the shape the Messages API takes, generated from the same Zod schemas. */
export const toolDefinitions: Anthropic.Tool[] = Object.entries(copilotToolSchemas).map(
  ([name, schema]) => {
    const { description, ...json } = z.toJSONSchema(schema) as Record<string, unknown> & {
      description?: string;
    };
    delete json.$schema;
    // Zod's UUID pattern is long and Zod checks it anyway; "format: uuid" tells the model enough.
    for (const prop of Object.values(
      (json.properties ?? {}) as Record<string, Record<string, unknown>>,
    )) {
      delete prop.pattern;
    }
    return {
      name,
      description: description ?? name,
      input_schema: json as Anthropic.Tool.InputSchema,
    };
  },
);

const isToolName = (name: string): name is CopilotToolName => name in runners;

/**
 * Runs one tool call from the model. Never throws: every failure becomes an error result the model
 * can read and explain, and the chat can show.
 */
export async function executeTool(
  ctx: ToolContext,
  name: string,
  rawInput: unknown,
): Promise<CopilotToolCall> {
  const call = { tool: name, input: rawInput };
  if (!isToolName(name)) return { ...call, ok: false, error: `There is no tool called ${name}` };

  const parsed = copilotToolSchemas[name].safeParse(rawInput ?? {});
  if (!parsed.success) {
    return { ...call, ok: false, error: `Invalid arguments: ${z.prettifyError(parsed.error)}` };
  }
  // The authorization check, on the server, for every tool that names an event. Another club's event
  // and an event that doesn't exist get the same answer, so IDs can't be probed through the model.
  const input = parsed.data as Record<string, unknown>;
  if (typeof input.eventId === 'string' && !(await eventBelongsToOrg(ctx.orgId, input.eventId))) {
    return {
      ...call,
      ok: false,
      error: "No event with that ID in your club. You can only ask about your own club's events.",
    };
  }

  try {
    const run = runners[name] as (ctx: ToolContext, input: unknown) => Promise<unknown>;
    return { ...call, input: parsed.data, ok: true, data: await run(ctx, parsed.data) };
  } catch (err) {
    if (err instanceof AppError) return { ...call, ok: false, error: err.message };
    logger.error({ err: (err as Error).message, tool: name }, 'copilot tool failed');
    return { ...call, ok: false, error: 'That tool failed; try again in a moment' };
  }
}
