import { z } from 'zod';

// The organizer copilot's contract. Tool inputs are Zod schemas: the API turns them into JSON Schema for
// the model and validates every call with the same schema before running anything. Strict objects, so
// an argument the schema doesn't name (an orgId, say) is refused, not silently dropped.

const eventId = z.uuid().describe('An event ID from listMyEvents');

export const copilotToolSchemas = {
  listMyEvents: z.strictObject({}).describe("The events of the organizer's own club, newest first"),
  getSalesSummary: z
    .strictObject({
      eventId,
      groupBy: z.enum(['tier', 'day']).describe('Per ticket tier, or per day in India time'),
    })
    .describe('Paid tickets, unpaid holds and revenue for one event'),
  getCheckinTimeline: z
    .strictObject({
      eventId,
      bucketMinutes: z.union([z.literal(5), z.literal(15)]).describe('Bucket size in minutes'),
    })
    .describe('Gate entries over time, the busiest bucket and the total who came in'),
  getSponsorFootfall: z
    .strictObject({
      eventId,
      sponsorId: z.uuid().optional().describe('One sponsor; leave out for every sponsor'),
    })
    .describe("Visitors to each sponsor's booths: unique, repeat, visits and share of attendance"),
  getAttendeeBreakdown: z
    .strictObject({
      eventId,
      by: z.enum(['college', 'branch', 'graduationYear', 'tier']),
    })
    .describe('Who came in (accepted gate entries), counted by one attendee field'),
  draftAnnouncement: z
    .strictObject({
      eventId,
      audience: z
        .enum(['ticket_holders', 'checked_in', 'not_checked_in'])
        .describe('Everyone with a ticket, only people who came in, or only people who did not'),
      intent: z
        .string()
        .trim()
        .min(1)
        .max(2000)
        .describe('The message for attendees, written in full in plain text'),
    })
    .describe(
      'Creates a DRAFT email for the organizer to review. It sends nothing: only the organizer can send it, from the app.',
    ),
} as const;

export type CopilotToolName = keyof typeof copilotToolSchemas;
export const COPILOT_TOOL_NAMES = Object.keys(copilotToolSchemas) as CopilotToolName[];

export const ANNOUNCEMENT_AUDIENCES = ['ticket_holders', 'checked_in', 'not_checked_in'] as const;
export type AnnouncementAudience = (typeof ANNOUNCEMENT_AUDIENCES)[number];

/** A MongoDB ObjectId, as conversation IDs are. */
const conversationId = z.string().regex(/^[0-9a-f]{24}$/, 'Not a conversation ID');

export const copilotMessageSchema = z.object({
  conversationId: conversationId.optional(),
  text: z.string().trim().min(1).max(2000),
});
export type CopilotMessageInput = z.infer<typeof copilotMessageSchema>;

export const copilotConversationParamsSchema = z.object({
  orgId: z.uuid(),
  conversationId,
});

/** The organizer may edit the draft before sending; what is sent is what this request carries. */
export const sendDraftSchema = z.object({
  conversationId,
  subject: z.string().trim().min(1).max(150),
  body: z.string().trim().min(1).max(5000),
});
export const draftParamsSchema = z.object({ orgId: z.uuid(), draftId: z.uuid() });

/** One tool call as the chat shows it: what was asked, and the structured result (or the error). */
export interface CopilotToolCall {
  tool: CopilotToolName | string;
  input: unknown;
  ok: boolean;
  data?: unknown;
  error?: string;
}

export interface CopilotDraft {
  id: string;
  eventId: string;
  eventTitle: string;
  audience: AnnouncementAudience;
  subject: string;
  body: string;
  recipientCount: number;
  status: 'draft' | 'sent';
  sentAt: string | null;
}

export interface CopilotMessage {
  role: 'user' | 'assistant';
  text: string;
  toolCalls: CopilotToolCall[];
  /** Why the assistant stopped, when it wasn't a normal answer. */
  stopped?: 'max_iterations' | 'token_budget' | 'timeout' | 'refusal';
  at: string;
}

export interface CopilotConversationView {
  id: string;
  title: string;
  messages: CopilotMessage[];
  drafts: CopilotDraft[];
  updatedAt: string;
}

export interface CopilotConversationSummary {
  id: string;
  title: string;
  updatedAt: string;
}
