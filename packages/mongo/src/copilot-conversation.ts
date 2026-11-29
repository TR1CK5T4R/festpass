import type { CopilotDraft } from '@festpass/shared';
import mongoose, { Schema } from 'mongoose';

/**
 * One copilot conversation of one organizer in one club. `messages` is what the chat shows. `history`
 * is the exact message list sent to the model, kept append-only: the model's thinking blocks are
 * only valid if earlier turns are passed back unchanged.
 */
export interface CopilotConversationData {
  orgId: string;
  userId: string;
  title: string;
  /** CopilotMessage[] (from @festpass/shared); stored as plain objects. */
  messages: unknown[];
  history: unknown[];
  drafts: CopilotDraft[];
  usage: { inputTokens: number; outputTokens: number };
  createdAt: Date;
  updatedAt: Date;
}

const draftSchema = new Schema<CopilotDraft>(
  {
    id: { type: String, required: true },
    eventId: { type: String, required: true },
    eventTitle: { type: String, required: true },
    audience: { type: String, required: true },
    subject: { type: String, required: true },
    body: { type: String, required: true },
    recipientCount: { type: Number, required: true },
    status: { type: String, enum: ['draft', 'sent'], required: true },
    sentAt: { type: String, default: null },
  },
  { _id: false },
);

const conversationSchema = new Schema<CopilotConversationData>(
  {
    orgId: { type: String, required: true },
    userId: { type: String, required: true },
    title: { type: String, required: true },
    // Free-form arrays: the chat's own message shape, and the model's raw content blocks.
    messages: { type: Array, default: [] },
    history: { type: Array, default: [] },
    drafts: { type: [draftSchema], default: [] },
    usage: {
      inputTokens: { type: Number, default: 0 },
      outputTokens: { type: Number, default: 0 },
    },
  },
  { collection: 'copilot_conversations', versionKey: false, timestamps: true },
);

// "My conversations in this club, latest first", and every lookup is scoped by both.
conversationSchema.index({ orgId: 1, userId: 1, updatedAt: -1 });

export const CopilotConversation = mongoose.model<CopilotConversationData>(
  'CopilotConversation',
  conversationSchema,
);
