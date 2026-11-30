import { prisma } from '@festpass/db';
import { truncateAll } from '@festpass/db/testing';
import request from 'supertest';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { app, createSaleEvent, makeOrg, makeUser } from './helpers.js';

beforeEach(() => truncateAll(prisma));
afterAll(() => prisma.$disconnect());

const records = (orgId: string) =>
  prisma.auditLog.findMany({ where: { orgId }, orderBy: { createdAt: 'asc' } });

describe('audit log', () => {
  it('records who added a member, changed their role and removed them, with the request ID', async () => {
    const owner = await makeUser('Owner');
    const member = await makeUser('Member');
    const orgId = await makeOrg(owner);
    const members = `/api/v1/orgs/${orgId}/members`;

    await request(app)
      .post(members)
      .set(owner.auth)
      .set('X-Request-Id', 'add-1')
      .send({ email: member.email, role: 'SCANNER' })
      .expect(201);
    await request(app)
      .patch(`${members}/${member.id}`)
      .set(owner.auth)
      .set('X-Request-Id', 'promote-1')
      .send({ role: 'MANAGER' })
      .expect(200);
    await request(app).delete(`${members}/${member.id}`).set(owner.auth).expect(204);

    const log = await records(orgId);
    expect(log.map((r) => [r.action, r.targetId, r.actorUserId])).toEqual([
      ['member.added', member.id, owner.id],
      ['member.role_changed', member.id, owner.id],
      ['member.removed', member.id, owner.id],
    ]);
    expect(log.map((r) => r.details)).toEqual([
      { role: 'SCANNER' },
      { from: 'SCANNER', to: 'MANAGER' },
      { from: 'MANAGER', to: null },
    ]);
    expect(log[0]!.requestId).toBe('add-1');
    expect(log[1]!.requestId).toBe('promote-1');
  });

  it('writes nothing when the change is refused', async () => {
    const owner = await makeUser('Owner');
    const orgId = await makeOrg(owner);

    const res = await request(app)
      .patch(`/api/v1/orgs/${orgId}/members/${owner.id}`)
      .set(owner.auth)
      .send({ role: 'MANAGER' });

    expect(res.body.error.code).toBe('LAST_OWNER');
    expect(await records(orgId)).toEqual([]);
  });

  it('records publish and close once each, even when publish is pressed twice', async () => {
    const owner = await makeUser('Owner');
    const orgId = await makeOrg(owner);
    const { eventId } = await createSaleEvent(owner, orgId, [{ name: 'Regular', capacity: 10 }]);
    const event = `/api/v1/orgs/${orgId}/events/${eventId}`;

    expect((await request(app).post(`${event}/publish`).set(owner.auth)).status).toBe(409);
    await request(app).post(`${event}/close`).set(owner.auth).expect(200);

    const log = await records(orgId);
    expect(log.map((r) => [r.action, r.targetType, r.targetId])).toEqual([
      ['event.published', 'event', eventId],
      ['event.closed', 'event', eventId],
    ]);
  });

  it('is append-only: the database refuses to change or delete a record', async () => {
    const owner = await makeUser('Owner');
    const orgId = await makeOrg(owner);
    await createSaleEvent(owner, orgId, [{ name: 'Regular', capacity: 10 }]);
    const [record] = await records(orgId);

    await expect(
      prisma.auditLog.update({ where: { id: record!.id }, data: { action: 'nothing.happened' } }),
    ).rejects.toThrow(/append-only/);
    await expect(prisma.auditLog.delete({ where: { id: record!.id } })).rejects.toThrow(
      /append-only/,
    );
    expect(await records(orgId)).toHaveLength(1);
  });
});
