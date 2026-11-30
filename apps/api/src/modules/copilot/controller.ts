import type { CopilotMessageInput } from '@festpass/shared';
import type { RequestHandler } from 'express';
import { actorOf } from '../../lib/actor.js';
import type { LlmClient } from './llm.js';
import * as copilot from './service.js';

export const list: RequestHandler = async (req, res) => {
  res.json({
    conversations: await copilot.listConversations(req.membership!.orgId, req.user!.id),
  });
};

export const get: RequestHandler = async (req, res) => {
  res.json({
    conversation: await copilot.getConversation(
      req.membership!.orgId,
      req.user!.id,
      String(req.params.conversationId),
    ),
  });
};

export const ask =
  (llm: LlmClient | null): RequestHandler =>
  async (req, res) => {
    res.json({
      conversation: await copilot.ask(
        llm,
        req.membership!.orgId,
        req.user!.id,
        req.body as CopilotMessageInput,
      ),
    });
  };

export const sendDraft: RequestHandler = async (req, res) => {
  res.json({
    conversation: await copilot.sendDraft(
      req.membership!.orgId,
      actorOf(req),
      req.membership!.role,
      String(req.params.draftId),
      req.body as { conversationId: string; subject: string; body: string },
    ),
  });
};
