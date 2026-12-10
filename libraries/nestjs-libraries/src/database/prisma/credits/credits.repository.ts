import { HttpException, HttpStatus, Injectable } from '@nestjs/common';
import {
  PrismaRepository,
  PrismaTransaction,
} from '@gitroom/nestjs-libraries/database/prisma/prisma.service';
import { Prisma } from '@gitroom/nestjs-libraries/database/prisma/generated/client';
import {
  CREDIT_REFUND_DAYS,
  toCredits,
} from '@gitroom/nestjs-libraries/database/prisma/subscriptions/pricing';
import dayjs from 'dayjs';

type Tx = Prisma.TransactionClient;

export interface CreditSpend {
  /** Unique per piece of work, so a retried call is charged once. */
  key: string;
  /** Hundredths of a credit. */
  amount: number;
  action: string;
  meta?: Prisma.InputJsonValue;
  /** Charge even when the balance is short, leaving it below zero. For work
   * already done whose cost is only known afterwards (tokens used). */
  allowOverdraft?: boolean;
}

export interface CreditGrantInput {
  source: string;
  /** Hundredths of a credit. */
  amount: number;
  expiresAt?: Date | null;
  externalRef?: string | null;
  paymentRef?: string | null;
  tier?: string | null;
  periodStart?: Date | null;
  periodEnd?: Date | null;
}

/** The 402 every refusal answers with. `message` is what the app's Payment
 * Required dialog shows; the rest is for callers that explain it themselves. */
export const insufficientCredits = (required: number, balance: number) =>
  new HttpException(
    {
      statusCode: HttpStatus.PAYMENT_REQUIRED,
      message: `Not enough credits: this costs ${toCredits(
        required
      )} and the balance is ${toCredits(balance)}.`,
      code: 'insufficient_credits',
      required: toCredits(required),
      balance: toCredits(balance),
    },
    HttpStatus.PAYMENT_REQUIRED
  );

const CURRENT_GRANT = {
  id: true,
  source: true,
  amount: true,
  tier: true,
  periodStart: true,
  periodEnd: true,
  externalRef: true,
} satisfies Prisma.CreditGrantSelect;

export type CurrentGrant = Prisma.CreditGrantGetPayload<{
  select: typeof CURRENT_GRANT;
}>;

// A negative amount would run every sum backwards: a spend that adds credits.
const assertAmount = (amount: number) => {
  if (!Number.isInteger(amount) || amount <= 0) {
    throw new Error(`Credit amounts are positive hundredths, got ${amount}`);
  }
};

@Injectable()
export class CreditsRepository {
  constructor(
    private _creditGrant: PrismaRepository<'creditGrant'>,
    private _creditAllocation: PrismaRepository<'creditAllocation'>,
    private _transaction: PrismaTransaction,
    private _credits: PrismaRepository<'credits'>,
    private _subscription: PrismaRepository<'subscription'>
  ) {}

  /** The organization's live subscription's price list, when it has one. */
  subscriptionCreditPricing(organizationId: string) {
    return this._subscription.model.subscription.findFirst({
      where: { organizationId, deletedAt: null },
      select: { creditPricing: true },
    });
  }

  // Every write to an organization's balance runs under this one lock, so two
  // spends started together cannot both see the same last credit as free.
  private lock(tx: Tx, organizationId: string) {
    return tx.$queryRaw`SELECT 1 AS locked FROM pg_advisory_xact_lock(hashtext(${`credits:${organizationId}`}))`;
  }

  private liveGrants(organizationId: string): Prisma.CreditGrantWhereInput {
    return {
      organizationId,
      revokedAt: null,
      remaining: { gt: 0 },
      OR: [{ expiresAt: null }, { expiresAt: { gt: new Date() } }],
    };
  }

  // Grants from these sources that are still in force, spent or not: a plan
  // period used up on its first day is still the current period.
  private current(
    organizationId: string,
    sources: string[]
  ): Prisma.CreditGrantWhereInput {
    return {
      organizationId,
      source: { in: sources },
      revokedAt: null,
      OR: [{ expiresAt: null }, { expiresAt: { gt: new Date() } }],
    };
  }

  // Spent past zero: allocations no grant has paid for yet.
  private debt(organizationId: string): Prisma.CreditAllocationWhereInput {
    return { grantId: null, spend: { organizationId } };
  }

  // Whatever runs out soonest is used first, so plan credits go before
  // purchased ones; a grant with no end date goes last.
  private spendOrder(): Prisma.CreditGrantOrderByWithRelationInput[] {
    return [
      { expiresAt: { sort: 'asc', nulls: 'last' } },
      { createdAt: 'asc' },
    ];
  }

  async balance(organizationId: string) {
    const [grants, debt, expiring] = await Promise.all([
      this._creditGrant.model.creditGrant.aggregate({
        where: this.liveGrants(organizationId),
        _sum: { remaining: true },
      }),
      this._creditAllocation.model.creditAllocation.aggregate({
        where: this.debt(organizationId),
        _sum: { amount: true },
      }),
      this._creditGrant.model.creditGrant.findFirst({
        where: {
          ...this.liveGrants(organizationId),
          expiresAt: { gt: new Date() },
        },
        orderBy: { expiresAt: 'asc' },
        select: { remaining: true, expiresAt: true },
      }),
    ]);

    return {
      balance: (grants._sum.remaining || 0) - (debt._sum.amount || 0),
      expiring: expiring
        ? { amount: expiring.remaining, at: expiring.expiresAt! }
        : null,
    };
  }

  async spend(organizationId: string, spend: CreditSpend) {
    assertAmount(spend.amount);

    return this._transaction.model.$transaction(async (tx) => {
      await this.lock(tx, organizationId);
      return this.spendIn(tx, organizationId, spend);
    });
  }

  // A spend inside a transaction that already holds the lock.
  private async spendIn(tx: Tx, organizationId: string, spend: CreditSpend) {
    const existing = await tx.credits.findUnique({
      where: {
        organizationId_idempotencyKey: {
          organizationId,
          idempotencyKey: spend.key,
        },
      },
      select: { id: true },
    });
    if (existing) {
      return { id: existing.id, charged: false };
    }

    const grants = await this.fundsFor(
      tx,
      organizationId,
      spend.amount,
      spend.allowOverdraft
    );

    const created = await tx.credits.create({
      data: {
        organizationId,
        type: 'credits',
        credits: spend.amount,
        idempotencyKey: spend.key,
        action: spend.action,
        status: 'settled',
        meta: spend.meta,
      },
      select: { id: true },
    });

    await this.draw(tx, created.id, spend.amount, grants);
    return { id: created.id, charged: true };
  }

  // The live grants `amount` will be drawn from, refused with a 402 when
  // they cannot pay it (after the debt) and the spend may not overdraw.
  private async fundsFor(
    tx: Tx,
    organizationId: string,
    amount: number,
    allowOverdraft?: boolean
  ) {
    const grants = await tx.creditGrant.findMany({
      where: this.liveGrants(organizationId),
      orderBy: this.spendOrder(),
      select: { id: true, remaining: true },
    });
    const debt = await tx.creditAllocation.aggregate({
      where: this.debt(organizationId),
      _sum: { amount: true },
    });

    const available =
      grants.reduce((sum, grant) => sum + grant.remaining, 0) -
      (debt._sum.amount || 0);

    if (amount > available && !allowOverdraft) {
      throw insufficientCredits(amount, available);
    }
    return grants;
  }

  // Takes `amount` for a spend from those grants in order, and whatever they
  // cannot cover as debt.
  private async draw(
    tx: Tx,
    spendId: string,
    amount: number,
    grants: { id: string; remaining: number }[]
  ) {
    let left = amount;
    for (const grant of grants) {
      if (!left) {
        break;
      }
      const take = Math.min(grant.remaining, left);
      await tx.creditGrant.update({
        where: { id: grant.id },
        data: { remaining: { decrement: take } },
      });
      await tx.creditAllocation.create({
        data: { spendId, grantId: grant.id, amount: take },
      });
      left -= take;
    }

    if (left) {
      await tx.creditAllocation.create({
        data: { spendId, grantId: null, amount: left },
      });
    }
  }

  /**
   * Hands a spend back in full. Each part returns to the grant that paid it
   * while that grant is still live. Parts whose grant has expired come back as
   * one refund grant, good for `CREDIT_REFUND_DAYS`, so a failed generation on
   * the last day of a month is not simply lost. Parts of a revoked grant (a
   * refunded or disputed payment) are not given back, because that money has
   * already been returned. The key is renamed, which frees it for the work to
   * be charged again.
   */
  async refund(organizationId: string, key: string) {
    return this._transaction.model.$transaction(async (tx) => {
      await this.lock(tx, organizationId);
      return this.refundIn(tx, organizationId, key);
    });
  }

  /**
   * Hands a reservation back: a refund, except that parts whose grant has
   * expired meanwhile are not given back. A reservation can be held for
   * weeks, and handing back what expired while it was held would carry a
   * period's credits into the next one.
   */
  async release(organizationId: string, key: string) {
    return this._transaction.model.$transaction(async (tx) => {
      await this.lock(tx, organizationId);
      return this.refundIn(tx, organizationId, key, false);
    });
  }

  // A refund inside a transaction that already holds the lock.
  private async refundIn(
    tx: Tx,
    organizationId: string,
    key: string,
    keepExpired = true
  ) {
    const spend = await tx.credits.findUnique({
      where: {
        organizationId_idempotencyKey: {
          organizationId,
          idempotencyKey: key,
        },
      },
      select: {
        id: true,
        status: true,
        allocations: {
          select: {
            amount: true,
            grant: {
              select: { id: true, expiresAt: true, revokedAt: true },
            },
          },
        },
      },
    });

    if (!spend || spend.status === 'refunded') {
      return false;
    }

    const now = new Date();
    let expired = 0;
    for (const allocation of spend.allocations) {
      const grant = allocation.grant;
      // No grant: never paid for, the debt goes with the allocation.
      if (!grant || grant.revokedAt) {
        continue;
      }
      if (grant.expiresAt && grant.expiresAt <= now) {
        expired += keepExpired ? allocation.amount : 0;
        continue;
      }
      await tx.creditGrant.update({
        where: { id: grant.id },
        data: { remaining: { increment: allocation.amount } },
      });
    }

    await tx.creditAllocation.deleteMany({ where: { spendId: spend.id } });
    await tx.credits.update({
      where: { id: spend.id },
      data: {
        status: 'refunded',
        idempotencyKey: `${key}#refunded:${spend.id}`,
      },
    });

    if (expired) {
      await tx.creditGrant.create({
        data: {
          organizationId,
          source: 'refund',
          amount: expired,
          remaining: expired,
          expiresAt: dayjs(now).add(CREDIT_REFUND_DAYS, 'day').toDate(),
          externalRef: `refund:${spend.id}`,
        },
      });
    }

    await this.payDebt(tx, organizationId);
    return true;
  }

  /**
   * Sets aside what a piece of work will cost when it runs, under its key.
   * The first call charges it, a later one with another amount adjusts it by
   * the difference, and an amount of 0 releases it, as `release` does.
   *
   * An adjustment leaves what is already set aside where it is: only the
   * difference is taken, or handed back the way `release` hands back. An X
   * post reserved at 10 on the last days of a plan period and cut to 1 after
   * the next one started stays paid by the old period, and the new one is
   * not charged. Handing the 10 back and charging 1 anew would lose the 10
   * (their grant had expired) and charge both periods for one post. One
   * transaction, so a reservation is never left half adjusted.
   */
  async reserve(organizationId: string, spend: CreditSpend) {
    return this._transaction.model.$transaction(async (tx) => {
      await this.lock(tx, organizationId);

      const existing = await tx.credits.findUnique({
        where: {
          organizationId_idempotencyKey: {
            organizationId,
            idempotencyKey: spend.key,
          },
        },
        select: { id: true, credits: true },
      });
      if (existing?.credits === spend.amount) {
        return { id: existing.id, charged: false };
      }
      if (!spend.amount) {
        if (existing) {
          await this.refundIn(tx, organizationId, spend.key, false);
        }
        return { id: null, charged: false };
      }

      assertAmount(spend.amount);
      if (!existing) {
        return this.spendIn(tx, organizationId, spend);
      }

      if (spend.amount > existing.credits) {
        const more = spend.amount - existing.credits;
        const grants = await this.fundsFor(
          tx,
          organizationId,
          more,
          spend.allowOverdraft
        );
        await this.draw(tx, existing.id, more, grants);
      } else {
        await this.handBack(
          tx,
          organizationId,
          existing.id,
          existing.credits - spend.amount
        );
      }
      await tx.credits.update({
        where: { id: existing.id },
        data: { credits: spend.amount },
      });
      return { id: existing.id, charged: true };
    });
  }

  // Hands back `amount` of a reservation, the reverse of how it was taken:
  // its debt first, then what the grants that run out last paid. As in
  // `release`, a part whose grant has expired or been revoked since is let
  // go without being given back.
  private async handBack(
    tx: Tx,
    organizationId: string,
    spendId: string,
    amount: number
  ) {
    const allocations = await tx.creditAllocation.findMany({
      where: { spendId },
      select: {
        id: true,
        amount: true,
        grant: { select: { id: true, expiresAt: true, revokedAt: true } },
      },
    });
    // Debt, then a grant with no end date, then the latest to end.
    const end = (allocation: (typeof allocations)[number]) =>
      !allocation.grant
        ? Infinity
        : allocation.grant.expiresAt?.getTime() ?? Number.MAX_VALUE;
    allocations.sort((a, b) => end(b) - end(a) || 0);

    const now = new Date();
    let left = amount;
    for (const allocation of allocations) {
      if (!left) {
        break;
      }
      const take = Math.min(allocation.amount, left);
      left -= take;
      if (take === allocation.amount) {
        await tx.creditAllocation.delete({ where: { id: allocation.id } });
      } else {
        await tx.creditAllocation.update({
          where: { id: allocation.id },
          data: { amount: allocation.amount - take },
        });
      }
      const grant = allocation.grant;
      if (
        grant &&
        !grant.revokedAt &&
        !(grant.expiresAt && grant.expiresAt <= now)
      ) {
        await tx.creditGrant.update({
          where: { id: grant.id },
          data: { remaining: { increment: take } },
        });
      }
    }

    await this.payDebt(tx, organizationId);
  }

  /**
   * Whether a reservation is open under `key` and paid for, as its work is
   * about to run. A save reserves even when another spend got in after its
   * check (a second save of the same last credits, a Copilot turn), so part
   * of a reservation can be debt. The debt is paid first from whatever is
   * free by now; a reservation still owed after that is handed back, as
   * `release` hands back, and refused with a 402, so no work runs on credits
   * nobody has. False when nothing is open under the key.
   */
  async honour(organizationId: string, key: string) {
    const outcome = await this._transaction.model.$transaction(async (tx) => {
      await this.lock(tx, organizationId);
      await this.payDebt(tx, organizationId);

      const reservation = await tx.credits.findUnique({
        where: {
          organizationId_idempotencyKey: {
            organizationId,
            idempotencyKey: key,
          },
        },
        select: {
          status: true,
          credits: true,
          allocations: { select: { grant: { select: { id: true } } } },
        },
      });
      if (!reservation || reservation.status !== 'settled') {
        return { open: false, refused: 0 };
      }
      // Paid for when a grant pays every part; a part without one is debt.
      if (reservation.allocations.every((allocation) => allocation.grant)) {
        return { open: true, refused: 0 };
      }

      await this.refundIn(tx, organizationId, key, false);
      return { open: false, refused: reservation.credits };
    });

    // Thrown once the hand-back is written: thrown inside the transaction,
    // the refusal would roll it back.
    if (outcome.refused) {
      const { balance } = await this.balance(organizationId);
      throw insufficientCredits(outcome.refused, balance);
    }
    return outcome.open;
  }

  /**
   * Marks a reservation as used by the work it was made for: the key gains
   * `@<suffix>`, which keeps the charge and frees the key for the next time
   * the same work is reserved (a repeating post's next run). Settling the
   * same use twice finds it already done.
   */
  async settle(organizationId: string, key: string, suffix: string) {
    return this._transaction.model.$transaction(async (tx) => {
      await this.lock(tx, organizationId);

      const used = await tx.credits.findUnique({
        where: {
          organizationId_idempotencyKey: {
            organizationId,
            idempotencyKey: `${key}@${suffix}`,
          },
        },
        select: { id: true },
      });
      if (used) {
        return false;
      }

      const { count } = await tx.credits.updateMany({
        where: { organizationId, idempotencyKey: key, status: 'settled' },
        data: { idempotencyKey: `${key}@${suffix}` },
      });
      return count > 0;
    });
  }

  /** The reservations under a prefix still open: made, not yet used or
   * released. */
  reservations(organizationId: string, prefix: string) {
    return this._credits.model.credits.findMany({
      where: {
        organizationId,
        status: 'settled',
        idempotencyKey: { startsWith: prefix },
        NOT: { idempotencyKey: { contains: '@' } },
      },
      select: { idempotencyKey: true, credits: true },
    });
  }

  /** Whether anything was ever reserved under a prefix, used, released or
   * still open. */
  async everReserved(organizationId: string, prefix: string) {
    return !!(await this._credits.model.credits.findFirst({
      where: { organizationId, idempotencyKey: { startsWith: prefix } },
      select: { id: true },
    }));
  }

  /** Adds credits once per `externalRef`, paying off any debt first. */
  async grant(
    organizationId: string,
    grant: CreditGrantInput,
    close: string[] = []
  ) {
    assertAmount(grant.amount);
    return this.grantWith(organizationId, [], () => ({ grant, close }));
  }

  /**
   * Decides and grants in one step, under the lock. `decide` sees the grants
   * from `sources` still in force and returns what to add, with the sources
   * it replaces (a new plan period ends whatever the last one left), or
   * nothing. Deciding outside the lock would let two events for the same
   * period both read the old state and both add to it.
   */
  async grantWith(
    organizationId: string,
    sources: string[],
    decide: (
      current: CurrentGrant[]
    ) => { grant: CreditGrantInput; close?: string[] } | null
  ) {
    return this._transaction.model.$transaction(async (tx) => {
      await this.lock(tx, organizationId);

      const current = sources.length
        ? await tx.creditGrant.findMany({
            where: this.current(organizationId, sources),
            orderBy: { createdAt: 'desc' },
            select: CURRENT_GRANT,
          })
        : [];
      const decision = decide(current);
      if (!decision) {
        return { id: null, granted: false };
      }
      const { grant, close = [] } = decision;
      assertAmount(grant.amount);

      if (grant.externalRef) {
        const existing = await tx.creditGrant.findUnique({
          where: { externalRef: grant.externalRef },
          select: { id: true },
        });
        if (existing) {
          return { id: existing.id, granted: false };
        }
      }

      if (close.length) {
        await tx.creditGrant.updateMany({
          where: this.current(organizationId, close),
          data: { expiresAt: new Date() },
        });
      }

      const created = await tx.creditGrant.create({
        data: {
          organizationId,
          source: grant.source,
          amount: grant.amount,
          remaining: grant.amount,
          expiresAt: grant.expiresAt,
          externalRef: grant.externalRef,
          paymentRef: grant.paymentRef,
          tier: grant.tier,
          periodStart: grant.periodStart,
          periodEnd: grant.periodEnd,
        },
        select: { id: true },
      });

      await this.payDebt(tx, organizationId);
      return { id: created.id, granted: true };
    });
  }

  currentGrants(organizationId: string, sources: string[]) {
    return this._creditGrant.model.creditGrant.findMany({
      where: this.current(organizationId, sources),
      orderBy: { createdAt: 'desc' },
      select: CURRENT_GRANT,
    });
  }

  /**
   * Takes back what is left of the grants from these sources. Revoked rather
   * than expired: a refund of work they paid for gives nothing back either.
   */
  async revokeGrants(organizationId: string, sources: string[]) {
    return this._transaction.model.$transaction(async (tx) => {
      await this.lock(tx, organizationId);
      return tx.creditGrant.updateMany({
        where: this.current(organizationId, sources),
        data: { revokedAt: new Date() },
      });
    });
  }

  /**
   * Takes back what is left of the grant a payment bought: a pack refunded in
   * full or disputed. What was already spent stays spent.
   */
  async revokeByPaymentRef(organizationId: string, paymentRef: string) {
    return this._transaction.model.$transaction(async (tx) => {
      await this.lock(tx, organizationId);
      return tx.creditGrant.updateMany({
        where: { organizationId, paymentRef, revokedAt: null },
        data: { revokedAt: new Date() },
      });
    });
  }

  // Points unpaid allocations at live grants, oldest debt first, splitting an
  // allocation when one grant covers only part of it.
  private async payDebt(tx: Tx, organizationId: string) {
    const owed = await tx.creditAllocation.findMany({
      where: this.debt(organizationId),
      orderBy: { createdAt: 'asc' },
      select: { id: true, spendId: true, amount: true },
    });
    if (!owed.length) {
      return;
    }

    const grants = await tx.creditGrant.findMany({
      where: this.liveGrants(organizationId),
      orderBy: this.spendOrder(),
      select: { id: true, remaining: true },
    });

    for (const allocation of owed) {
      let left = allocation.amount;
      for (const grant of grants) {
        if (!left) {
          break;
        }
        if (!grant.remaining) {
          continue;
        }
        const take = Math.min(grant.remaining, left);
        grant.remaining -= take;
        left -= take;
        await tx.creditGrant.update({
          where: { id: grant.id },
          data: { remaining: { decrement: take } },
        });
        if (!left) {
          await tx.creditAllocation.update({
            where: { id: allocation.id },
            data: { grantId: grant.id, amount: take },
          });
        } else {
          await tx.creditAllocation.create({
            data: {
              spendId: allocation.spendId,
              grantId: grant.id,
              amount: take,
            },
          });
          await tx.creditAllocation.update({
            where: { id: allocation.id },
            data: { amount: left },
          });
        }
      }
      if (left) {
        return;
      }
    }
  }
}
