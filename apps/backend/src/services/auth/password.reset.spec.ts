import 'reflect-metadata';
import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, it } from 'node:test';

// A password reset link works once. The reset moves the account's
// `sessionsNotBefore` to now, and a link signed before it is refused, so the
// same link (or an older one from the same inbox) cannot set the password
// again for the rest of its 20 minutes.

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
// repository, so the spec also covers what a reset stores.
let row: any;
let writes: number;
beforeEach(() => {
  row = {
    id: 'user-1',
    email: 'member@example.com',
    password: 'old-hash',
    sessionsNotBefore: null,
  };
  writes = 0;
});

const makeService = () => {
  const repository = new UsersRepository(
    {
      model: {
        user: {
          update: async ({ where, data }: any) => {
            assert.equal(where.id, row.id);
            writes++;
            Object.assign(row, data);
            return row;
          },
        },
      },
    },
    {},
    {},
  );
  const users = {
    getUserById: async (id: string) => (id === row.id ? { ...row } : null),
    updatePassword: (id: string, password: string) =>
      repository.updatePassword(id, password),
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

  it('works once', async () => {
    const service = makeService();
    const token = link();
    assert.ok(await reset(service, token, 'first new password'));
    const afterFirst = row.password;

    assert.equal(await reset(service, token, 'second new password'), false);
    assert.equal(writes, 1);
    assert.equal(row.password, afterFirst);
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
    assert.equal(writes, 0);
  });

  it('is refused past its 20 minutes or when not signed by us', async () => {
    const service = makeService();
    assert.equal(await reset(service, link(60 * 21)), false);
    assert.equal(await reset(service, 'not-a-token'), false);
    assert.equal(writes, 0);
  });
});
