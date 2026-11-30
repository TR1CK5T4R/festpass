import type { AuditActor } from '@festpass/db/audit';
import type { Request } from 'express';

/** The signed-in user and this request's ID, for audit records and queued jobs. After requireAuth. */
export const actorOf = (req: Request): AuditActor & { userId: string; requestId: string } => ({
  userId: req.user!.id,
  requestId: String(req.id),
});
