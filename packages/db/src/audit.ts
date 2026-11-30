import type { Prisma } from './index.js';

/** The sensitive actions FestPass records. A fixed list, so a typo can't start a new kind of record. */
export type AuditAction =
  | 'member.added'
  | 'member.role_changed'
  | 'member.removed'
  | 'event.published'
  | 'event.closed'
  | 'payment.refunded'
  | 'announcement.sent';

/** Who asked for it: a signed-in user, or null for the system (a worker job). */
export interface AuditActor {
  userId: string | null;
  requestId?: string;
}

export interface AuditEntry {
  orgId: string | null;
  action: AuditAction;
  target: { type: 'user' | 'event' | 'payment' | 'announcement'; id: string };
  details?: Prisma.InputJsonObject;
}

/**
 * Adds one audit record. Pass the transaction that makes the change, so the change and its record
 * commit (or roll back) together: there is never a change without a record, or a record of a change
 * that didn't happen.
 */
export async function recordAudit(
  db: Prisma.TransactionClient,
  actor: AuditActor,
  entry: AuditEntry,
): Promise<void> {
  await db.auditLog.create({
    data: {
      orgId: entry.orgId,
      actorUserId: actor.userId,
      action: entry.action,
      targetType: entry.target.type,
      targetId: entry.target.id,
      details: entry.details ?? {},
      requestId: actor.requestId ?? null,
    },
  });
}
