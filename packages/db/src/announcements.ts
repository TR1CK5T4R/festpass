import type { AnnouncementAudience } from '@festpass/shared';
import { prisma } from './index.js';

/**
 * Who an announcement goes to: the buyer of each ticketed order of the event, once per order. "Checked
 * in" means at least one of the order's tickets got through the gate. Used to count recipients for a
 * draft and, by the worker, to send it.
 */
export async function findAnnouncementRecipients(eventId: string, audience: AnnouncementAudience) {
  const rows = await prisma.$queryRaw<
    { orderId: string; name: string; email: string; checkedIn: boolean }[]
  >`
    SELECT o.id AS "orderId", u.name, u.email,
           bool_or(t.checked_in_at IS NOT NULL) AS "checkedIn"
    FROM orders o
    JOIN users u ON u.id = o.user_id
    JOIN tickets t ON t.order_id = o.id
    WHERE o.event_id = ${eventId}::uuid AND o.status = 'TICKETED'
    GROUP BY o.id, u.name, u.email
    ORDER BY o.id`;
  return rows
    .filter((r) =>
      audience === 'checked_in' ? r.checkedIn : audience === 'not_checked_in' ? !r.checkedIn : true,
    )
    .map((r) => ({ orderId: r.orderId, user: { name: r.name, email: r.email } }));
}
