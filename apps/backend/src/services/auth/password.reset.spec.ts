import 'reflect-metadata';
import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, it } from 'node:test';

// A password reset link works once. The reset moves the account's
// `sessionsNotBefore` to now, and a link signed before it is refused, so the
// same link (or an older one from the same inbox) cannot set the password
// again for the rest of its 20 minutes, not even when sent twice at once.

const ENV = ['JWT_SECRET', 'FRONTEND_URL', 'DATABASE_URL'];
const saved = Object.fromEntries(ENV.map((k) => [k, process.env[k]]));

let AuthService: any;
let AuthChecker: any;
let UsersRepository: any;

before(async () => {
  process.env.JWT_SECRET ||= 'password-reset-spec-secret';
  process.env.DATABASE_URL ||= 'postgresql://spec:spec@127.0.0.1:1/spec';
  process.env.FRONTEND_URL = 'https://app.example.com';
  ({ AuthService } = await import('./auth.service.ts'));
  ({ AuthService: AuthChecker } = await import(
    '@gitroom/helpers/auth/auth.service'
  ));
  ({ UsersRepository } = await import(
    '@gitroom/nestjs-libraries/database/prisma/users/users.repository'
  ));
});

after(() => {
  for (const k of ENV) {
    if (saved[k] === undefined) {
      delete process.env[k];
    } else {
      process.env[k] = saved[k];
    }
  }
});

// One account, kept in memory. The password write goes through the real
// repository, so the spec also covers what a reset stores and the condition
// it stores it under. The stand-in applies that condition and the write in
// one step, as the database does.
let row: any;
let writes: number;
// The accounts whose inbox a reset proved (UsersService.proveEmail, run in
// inbox.proof.spec.ts).
let proven: string[];
beforeEach(() => {
  row = {
    id: 'user-1',
    email: 'member@example.com',
    password: 'old-hash',
    sessionsNotBefore: null,
  };
  writes = 0;
  proven = [];
});

const makeService = () => {
  const repository = new UsersRepository(
    {
      model: {
        user: {
          updateMany: async ({ where, data }: any) => {
            await Promise.resolve();
            const matches =
              where.id === row.id &&
              where.deletedAt === null &&
              !row.deletedAt &&
              where.OR.some(
                (c: any) =>
                  (c.sessionsNotBefore === null &&
                    row.sessionsNotBefore === null) ||
                  (c.sessionsNotBefore?.lte &&
                    row.sessionsNotBefore &&
                    row.sessionsNotBefore.getTime() <=
                      c.sessionsNotBefore.lte.getTime()),
              );
            if (!matches) return { count: 0 };
            writes++;
            Object.assign(row, data);
            return { count: 1 };
          },
        },
      },
    },
    {},
    {},
  );
  const users = {
    resetPassword: (id: string, password: string, linkIssuedAt: Date) =>
      repository.resetPassword(id, password, linkIssuedAt),
    getUserById: async (id: string) => (id === row.id ? { ...row } : null),
    proveEmail: async (user: any, proof: string) => {
      proven.push(`${user.id} ${proof}`);
      return user;
    },
  };
  return new AuthService(users, {}, {}, {}, {}, {}, {});
};

// A link as `forgot` makes it, signed `secondsAgo` seconds ago.
const link = (secondsAgo = 60, extra: Record<string, unknown> = {}) =>
  AuthChecker.signJWT(
    {
      id: row.id,
      purpose: 'reset',
      expires: new Date(Date.now() + 20 * 60_000).toISOString(),
      iat: Math.floor(Date.now() / 1000) - secondsAgo,
      ...extra,
    },
    { expiresIn: '20m' },
  );

const reset = (service: any, token: string, password = 'a new password') =>
  service.forgotReturn({ token, password, repeatPassword: password });

describe('a password reset link', () => {
  it('sets the password and ends the sessions signed before it', async () => {
    const service = makeService();
    assert.ok(await reset(service, link()));
    assert.equal(writes, 1);
    assert.notEqual(row.password, 'old-hash');
    assert.ok(row.sessionsNotBefore instanceof Date);
    assert.ok(Date.now() - row.sessionsNotBefore.getTime() < 5_000);
  });

  it('proves the inbox it was sent to, and only when it sets the password', async () => {
    const service = makeService();
    const token = link();
    assert.ok(await reset(service, token));
    assert.deepEqual(proven, [`${row.id} reset`]);

    assert.equal(await reset(service, token), false);
    assert.deepEqual(proven, [`${row.id} reset`]);
  });

  it('works once', async () => {
    const service = makeService();
    const token = link();
    assert.ok(await reset(service, token, 'first new password'));
    const afterFirst = row.password;

    assert.equal(await reset(service, token, 'second new password'), false);
    assert.equal(writes, 1);
    assert.equal(row.password, afterFirst);
  });

  it('works once when the same link is submitted twice at the same moment', async () => {
    const service = makeService();
    const token = link();
    const results = await Promise.all([
      reset(service, token, 'first new password'),
      reset(service, token, 'second new password'),
    ]);
    assert.deepEqual(results.map(Boolean).sort(), [false, true]);
    assert.equal(writes, 1);
  });

  it('is refused once any other link of the same account was used', async () => {
    const service = makeService();
    const older = link(120);
    assert.ok(await reset(service, link(30)));

    assert.equal(await reset(service, older), false);
    assert.equal(writes, 1);
  });

  it('asked for after a reset still works', async () => {
    row.sessionsNotBefore = new Date((Math.floor(Date.now() / 1000) - 600) * 1000);
    assert.ok(await reset(makeService(), link(60)));
  });

  it('is refused for an account that is gone', async () => {
    assert.equal(
      await reset(makeService(), link(60, { id: 'user-gone' })),
      false,
    );
    row.deletedAt = new Date();
    assert.equal(await reset(makeService(), link(60)), false);
    assert.equal(writes, 0);
  });

  it('is refused past its 20 minutes or when not signed by us', async () => {
    const service = makeService();
    assert.equal(await reset(service, link(60 * 21)), false);
    assert.equal(await reset(service, 'not-a-token'), false);
    assert.equal(writes, 0);
  });
});

// Sessions and activation links are signed with the same key, and each
// carries the account id, so being signed is not enough to set a password.
describe('a token that is not a reset link', () => {
  it('is refused when it is a session', async () => {
    const service = makeService();
    const session = AuthChecker.signJWT(
      { ...row, password: undefined, activated: true },
      { expiresIn: '365d' },
    );
    assert.equal(await reset(service, session), false);
    assert.equal(writes, 0);
  });

  it('is refused when it is an activation link, old or new', async () => {
    const service = makeService();
    const current = AuthChecker.signJWT(
      { id: row.id, email: row.email, purpose: 'activate' },
      { expiresIn: '7d' },
    );
    // Before activation links carried a purpose, the link was the session
    // token of the account as it was at sign-up.
    const old = AuthChecker.signJWT({
      id: row.id,
      email: row.email,
      activated: false,
    });
    assert.equal(await reset(service, current), false);
    assert.equal(await reset(service, old), false);
    assert.equal(writes, 0);
  });

  it('is refused when it is a link minted for another account change', async () => {
    // Shaped like a reset link (an id, a future `expires`, an `exp`), so only
    // the purpose tells it apart.
    const service = makeService();
    for (const purpose of ['set_password', 'email_change']) {
      const token = AuthChecker.signJWT(
        {
          id: row.id,
          purpose,
          expires: new Date(Date.now() + 20 * 60_000).toISOString(),
        },
        { expiresIn: '20m' },
      );
      assert.equal(await reset(service, token), false);
    }
    assert.equal(writes, 0);
  });

  it('is refused when it says nothing about being a reset link', async () => {
    // Reset links without a purpose stopped being sent long enough ago that
    // every one of them is past its 20 minutes.
    const service = makeService();
    const token = AuthChecker.signJWT(
      {
        id: row.id,
        expires: new Date(Date.now() + 20 * 60_000).toISOString(),
      },
      { expiresIn: '20m' },
    );
    assert.equal(await reset(service, token), false);
    assert.equal(writes, 0);
  });
});
