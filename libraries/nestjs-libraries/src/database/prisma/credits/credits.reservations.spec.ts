import assert from 'node:assert/strict';
import { beforeEach, describe, it } from 'node:test';
import { HttpException } from '@nestjs/common';
import { CreditsRepository } from './credits.repository.ts';

// The ledger's own code over the few Prisma calls it makes, kept in memory:
// enough to run reservations end to end. The lock is Postgres's; here the
// transactions run one at a time instead, so work started together waits
// its turn as it does under the lock.
type Row = Record<string, any>;
let credits: Row[];
let grants: Row[];
let allocations: Row[];
let ids: number;

const id = () => `row-${++ids}`;
const live = (grant: Row) =>
  !grant.revokedAt &&
  grant.remaining > 0 &&
  (!grant.expiresAt || grant.expiresAt > new Date());
const keyOf = (where: Row) => where.organizationId_idempotencyKey;
const matches = (row: Row, where: Row) =>
  Object.entries(where).every(([field, rule]) => {
    if (field === 'NOT') {
      return !matches(row, rule);
    }
    if (rule && typeof rule === 'object') {
      return (
        (rule.startsWith === undefined ||
          String(row[field]).startsWith(rule.startsWith)) &&
        (rule.contains === undefined ||
          String(row[field]).includes(rule.contains))
      );
    }
    return row[field] === rule;
  });
const debt = (organizationId: string) =>
  allocations.filter(
    (a) =>
      a.grantId === null &&
      credits.find((c) => c.id === a.spendId)?.organizationId === organizationId
  );

const prisma: any = {
  $queryRaw: async () => [{ locked: 1 }],
  credits: {
    findUnique: async ({ where }: Row) => {
      const { organizationId, idempotencyKey } = keyOf(where);
      const row = credits.find(
        (c) =>
          c.organizationId === organizationId &&
          c.idempotencyKey === idempotencyKey
      );
      return row
        ? {
            ...row,
            allocations: allocations
              .filter((a) => a.spendId === row.id)
              .map((a) => ({
                amount: a.amount,
                grant: grants.find((g) => g.id === a.grantId) || null,
              })),
          }
        : null;
    },
    findMany: async ({ where }: Row) =>
      credits.filter((c) => matches(c, where)),
    findFirst: async ({ where }: Row) =>
      credits.find((c) => matches(c, where)) || null,
    create: async ({ data }: Row) => {
      const row = { id: id(), ...data };
      credits.push(row);
      return { id: row.id };
    },
    update: async ({ where, data }: Row) =>
      Object.assign(
        credits.find((c) => c.id === where.id)!,
        data
      ),
    updateMany: async ({ where, data }: Row) => {
      const rows = credits.filter((c) => matches(c, where));
      rows.forEach((row) => Object.assign(row, data));
      return { count: rows.length };
    },
  },
  creditGrant: {
    findMany: async () => grants.filter(live),
    findFirst: async () => null,
    aggregate: async ({ where }: Row) => ({
      _sum: {
        remaining: grants
          .filter((g) => g.organizationId === where.organizationId && live(g))
          .reduce((sum, g) => sum + g.remaining, 0),
      },
    }),
    create: async ({ data }: Row) => {
      const row = { id: id(), revokedAt: null, ...data };
      grants.push(row);
      return { id: row.id };
    },
    update: async ({ where, data }: Row) => {
      const grant = grants.find((g) => g.id === where.id)!;
      grant.remaining +=
        (data.remaining.increment || 0) - (data.remaining.decrement || 0);
      return grant;
    },
  },
  creditAllocation: {
    aggregate: async ({ where }: Row) => ({
      _sum: {
        amount: debt(where.spend.organizationId).reduce(
          (sum, a) => sum + a.amount,
          0
        ),
      },
    }),
    findMany: async ({ where }: Row) =>
      where.spendId
        ? allocations
            .filter((a) => a.spendId === where.spendId)
            .map((a) => ({
              ...a,
              grant: grants.find((g) => g.id === a.grantId) || null,
            }))
        : debt(where.spend.organizationId),
    create: async ({ data }: Row) => {
      allocations.push({ id: id(), ...data });
    },
    delete: async ({ where }: Row) => {
      allocations = allocations.filter((a) => a.id !== where.id);
    },
    update: async ({ where, data }: Row) =>
      Object.assign(
        allocations.find((a) => a.id === where.id)!,
        data
      ),
    deleteMany: async ({ where }: Row) => {
      allocations = allocations.filter((a) => a.spendId !== where.spendId);
    },
  },
};

// All or nothing, as in Postgres: a transaction that throws leaves the
// tables as they were.
let queue: Promise<unknown> = Promise.resolve();
const transaction = (work: (tx: any) => Promise<unknown>) => {
  const run = queue.then(async () => {
    const before = structuredClone({ credits, grants, allocations });
    try {
      return await work(prisma);
    } catch (err) {
      ({ credits, grants, allocations } = before);
      throw err;
    }
  });
  queue = run.catch(() => undefined);
  return run;
};

const repository = () =>
  new CreditsRepository(
    { model: prisma } as any,
    { model: prisma } as any,
    { model: { $transaction: transaction } } as any,
    { model: prisma } as any
  );

const org = 'org-1';
const balance = async () => (await repository().balance(org)).balance;
const reserve = (key: string, amount: number) =>
  repository().reserve(org, { key, amount, action: 'publish' });
// Which grant pays how much of what is set aside.
const held = () => allocations.map((a) => [a.grantId, a.amount]);
// A save that passed its check, reserved as syncPublishReservation reserves
// after a save: past zero, when another spend got in between.
const saved = (key: string, amount: number) =>
  repository().reserve(org, {
    key,
    amount,
    action: 'publish',
    allowOverdraft: true,
  });
// What an item comes to as it publishes: its reservation used, nothing
// reserved to use (it is charged instead), or the status it was refused with.
const publish = (key: string) =>
  repository()
    .honour(org, key)
    .then(
      (open) => (open ? 'published' : 'not reserved'),
      (err) => (err instanceof HttpException ? err.getStatus() : err)
    );

beforeEach(() => {
  credits = [];
  allocations = [];
  ids = 0;
  grants = [
    {
      id: 'grant-1',
      organizationId: org,
      remaining: 1000,
      revokedAt: null,
      expiresAt: null,
    },
  ];
});

describe('Reservations', () => {
  it('sets aside an amount once, however often it is asked for', async () => {
    await reserve('publish:p1:a', 40);
    await reserve('publish:p1:a', 40);
    assert.equal(await balance(), 960);
    assert.equal(credits.length, 1);
  });

  it('adjusts a reservation whose amount changed, so only the difference has to be free', async () => {
    grants[0].remaining = 500;
    await reserve('publish:p1:a', 40);
    // the text gained a link: 460 left, 500 needed, 40 of it already held
    await reserve('publish:p1:a', 500);
    assert.equal(await balance(), 0);
    const open = await repository().reservations(org, 'publish:p1:');
    assert.deepEqual(
      open.map((r) => [r.idempotencyKey, r.credits]),
      [['publish:p1:a', 500]]
    );
  });

  it('keeps the old reservation when the new amount cannot be paid', async () => {
    grants[0].remaining = 100;
    await reserve('publish:p1:a', 40);
    await assert.rejects(reserve('publish:p1:a', 500), (err) => {
      assert.ok(err instanceof HttpException);
      assert.equal(err.getStatus(), 402);
      return true;
    });
    assert.equal(await balance(), 60);
  });

  it('hands a reservation back at an amount of 0', async () => {
    await reserve('publish:p1:a', 40);
    await reserve('publish:p1:a', 0);
    assert.equal(await balance(), 1000);
    assert.deepEqual(await repository().reservations(org, 'publish:p1:'), []);
  });

  it('lists only what is still set aside for one post', async () => {
    await reserve('publish:p1:a', 40);
    await reserve('publish:p1:b', 500);
    await reserve('publish:p2:a', 40);
    await repository().settle(org, 'publish:p1:a', 'x-1');
    await repository().refund(org, 'publish:p1:b');
    await reserve('publish:p1:c', 40);
    const open = await repository().reservations(org, 'publish:p1:');
    assert.deepEqual(
      open.map((r) => r.idempotencyKey),
      ['publish:p1:c']
    );
  });

  it('settles a used reservation under the release, keeping the charge and freeing the key', async () => {
    await reserve('publish:p1:a', 40);
    assert.equal(await repository().settle(org, 'publish:p1:a', 'x-1'), true);
    assert.equal(await balance(), 960);
    // a repeating post reserves its next run under the same key
    await reserve('publish:p1:a', 40);
    assert.equal(await balance(), 920);
    // the same use settled again (a retried activity) finds it done
    assert.equal(await repository().settle(org, 'publish:p1:a', 'x-1'), false);
    assert.equal(await repository().settle(org, 'publish:p1:a', 'x-2'), true);
    assert.equal(await balance(), 920);
  });

  it('lets credits that expired while they were reserved stay expired', async () => {
    grants[0].expiresAt = new Date(Date.now() + 60_000);
    await reserve('publish:p1:a', 40);
    await reserve('publish:p1:b', 40);
    // the period ends while the posts wait
    grants[0].expiresAt = new Date(Date.now() - 1000);
    await repository().release(org, 'publish:p1:a');
    await reserve('publish:p1:b', 500).catch(() => undefined);
    assert.equal(grants.length, 1);
    assert.equal(await balance(), 0);
    // a failed generation, refunded at once, still gets its credits back
    grants[0].expiresAt = new Date(Date.now() + 60_000);
    await repository().spend(org, {
      key: 'image:1',
      amount: 30,
      action: 'image',
    });
    grants[0].expiresAt = new Date(Date.now() - 1000);
    await repository().refund(org, 'image:1');
    assert.deepEqual(
      grants.slice(1).map((g) => [g.source, g.remaining]),
      [['refund', 30]]
    );
  });

  it('keeps a reservation made before a new period where it is, and adjusts it by the difference', async () => {
    // an X post with a link, reserved at 10 on the last days of January
    grants[0].expiresAt = new Date(Date.now() + 60_000);
    await reserve('publish:p1:a', 1000);
    // February starts: January's credits end, February's come
    grants[0].expiresAt = new Date(Date.now() - 1000);
    grants.push({
      id: 'grant-2',
      organizationId: org,
      remaining: 2000,
      revokedAt: null,
      expiresAt: null,
    });
    // the link is taken out: 1 credit, still paid by January
    await reserve('publish:p1:a', 100);
    assert.equal(await balance(), 2000);
    assert.deepEqual(held(), [['grant-1', 100]]);
    // and put back: only the difference comes out of February
    await reserve('publish:p1:a', 1000);
    assert.equal(await balance(), 1100);
    assert.deepEqual(held(), [
      ['grant-1', 100],
      ['grant-2', 900],
    ]);
    const open = await repository().reservations(org, 'publish:p1:');
    assert.deepEqual(
      open.map((r) => [r.idempotencyKey, r.credits]),
      [['publish:p1:a', 1000]]
    );
  });

  it('hands back what runs out last first, and nothing that has expired', async () => {
    // the plan's credits are spent before a pack's
    grants[0].remaining = 600;
    grants[0].expiresAt = new Date(Date.now() + 60_000);
    grants.push({
      id: 'pack',
      organizationId: org,
      remaining: 1000,
      revokedAt: null,
      expiresAt: null,
    });
    await reserve('publish:p1:a', 1000);
    assert.equal(await balance(), 600);
    grants[0].expiresAt = new Date(Date.now() - 1000);
    await reserve('publish:p1:a', 500);
    // the pack's 400 come back; 100 of the plan's are let go, 500 stay held
    assert.equal(await balance(), 1000);
    assert.deepEqual(held(), [['grant-1', 500]]);
  });

  it('knows whether anything was ever reserved for an item', async () => {
    assert.equal(await repository().everReserved(org, 'publish:p1:a'), false);
    await reserve('publish:p1:a', 40);
    await repository().refund(org, 'publish:p1:a');
    assert.equal(await repository().everReserved(org, 'publish:p1:a'), true);
    assert.equal(await repository().everReserved(org, 'publish:p1:b'), false);
  });
});

describe('A reservation as its item publishes', () => {
  it('is used once when a double click reserved the last credits twice, and the other is handed back', async () => {
    // credits for one X post with a link
    grants[0].remaining = 1000;
    const keys = ['publish:p1:p1', 'publish:p2:p2'];
    // both checks read these 10 credits before either save reserves, so
    // both pass
    await Promise.all(keys.map((key) => saved(key, 1000)));
    assert.equal(await balance(), -1000);

    assert.equal(await publish('publish:p1:p1'), 'published');
    await assert.rejects(repository().honour(org, 'publish:p2:p2'), (err) => {
      assert.ok(err instanceof HttpException);
      assert.equal(err.getStatus(), 402);
      assert.match(
        (err.getResponse() as any).message,
        /costs 10 and the balance is 0\./
      );
      return true;
    });
    // the refused one holds nothing and owes nothing
    assert.equal(await balance(), 0);
    assert.deepEqual(held(), [['grant-1', 1000]]);
    const open = await repository().reservations(org, 'publish:');
    assert.deepEqual(
      open.map((r) => r.idempotencyKey),
      ['publish:p1:p1']
    );
    // a retried activity finds the one that went out still paid
    assert.equal(await publish('publish:p1:p1'), 'published');
    assert.equal(await repository().settle(org, 'publish:p1:p1', 'x-1'), true);
    assert.equal(await balance(), 0);
  });

  it('is used only as far as the credits go when twenty saves reserved at once', async () => {
    grants[0].remaining = 1000;
    const keys = Array.from({ length: 20 }, (_, i) => `publish:p${i}:p${i}`);
    // every check sees the 10 credits: none of the saves has reserved yet
    await Promise.all(keys.map((key) => saved(key, 1000)));
    assert.equal(await balance(), -19000);

    assert.deepEqual(await Promise.all(keys.map((key) => publish(key))), [
      'published',
      ...Array(19).fill(402),
    ]);
    assert.equal(await balance(), 0);
    assert.equal(allocations.filter((a) => a.grantId === null).length, 0);
  });

  it('is used once credits have paid what a save left owed', async () => {
    grants[0].remaining = 1000;
    await saved('publish:p1:p1', 1000);
    await saved('publish:p2:p2', 1000);
    // credits bought before the second post goes out
    await repository().grant(org, { source: 'pack', amount: 1000 });
    assert.equal(await publish('publish:p2:p2'), 'published');

    // or another post handed its reservation back
    await saved('publish:p3:p3', 1000);
    await repository().release(org, 'publish:p1:p1');
    assert.equal(await publish('publish:p3:p3'), 'published');

    // or credits were added without `grant`, which would have paid the debt
    // itself
    await saved('publish:p4:p4', 1000);
    grants.push({
      id: 'by-hand',
      organizationId: org,
      remaining: 1000,
      revokedAt: null,
      expiresAt: null,
    });
    assert.equal(await publish('publish:p4:p4'), 'published');
    assert.equal(await balance(), 0);
    assert.equal(allocations.filter((a) => a.grantId === null).length, 0);
  });

  it('is used when it is paid in full, while a Copilot turn has the balance below zero', async () => {
    grants[0].remaining = 1000;
    await saved('publish:p1:p1', 1000);
    // a turn's tokens are charged after the call, past zero if need be
    await repository().spend(org, {
      key: 'llm:1',
      amount: 300,
      action: 'copilot',
      allowOverdraft: true,
    });
    assert.equal(await balance(), -300);
    assert.equal(await publish('publish:p1:p1'), 'published');
    assert.equal(await balance(), -300);
  });

  it('is refused when a Copilot turn took part of what its check saw', async () => {
    grants[0].remaining = 1000;
    // the check passes, then a turn is charged before the save reserves
    assert.equal(await balance(), 1000);
    await repository().spend(org, {
      key: 'llm:1',
      amount: 300,
      action: 'copilot',
      allowOverdraft: true,
    });
    await saved('publish:p1:p1', 1000);
    assert.equal(await balance(), -300);
    assert.equal(await publish('publish:p1:p1'), 402);
    // what it held goes back; the turn stays paid
    assert.equal(await balance(), 700);
  });

  it('is nothing to use when none is open under the key', async () => {
    assert.equal(await publish('publish:p1:p1'), 'not reserved');
    await reserve('publish:p1:p1', 40);
    await repository().settle(org, 'publish:p1:p1', 'x-1');
    assert.equal(await publish('publish:p1:p1'), 'not reserved');
    await reserve('publish:p2:p2', 40);
    await repository().release(org, 'publish:p2:p2');
    assert.equal(await publish('publish:p2:p2'), 'not reserved');
    assert.equal(await balance(), 960);
  });
});
