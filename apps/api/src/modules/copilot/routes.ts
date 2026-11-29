import {
  copilotConversationParamsSchema,
  copilotMessageSchema,
  draftParamsSchema,
  orgParamsSchema,
  sendDraftSchema,
} from '@festpass/shared';
import { Router } from 'express';
import { byUser, rateLimit, type Limit } from '../../lib/rate-limit.js';
import { requireAuth } from '../../middleware/require-auth.js';
import { requireOrgPermission } from '../../middleware/require-org-permission.js';
import { validate } from '../../middleware/validate.js';
import * as controller from './controller.js';
import type { LlmClient } from './llm.js';

/**
 * Mounted at /api/v1/orgs/:orgId/copilot, for the roles that may read the club's analytics. The route
 * fixes the club; every tool then checks each eventId against it.
 */
export function copilotRoutes(limit: Limit, llm: LlmClient | null): Router {
  const router = Router({ mergeParams: true });
  router.use(
    requireAuth,
    validate({ params: orgParamsSchema }),
    requireOrgPermission('analytics:read'),
  );
  router.get('/conversations', controller.list);
  router.get(
    '/conversations/:conversationId',
    validate({ params: copilotConversationParamsSchema }),
    controller.get,
  );
  // Every question can cost several model calls, so it is limited per user, after auth.
  router.post(
    '/messages',
    rateLimit({ name: 'copilot', keyFn: byUser, ...limit }),
    validate({ body: copilotMessageSchema }),
    controller.ask(llm),
  );
  router.post(
    '/drafts/:draftId/send',
    validate({ params: draftParamsSchema, body: sendDraftSchema }),
    controller.sendDraft,
  );
  return router;
}
