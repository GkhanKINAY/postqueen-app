import 'reflect-metadata';
import assert from 'node:assert/strict';
import { after, afterEach, before, beforeEach, describe, it } from 'node:test';

// Someone can open an account under an address they do not own (with a
// password, while sign-ups did not wait on their activation link, or one
// that still waits). When the address's owner later signs in with Google,
// Apple or an emailed code, they land in that account. These run those
// sign-ins through the real AuthService, UsersService and UsersRepository,
// over an in-memory stand-in for the two tables they write.

const ENV = ['JWT_SECRET', 'NOT_SECURED', 'FRONTEND_URL', 'DATABASE_URL'];
const CLEARED = [
  'DISABLE_REGISTRATION',
  'RESEND_CONTACTS_API_KEY',
  'BEEHIIVE_API_KEY',
  'LISTMONK_API_KEY',
  'REQUIRE_EMAIL_ACTIVATION',
];
const saved = Object.fromEntries(
  [...ENV, ...CLEARED].map((k) => [k, process.env[k]]),
);

let AuthService: any;
let AuthChecker: any;
// bcrypt hashes of the fixtures below, made once
let someoneElsesHash: string;
let codeHash: string;
let UsersService: any;
let UsersRepository: any;
let ioRedis: any;

before(async () => {
  process.env.JWT_SECRET ||= 'inbox-proof-spec-secret';
  process.env.DATABASE_URL ||= 'postgresql://spec:spec@127.0.0.1:1/spec';
  process.env.FRONTEND_URL = 'https://app.example.com';
  ({ AuthService } = await import('./auth.service.ts'));
  ({ AuthService: AuthChecker } = await import(
    '@gitroom/helpers/auth/auth.service'
  ));
  someoneElsesHash = await AuthChecker.hashPasswordAsync(SOMEONE_ELSES_PASSWORD);
  codeHash = await AuthChecker.hashPasswordAsync('123456');
  ({ UsersService } = await import(
    '@gitroom/nestjs-libraries/database/prisma/users/users.service'
  ));
  ({ UsersRepository } = await import(
    '@gitroom/nestjs-libraries/database/prisma/users/users.repository'
  ));
  ({ ioRedis } = (await import(
    '@gitroom/nestjs-libraries/redis/redis.service'
  )) as any);
});

after(() => {
  for (const k of [...ENV, ...CLEARED]) {
    if (saved[k] === undefined) {
      delete process.env[k];
    } else {
      process.env[k] = saved[k];
    }
  }
});

// A provider handle for a sign-in that still needs the company form lives
// in Redis: an in-memory one here, whatever the shell's REDIS_URL.
let redis: Map<string, string>;
let originalRedis: Record<'get' | 'set' | 'del', any>;
beforeEach(() => {
  delete process.env.NOT_SECURED;
  for (const k of CLEARED) {
    delete process.env[k];
  }
  redis = new Map();
  originalRedis = { get: ioRedis.get, set: ioRedis.set, del: ioRedis.del };
  ioRedis.get = async (key: string) => redis.get(key) ?? null;
  ioRedis.set = async (key: string, value: string) => {
    redis.set(key, value);
    return 'OK';
  };
  ioRedis.del = async (key: string) => (redis.delete(key) ? 1 : 0);
});
afterEach(() => {
  Object.assign(ioRedis, originalRedis);
});

type Row = Record<string, any>;
const OWNER = 'owner@example.com';
const SOMEONE_ELSES_PASSWORD = 'someone elses password';

// The tables, as Prisma's where/data shapes reach them from the repository.
const makeTables = (users: Row[], identities: Row[]) => {
  const matches = (row: Row, where: Row): boolean =>
    Object.entries(where).every(([key, value]) =>
      key === 'OR'
        ? (value as Row[]).some((one) => matches(row, one))
        : value === null
        ? row[key] === null || row[key] === undefined
        : row[key] === value,
    );
  const model: any = {
    user: {
      updateMany: async ({ where, data }: Row) => {
        const hit = users.filter((row) => matches(row, where));
        hit.forEach((row) => Object.assign(row, data));
        return { count: hit.length };
      },
      update: async ({ where, data }: Row) => {
        const row = users.find((one) => one.id === where.id)!;
        Object.assign(row, data);
        return row;
      },
    },
    userIdentity: {
      findMany: async ({ where }: Row) =>
        identities
          .filter((row) => row.userId === where.userId)
          .map(({ provider, providerAccountId }) => ({
            provider,
            providerAccountId,
          })),
      deleteMany: async ({ where }: Row) => {
        const gone = identities.filter((row) => matches(row, where));
        for (const row of gone) {
          identities.splice(identities.indexOf(row), 1);
        }
        return { count: gone.length };
      },
    },
  };
  model.$transaction = async (run: (tx: any) => unknown) => run(model);
  return { model };
};

const identityOf = (identities: Row[], userId: string) =>
  identities
    .filter((row) => row.userId === userId)
    .map((row) => `${row.provider}:${row.providerAccountId}`)
    .sort();

// What each provider answers for the code it is given.
const PROVIDER_USERS: Record<string, Row> = {
  'google-owner': {
    id: 'google-owner',
    email: 'Owner@Example.com',
    emailVerified: true,
  },
  'google-unverified': {
    id: 'google-unverified',
    email: OWNER,
    emailVerified: false,
  },
  'google-new': {
    id: 'google-new',
    email: 'new.person@example.com',
    emailVerified: true,
  },
  'apple-owner': { id: 'apple-owner', email: OWNER, emailVerified: true },
  'gh-someone-else': {
    id: 'gh-someone-else',
    email: 'someone.else@example.com',
    emailVerified: true,
  },
};

const makeWorld = (seed: { users: Row[]; identities?: Row[] }) => {
  const users = seed.users.map((row) => ({
    providerId: '',
    appleProviderId: null,
    activated: true,
    emailVerifiedAt: null,
    sessionsNotBefore: null,
    deletedAt: null,
    ...row,
  }));
  const identities = (seed.identities || []).map((row) => ({ ...row }));
  const tables = makeTables(users, identities);
  const sent: { to: string; subject: string; html: string }[] = [];
  // What the code check told the abuse guard
  const guard: unknown[] = [];

  const usersService = new UsersService(
    new UsersRepository(tables, tables, tables),
    {},
    {},
    {
      sendEmail: async (to: string, subject: string, html: string) => {
        sent.push({ to, subject, html });
      },
      hasEmailProvider: () => true,
    },
    {},
  );

  const live = () => users.filter((row) => !row.deletedAt);
  const sameAddress = (row: Row, email: string) =>
    row.email.toLowerCase() === email.toLowerCase();
  const linkIdentity = (userId: string, provider: string, id: string) => {
    if (
      !identities.some(
        (row) => row.provider === provider && row.providerAccountId === id,
      ) &&
      !identities.some((row) => row.userId === userId && row.provider === provider)
    ) {
      identities.push({ userId, provider, providerAccountId: id });
    }
  };
  // The lookups as users.repository makes them; proving the inbox,
  // activating and the password are the real service and repository.
  const userService = Object.assign(Object.create(usersService), {
    getUserByEmail: async (email: string) =>
      live().find(
        (row) => row.providerName === 'LOCAL' && sameAddress(row, email),
      ) ?? null,
    getUserByEmailAnyProvider: async (email: string) => {
      const rows = live().filter((row) => sameAddress(row, email));
      return rows.find((row) => row.providerName === 'LOCAL') || rows[0] || null;
    },
    getUserByEmailWithPassword: async (email: string) =>
      live().find(
        (row) =>
          sameAddress(row, email) && String(row.password || '').startsWith('$2'),
      ) ?? null,
    getUserById: async (id: string) => live().find((row) => row.id === id) ?? null,
    getUserByProvider: async (id: string, provider: string) => {
      const identity = identities.find(
        (row) => row.provider === provider && row.providerAccountId === id,
      );
      if (identity) {
        return live().find((row) => row.id === identity.userId) ?? null;
      }
      return (
        live().find(
          (row) =>
            (provider === 'GOOGLE' &&
              row.providerName === 'LOCAL' &&
              row.providerId === id) ||
            (provider === 'APPLE' && row.appleProviderId === id) ||
            (row.providerName === provider && row.providerId === id),
        ) ?? null
      );
    },
    attachProviderId: async (userId: string, id: string) => {
      users.find((row) => row.id === userId)!.providerId = id;
      linkIdentity(userId, 'GOOGLE', id);
    },
    attachAppleProviderId: async (userId: string, id: string) => {
      users.find((row) => row.id === userId)!.appleProviderId = id;
      linkIdentity(userId, 'APPLE', id);
    },
    ensureIdentity: async (userId: string, provider: string, id: string) => {
      if (provider !== 'LOCAL' && id) {
        linkIdentity(userId, provider, id);
      }
    },
  });

  const organizations = {
    acceptInvite: async () => false,
    getCount: async () => 1,
    createOrgAndUser: async (body: Row) => {
      const user = {
        id: `user-${users.length + 1}`,
        email: body.email,
        providerName: body.provider,
        password: body.password
          ? await AuthChecker.hashPasswordAsync(body.password)
          : '',
        providerId: body.providerId || '',
        appleProviderId: null,
        activated: true,
        // As the column's default and createOrgAndUser write it: only an
        // email+password sign-up starts unproven.
        emailVerifiedAt:
          body.provider === 'LOCAL' && body.password ? null : new Date(),
        sessionsNotBefore: null,
        deletedAt: null,
      };
      users.push(user);
      if (body.provider !== 'LOCAL' && body.providerId) {
        identities.push({
          userId: user.id,
          provider: body.provider,
          providerAccountId: body.providerId,
        });
      }
      return { id: 'org-new', users: [{ user: { ...user } }] };
    },
  };

  const service = new AuthService(
    userService,
    organizations,
    {},
    {
      sendEmail: async (to: string, subject: string, html: string) => {
        sent.push({ to, subject, html });
      },
      sendEmailSync: async () => undefined,
      hasProvider: () => true,
    },
    {
      getProvider: () => ({
        getToken: async (code: string) => code,
        getUser: async (token: string) => PROVIDER_USERS[token],
      }),
    },
    {
      getLatestActive: async () => ({
        id: 'otp-1',
        attempts: 0,
        expiresAt: new Date(Date.now() + 60_000),
        codeHash,
      }),
      consume: async () => undefined,
      incrementAttempts: async () => undefined,
    },
    {
      challenge: async () => ({ allow: true }),
      succeeded: async (input: unknown) => {
        guard.push(input);
      },
    },
  );

  const oauth = (provider: string, code: string) =>
    service.checkExists(
      provider,
      code,
      undefined,
      'login-abc',
      'login-abc',
      '203.0.113.7',
      'spec',
      undefined,
      false,
    );

  return {
    users,
    identities,
    sent,
    guard,
    usersService,
    google: (code: string) => oauth('GOOGLE', code),
    apple: (code: string) => oauth('APPLE', code),
    github: (code: string) => oauth('GITHUB', code),
    reset: (token: string, password: string) =>
      service.forgotReturn({ token, password, repeatPassword: password }),
    code: (email = OWNER, code = '123456') =>
      service.verifyOtp(email, code, '203.0.113.7', 'spec', false),
    password: (email: string, password: string) =>
      service.routeAuth(
        'LOCAL',
        { email, password, provider: 'LOCAL' },
        '203.0.113.7',
        'spec',
        false,
      ),
  };
};

// An account opened under the owner's address by someone else: their own
// password, their own GitHub and their own Google linked to it, never proven.
const someoneElsesAccount = (extra: Row = {}) => ({
  users: [
    {
      id: 'user-1',
      email: OWNER,
      providerName: 'LOCAL',
      password: someoneElsesHash,
      providerId: 'google-someone-else',
      ...extra,
    },
  ],
  identities: [
    { userId: 'user-1', provider: 'GITHUB', providerAccountId: 'gh-someone-else' },
    {
      userId: 'user-1',
      provider: 'GOOGLE',
      providerAccountId: 'google-someone-else',
    },
  ],
});

// A session signed a minute ago, as the other person would still hold one.
const earlierSession = () =>
  AuthChecker.signJWT(
    { id: 'user-1', iat: Math.floor(Date.now() / 1000) - 60 },
    { expiresIn: '365d' },
  );

const assertClaimed = async (
  world: ReturnType<typeof makeWorld>,
  jwt: string,
  oldSession: string,
) => {
  const [row] = world.users;
  assert.equal(world.users.length, 1, 'no second account');
  assert.equal(row.password, null);
  assert.ok(row.emailVerifiedAt instanceof Date);
  assert.ok(Date.now() - row.sessionsNotBefore.getTime() < 5_000);
  // Every session signed before is refused; the one this sign-in got is not.
  assert.equal(
    AuthChecker.issuedBefore(AuthChecker.verifyJWT(oldSession), row.sessionsNotBefore),
    true,
  );
  assert.equal(
    AuthChecker.issuedBefore(AuthChecker.verifyJWT(jwt), row.sessionsNotBefore),
    false,
  );
  assert.equal(AuthChecker.verifyJWT(jwt).id, 'user-1');
  // The old password no longer signs in.
  await assert.rejects(world.password(OWNER, SOMEONE_ELSES_PASSWORD), {
    message: 'Invalid user name or password',
  });
  // Nor does the GitHub account someone else linked.
  const github = await world.github('gh-someone-else');
  assert.equal(github.jwt, undefined);
};

describe('the owner of an address signs in to an account nobody proved', () => {
  it('with Google: the password, the other sign-ins and every session go', async () => {
    const world = makeWorld(someoneElsesAccount());
    const oldSession = earlierSession();

    const { jwt } = await world.google('google-owner');

    await assertClaimed(world, jwt, oldSession);
    // Only the owner's Google is left on the account.
    assert.deepEqual(identityOf(world.identities, 'user-1'), [
      'GOOGLE:google-owner',
    ]);
    assert.equal(world.users[0].providerId, 'google-owner');
    assert.deepEqual(
      world.sent.map(({ to, subject }) => [to, subject]),
      [[OWNER, 'Your old PostQueen password was removed']],
    );
    assert.match(world.sent[0].html, /with Google/);
    assert.match(world.sent[0].html, /its password and the other sign-in methods/);
  });

  it('with Apple: the same', async () => {
    const world = makeWorld(someoneElsesAccount());
    const oldSession = earlierSession();

    const { jwt } = await world.apple('apple-owner');

    await assertClaimed(world, jwt, oldSession);
    assert.deepEqual(identityOf(world.identities, 'user-1'), [
      'APPLE:apple-owner',
    ]);
    assert.equal(world.users[0].appleProviderId, 'apple-owner');
    assert.match(world.sent[0].html, /with Apple/);
  });

  it('with an emailed code: the same, and nothing is left but the inbox', async () => {
    const world = makeWorld(someoneElsesAccount());
    const oldSession = earlierSession();

    const { jwt, isNew } = await world.code();

    assert.equal(isNew, false);
    await assertClaimed(world, jwt, oldSession);
    assert.deepEqual(identityOf(world.identities, 'user-1'), []);
    assert.equal(world.users[0].providerId, null);
    assert.match(world.sent[0].html, /with a code we emailed you/);
  });

  it('a later code wipes nothing: the account is proven after the first', async () => {
    const world = makeWorld(someoneElsesAccount());
    await world.code();
    // The owner sets a password of their own in Settings.
    await world.usersService.updatePassword('user-1', 'the owners password');
    const [row] = world.users;
    const ownPassword = row.password;
    const revokedAt = row.sessionsNotBefore;
    world.sent.length = 0;

    await world.code();
    await world.google('google-owner');

    assert.equal(row.password, ownPassword);
    assert.equal(row.sessionsNotBefore, revokedAt);
    assert.deepEqual(world.sent, []);
    assert.ok(await world.password(OWNER, 'the owners password'));
  });

  it('an account still waiting on its activation link opens, without the password', async () => {
    const world = makeWorld(someoneElsesAccount({ activated: false }));

    const { jwt } = await world.code();

    assert.ok(jwt);
    assert.equal(world.users[0].activated, true);
    assert.equal(world.users[0].password, null);
    // Nobody could ever sign in with it, so no warning: only the welcome an
    // activation sends.
    assert.deepEqual(
      world.sent.map(({ subject }) => subject),
      ['Welcome to PostQueen'],
    );
  });

  it('a sign-up that signs in with Google before its link gets no warning either', async () => {
    const world = makeWorld(someoneElsesAccount({ activated: false }));

    const { jwt } = await world.google('google-owner');

    assert.ok(jwt);
    assert.equal(world.users[0].password, null);
    assert.equal(world.users[0].activated, true);
    assert.deepEqual(world.sent, []);
  });
});

describe('a reset link to an account nobody proved', () => {
  it('keeps the password it sets, and removes the sign-ins someone else linked', async () => {
    const world = makeWorld(someoneElsesAccount());
    const oldSession = earlierSession();
    const link = AuthChecker.signJWT(
      {
        id: 'user-1',
        purpose: 'reset',
        expires: new Date(Date.now() + 20 * 60_000).toISOString(),
        iat: Math.floor(Date.now() / 1000) - 5,
      },
      { expiresIn: '20m' },
    );

    assert.equal(await world.reset(link, 'the owners password'), true);

    const [row] = world.users;
    assert.ok(row.emailVerifiedAt instanceof Date);
    assert.deepEqual(identityOf(world.identities, 'user-1'), []);
    assert.equal(row.providerId, null);
    assert.equal(
      AuthChecker.issuedBefore(AuthChecker.verifyJWT(oldSession), row.sessionsNotBefore),
      true,
    );
    assert.ok(await world.password(OWNER, 'the owners password'));
    await assert.rejects(world.password(OWNER, SOMEONE_ELSES_PASSWORD), {
      message: 'Invalid user name or password',
    });
    assert.equal((await world.github('gh-someone-else')).jwt, undefined);
    assert.deepEqual(
      world.sent.map(({ subject }) => subject),
      ['Your old PostQueen sign-in methods were removed'],
    );
    assert.match(world.sent[0].html, /from a reset link/);
  });
});

describe('an account whose inbox was proven', () => {
  it('keeps its password, its sign-ins and its sessions', async () => {
    const proven = new Date('2026-01-01T00:00:00Z');
    const world = makeWorld(someoneElsesAccount({ emailVerifiedAt: proven }));
    const [row] = world.users;
    const password = row.password;

    await world.google('google-owner');
    await world.code();
    await world.apple('apple-owner');

    assert.equal(row.password, password);
    assert.equal(row.sessionsNotBefore, null);
    assert.equal(row.emailVerifiedAt, proven);
    assert.ok(
      identityOf(world.identities, 'user-1').includes('GITHUB:gh-someone-else'),
    );
    assert.deepEqual(world.sent, []);
    assert.ok(await world.password(OWNER, SOMEONE_ELSES_PASSWORD));
  });

  it('an account with nothing else to sign in with is only marked', async () => {
    // Made with an emailed code before this was recorded.
    const world = makeWorld({
      users: [{ id: 'user-1', email: OWNER, providerName: 'LOCAL', password: '' }],
    });

    await world.code();

    const [row] = world.users;
    assert.ok(row.emailVerifiedAt instanceof Date);
    assert.equal(row.sessionsNotBefore, null);
    assert.deepEqual(world.sent, []);
  });
});

describe('a provider that did not verify the address', () => {
  it('reaches no account by that address, and opens none', async () => {
    const world = makeWorld(someoneElsesAccount());
    const [row] = world.users;
    const password = row.password;

    await assert.rejects(world.google('google-unverified'), {
      message:
        'Your account has no verified email, please verify it with the provider and try again',
    });

    assert.equal(world.users.length, 1);
    assert.equal(row.password, password);
    assert.equal(row.emailVerifiedAt, null);
    assert.deepEqual(world.sent, []);
  });
});

describe('a new account from Google', () => {
  it('has its inbox proven from the start', async () => {
    const world = makeWorld({ users: [] });

    const { isNew } = await world.google('google-new');

    assert.equal(isNew, true);
    const [row] = world.users;
    assert.equal(row.email, 'new.person@example.com');
    assert.ok(row.emailVerifiedAt instanceof Date);
  });
});

describe('the emailed code and the abuse guard', () => {
  it("tells the guard a right code was the person, and keeps a wrong one counted", async () => {
    const world = makeWorld(someoneElsesAccount());
    await assert.rejects(world.code(OWNER, '654321'), /Invalid or expired code/);
    assert.deepEqual(world.guard, []);

    await world.code(OWNER.toUpperCase());
    assert.deepEqual(world.guard, [
      { action: 'otp_verify', ip: '203.0.113.7', email: OWNER.toLowerCase() },
    ]);
  });
});
