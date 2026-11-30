import type Anthropic from '@anthropic-ai/sdk';
import { prisma } from '@festpass/db';
import { recordAudit, type AuditActor } from '@festpass/db/audit';
import { CopilotConversation } from '@festpass/mongo';
import {
  can,
  JOBS,
  type CopilotConversationSummary,
  type CopilotConversationView,
  type CopilotDraft,
  type CopilotMessage,
  type CopilotMessageInput,
  type OrgRole,
} from '@festpass/shared';
import { env } from '../../config/env.js';
import { AppError, ConflictError, ForbiddenError, NotFoundError } from '../../lib/errors.js';
import { emailsQueue } from '../../lib/queues.js';
import { withTimeout } from '../orders/gate.js';
import { runAgent } from './agent.js';
import type { LlmClient } from './llm.js';
import { executeTool, toolDefinitions } from './tools.js';

type Doc = NonNullable<Awaited<ReturnType<typeof CopilotConversation.findOne>>>;

const toView = (c: Doc): CopilotConversationView => ({
  id: String(c._id),
  title: c.title,
  messages: c.messages as CopilotMessage[],
  drafts: c.toObject().drafts,
  updatedAt: c.updatedAt.toISOString(),
});

/** Every lookup is by org and user too: a conversation ID from someone else is a 404. */
async function loadConversation(orgId: string, userId: string, conversationId: string) {
  const conversation = await CopilotConversation.findOne({ _id: conversationId, orgId, userId });
  if (!conversation) throw new NotFoundError('Conversation not found');
  return conversation;
}

export async function listConversations(
  orgId: string,
  userId: string,
): Promise<CopilotConversationSummary[]> {
  const rows = await CopilotConversation.find({ orgId, userId }, { title: 1, updatedAt: 1 })
    .sort({ updatedAt: -1 })
    .limit(50)
    .lean();
  return rows.map((r) => ({
    id: String(r._id),
    title: r.title,
    updatedAt: r.updatedAt.toISOString(),
  }));
}

export async function getConversation(orgId: string, userId: string, conversationId: string) {
  return toView(await loadConversation(orgId, userId, conversationId));
}

/** One question: run the agent with this conversation's history, then save both sides. */
export async function ask(
  llm: LlmClient | null,
  orgId: string,
  userId: string,
  { conversationId, text }: CopilotMessageInput,
): Promise<CopilotConversationView> {
  if (!llm) {
    throw new AppError(503, 'COPILOT_UNAVAILABLE', 'The copilot is not set up on this server');
  }
  const conversation = conversationId
    ? await loadConversation(orgId, userId, conversationId)
    : new CopilotConversation({
        orgId,
        userId,
        title: text.slice(0, 80),
        messages: [],
        history: [],
        drafts: [],
      });

  const drafts: CopilotDraft[] = [];
  const result = await runAgent({
    llm,
    history: conversation.history as Anthropic.MessageParam[],
    question: text,
    tools: toolDefinitions,
    execute: (name, input) => executeTool({ orgId, userId, drafts }, name, input),
    limits: {
      maxIterations: env.COPILOT_MAX_ITERATIONS,
      timeoutMs: env.COPILOT_TIMEOUT_MS,
      tokenBudget: env.COPILOT_TOKEN_BUDGET,
    },
  });

  const question: CopilotMessage = {
    role: 'user',
    text,
    toolCalls: [],
    at: new Date().toISOString(),
  };
  conversation.messages.push(question, result.reply);
  conversation.history = result.history;
  conversation.drafts.push(...drafts);
  conversation.usage.inputTokens += result.usage.inputTokens;
  conversation.usage.outputTokens += result.usage.outputTokens;
  conversation.markModified('messages');
  conversation.markModified('history');
  await conversation.save();
  return toView(conversation);
}

/**
 * The only way an announcement leaves FestPass: the organizer presses Send on a draft. The draft is
 * flipped to "sent" with a guarded update (one press wins, a second is a 409), then one job is queued
 * with the text the organizer approved; the job ID makes queuing twice harmless.
 */
export async function sendDraft(
  orgId: string,
  actor: AuditActor & { userId: string },
  role: OrgRole,
  draftId: string,
  input: { conversationId: string; subject: string; body: string },
) {
  if (!can(role, 'event:update')) throw new ForbiddenError();
  const { userId } = actor;
  const conversation = await loadConversation(orgId, userId, input.conversationId);
  const draft = conversation.drafts.find((d) => d.id === draftId);
  if (!draft) throw new NotFoundError('Draft not found');

  const sentAt = new Date().toISOString();
  const claimed = await CopilotConversation.updateOne(
    {
      _id: conversation._id,
      orgId,
      userId,
      drafts: { $elemMatch: { id: draftId, status: 'draft' } },
    },
    {
      $set: {
        'drafts.$.status': 'sent',
        'drafts.$.sentAt': sentAt,
        'drafts.$.subject': input.subject,
        'drafts.$.body': input.body,
      },
    },
  );
  if (claimed.modifiedCount !== 1)
    throw new ConflictError('ALREADY_SENT', 'This draft was already sent');

  try {
    await withTimeout(
      emailsQueue.add(
        JOBS.sendAnnouncement,
        {
          eventId: draft.eventId,
          draftId,
          audience: draft.audience,
          subject: input.subject,
          body: input.body,
          requestId: actor.requestId,
        },
        { jobId: `announcement-${draftId}` },
      ),
      2000,
    );
  } catch {
    // Not queued: put the draft back so the organizer can press Send again.
    await CopilotConversation.updateOne(
      { _id: conversation._id, 'drafts.id': draftId },
      { $set: { 'drafts.$.status': 'draft', 'drafts.$.sentAt': null } },
    );
    throw new AppError(503, 'SEND_UNAVAILABLE', 'Could not queue the email; try again in a moment');
  }
  // After queuing, not before: if queuing fails the draft goes back to unsent and there is nothing to
  // record. The draft lives in Mongo, so this can't share a transaction with the change itself.
  await recordAudit(prisma, actor, {
    orgId,
    action: 'announcement.sent',
    target: { type: 'announcement', id: draftId },
    details: {
      eventId: draft.eventId,
      audience: draft.audience,
      recipientCount: draft.recipientCount,
      subject: input.subject,
    },
  });
  return getConversation(orgId, userId, input.conversationId);
}
