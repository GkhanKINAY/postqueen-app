import 'reflect-metadata';
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { NotificationsRepository } from './notifications.repository.ts';

const before = new Date('2026-12-01T00:00:00Z');

const repository = (writes: any[]) =>
  new NotificationsRepository(
    {
      model: {
        notifications: {
          findMany: async () => [
            { id: 'n1', createdAt: new Date(), content: 'New', link: null },
          ],
          create: async (args: any) => {
            writes.push(args);
            return { id: 'n2', createdAt: new Date(), ...args.data, link: args.data.link ?? null };
          },
        },
      },
    } as any,
    {
      model: {
        user: {
          findFirst: async () => ({ lastReadNotifications: before }),
          update: async (args: any) => {
            writes.push(args);
          },
        },
      },
    } as any
  );

describe('NotificationsRepository', () => {
  // As in Postiz: the bell asks for the list only when it opens, and the
  // cutoff from before still comes back to paint the unread rows.
  it('marks the notifications read when the list is read, and returns the cutoff from before', async () => {
    const writes: any[] = [];
    const result = await repository(writes).getNotifications('org', 'user');

    assert.equal(result.lastReadNotifications, before);
    assert.equal(result.notifications.length, 1);
    assert.equal(writes.length, 1);
    assert.deepEqual(writes[0].where, { id: 'user' });
    assert.ok(writes[0].data.lastReadNotifications > before);
  });

  it('lists them without moving the read time when told not to mark them', async () => {
    const writes: any[] = [];
    const result = await repository(writes).getNotifications('org', 'user', false);
    assert.equal(result.lastReadNotifications, before);
    assert.equal(result.notifications.length, 1);
    assert.deepEqual(writes, []);
  });

  it('returns the row it creates, which is what the open tabs are sent', async () => {
    const writes: any[] = [];
    const row = await repository(writes).createNotification('org', 'Hello', '/launches');

    assert.equal(row.id, 'n2');
    assert.deepEqual(writes[0].select, {
      id: true,
      createdAt: true,
      content: true,
      link: true,
    });
    assert.deepEqual(writes[0].data, {
      organizationId: 'org',
      content: 'Hello',
      link: '/launches',
    });
  });
});
