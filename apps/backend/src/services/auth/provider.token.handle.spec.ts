import 'reflect-metadata';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { after, afterEach, before, beforeEach, describe, it } from 'node:test';

// When a provider sign-in still needs the company form, the client gets a
// handle that the server issued, never the provider token itself, and the
// register route takes nothing but a live handle for the same provider.

const ENV = ['JWT_SECRET', 'NOT_SECURED', 'FRONTEND_URL', 'DATABASE_URL'];
// Read on the paths that make an account; cleared so a developer's shell
// cannot close registration or reach a real newsletter list.
const CLEARED = [
  'DISABLE_REGISTRATION',
  'RESEND_CONTACTS_API_KEY',
  'BEEHIIVE_API_KEY',
  'LISTMONK_API_KEY',
];
const saved = Object.fromEntries(
  [...ENV, ...CLEARED].map((k) => [k, process.env[k]]),
);

let AuthService: any;
let CreateOrgUserDto: any;
let LoginUserDto: any;
let ioRedis: any;

before(async () => {
  process.env.JWT_SECRET ||= 'provider-token-handle-spec-secret';
  process.env.DATABASE_URL ||= 'postgresql://spec:spec@127.0.0.1:1/spec';
  process.env.FRONTEND_URL = 'https://app.example.com';
  ({ AuthService } = await import('./auth.service.ts'));
  ({ CreateOrgUserDto } = await import(
    '@gitroom/nestjs-libraries/dtos/auth/create.org.user.dto'
  ));
  ({ LoginUserDto } = await import(
    '@gitroom/nestjs-libraries/dtos/auth/login.user.dto'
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

// An in-memory Redis for the handle, whether or not the shell has a
// REDIS_URL: these never reach a real one.
let store: Map<string, string>;
let ttls: Map<string, number>;
let reads: string[];
let originalRedis: Record<'get' | 'set' | 'del', any>;
beforeEach(() => {
  delete process.env.NOT_SECURED;
  for (const k of CLEARED) {
    delete process.env[k];
  }
  store = new Map();
  ttls = new Map();
  reads = [];
  originalRedis = { get: ioRedis.get, set: ioRedis.set, del: ioRedis.del };
  ioRedis.get = async (key: string) => {
    reads.push(key);
    return store.get(key) ?? null;
  };
  ioRedis.set = async (key: string, value: string, ex?: string, ttl?: number) => {
    store.set(key, value);
    if (ex === 'EX') {
      ttls.set(key, ttl!);
    }
    return 'OK';
  };
  ioRedis.del = async (key: string) => (store.delete(key) ? 1 : 0);
});

afterEach(() => {
  Object.assign(ioRedis, originalRedis);
});

// A token the provider would accept, for an identity nobody here has yet.
const PROVIDER_TOKEN = 'gho_provider-access-token';
const EXISTING_TOKEN = 'gho_existing-user-token';
// A token the provider no longer stands behind (a Farcaster signer that was
// revoked): it answers with an empty identity rather than none.
const REVOKED_TOKEN = 'signer-revoked';

// Where a handle lives in Redis: under its sha256, never the handle itself.
const keyOf = (provider: string, handle: string) =>
  `providerToken:${provider}:${createHash('sha256').update(handle).digest('hex')}`;

const existingUser = {
  id: 'user-existing',
  email: 'member@example.com',
  activated: true,
  providerName: 'GITHUB',
};

const makeService = (
  options: {
    createFails?: () => boolean;
    // An account whose provider id was stored empty, which a lookup by an
    // empty id would find.
    emptyIdAccount?: boolean;
  } = {},
) => {
  const seen: { getUser: string[]; created: any[]; linked: string[] } = {
    getUser: [],
    created: [],
    linked: [],
  };
  const users = {
    getUserByEmail: async () => null,
    getUserByEmailWithPassword: async () => null,
    getUserByEmailAnyProvider: async () => null,
    getUserByProvider: async (providerId: string) =>
      providerId === 'gh-existing' ||
      (options.emptyIdAccount && providerId === '')
        ? { ...existingUser }
        : null,
    getUserById: async (id: string) =>
      id === existingUser.id ? { ...existingUser } : null,
    linkIdentity: async (_userId: string, _provider: string, id: string) => {
      seen.linked.push(id);
    },
    ensureIdentity: async () => undefined,
    activateUser: async () => undefined,
    attachProviderId: async () => undefined,
  };
  const organizations = {
    addUserToOrg: async () => false,
    createOrgAndUser: async (body: any) => {
      if (options.createFails?.()) {
        throw new Error('Connection terminated');
      }
      seen.created.push(body);
      return {
        id: 'org-own',
        users: [
          {
            user: {
              id: 'user-new',
              email: body.email,
              activated: true,
              providerName: body.provider,
            },
          },
        ],
      };
    },
    getCount: async () => 1,
  };
  // The provider exchanges a code for a token, and reads an identity off
  // any token it is given, the way a provider's userinfo endpoint does.
  const providers = {
    getProvider: () => ({
      getToken: async (code: string) =>
        code === 'code-existing'
          ? EXISTING_TOKEN
          : code === 'code-empty'
          ? ''
          : code === 'code-revoked'
          ? REVOKED_TOKEN
          : PROVIDER_TOKEN,
      getUser: async (token: string) => {
        seen.getUser.push(token);
        if (token === EXISTING_TOKEN) {
          return { id: 'gh-existing', email: existingUser.email };
        }
        // Farcaster answers a signer that is not approved with an empty
        // identity rather than none.
        if (!token || token === REVOKED_TOKEN) {
          return { id: '', email: '' };
        }
        return { id: 'gh-new', email: 'new.person@example.com' };
      },
    }),
  };
  const service = new AuthService(
    users,
    organizations,
    {},
    {
      sendEmail: async () => undefined,
      sendEmailSync: async () => undefined,
      hasProvider: () => true,
    },
    providers,
    {},
    { challenge: async () => ({ allow: true }) },
  );
  return { service, seen };
};

// What `/auth/oauth/:provider/exists` answers for a new account.
const exists = (service: any, provider: string, code = 'code-new') =>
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

// What the company form posts to `/auth/register`.
const register = (service: any, provider: string, providerToken: string) =>
  service.routeAuth(
    provider,
    Object.assign(new CreateOrgUserDto(), {
      provider,
      providerToken,
      company: 'Acme',
    }),
    '203.0.113.7',
    'spec',
    false,
  );

describe('the provider token behind the company form', () => {
  it('reaches the client as a handle, never as the token', async () => {
    const { service } = makeService();
    const { token: handle } = await exists(service, 'GITHUB');

    assert.notEqual(handle, PROVIDER_TOKEN);
    assert.match(handle, /^[A-Za-z0-9]{64}$/);
    assert.equal(store.get(keyOf('GITHUB', handle)), PROVIDER_TOKEN);
    assert.equal(ttls.get(keyOf('GITHUB', handle)), 3600);
  });

  it('keeps only its sha256 in Redis, never the handle itself', async () => {
    const { service } = makeService();
    const { token: handle } = await exists(service, 'GITHUB');

    assert.equal(store.size, 1);
    const [key] = [...store.keys()];
    assert.equal(key, keyOf('GITHUB', handle));
    assert.equal(key.includes(handle), false);
  });

  it('keys the handle on the upper-cased provider', async () => {
    const { service } = makeService();
    const { token: handle } = await exists(service, 'github');
    assert.equal(store.get(keyOf('GITHUB', handle)), PROVIDER_TOKEN);
  });

  it('refuses a provider token the client brings itself', async () => {
    const { service, seen } = makeService();
    await assert.rejects(register(service, 'GITHUB', PROVIDER_TOKEN), {
      message: 'Invalid provider token',
    });
    assert.deepEqual(seen.getUser, []);
    assert.deepEqual(seen.created, []);
    // Not the shape of a handle, so it is not even looked up.
    assert.deepEqual(reads, []);
  });

  it('registers once with a handle the server issued', async () => {
    const { service, seen } = makeService();
    const { token: handle } = await exists(service, 'GITHUB');
    seen.getUser.length = 0;

    const result = await register(service, 'GITHUB', handle);

    assert.ok(result.jwt);
    assert.deepEqual(seen.getUser, [PROVIDER_TOKEN]);
    assert.equal(seen.created.length, 1);
    assert.equal(seen.created[0].providerId, 'gh-new');
    assert.equal(store.has(keyOf('GITHUB', handle)), false);
  });

  it('refuses the same handle a second time', async () => {
    const { service, seen } = makeService();
    const { token: handle } = await exists(service, 'GITHUB');
    await register(service, 'GITHUB', handle);

    await assert.rejects(register(service, 'GITHUB', handle), {
      message: 'Invalid provider token',
    });
    assert.equal(seen.created.length, 1);
  });

  it('refuses a handle issued for another provider', async () => {
    const { service, seen } = makeService();
    const { token: handle } = await exists(service, 'GITHUB');
    seen.getUser.length = 0;

    await assert.rejects(register(service, 'GENERIC', handle), {
      message: 'Invalid provider token',
    });
    assert.deepEqual(seen.getUser, []);
    // Still good for the provider it was issued for.
    assert.ok((await register(service, 'GITHUB', handle)).jwt);
  });

  it('refuses a handle that was never issued, or none at all', async () => {
    const { service } = makeService();
    for (const handle of ['A'.repeat(64), '', undefined as any]) {
      await assert.rejects(register(service, 'GITHUB', handle), {
        message: 'Invalid provider token',
      });
    }
  });

  it('keeps the handle when the registration fails on the way, so the form can be sent again', async () => {
    let fail = true;
    const { service, seen } = makeService({ createFails: () => fail });
    const { token: handle } = await exists(service, 'GITHUB');

    await assert.rejects(register(service, 'GITHUB', handle), {
      message: 'Connection terminated',
    });
    assert.equal(store.has(keyOf('GITHUB', handle)), true);

    fail = false;
    assert.ok((await register(service, 'GITHUB', handle)).jwt);
    assert.equal(seen.created.length, 1);
    assert.equal(store.has(keyOf('GITHUB', handle)), false);
  });

  it('spends the handle when it signs in an account that exists by then', async () => {
    const { service, seen } = makeService();
    // Issued as for a new account, then the account turns up before the form
    // is sent (another tab finished first).
    const handle = 'B'.repeat(64);
    store.set(keyOf('GITHUB', handle), EXISTING_TOKEN);

    assert.ok((await register(service, 'GITHUB', handle)).jwt);
    assert.deepEqual(seen.created, []);
    assert.equal(store.has(keyOf('GITHUB', handle)), false);
    await assert.rejects(register(service, 'GITHUB', handle), {
      message: 'Invalid provider token',
    });
  });

  it('signs an existing account in on the exists answer, with no handle', async () => {
    const { service } = makeService();
    const result = await exists(service, 'GITHUB', 'code-existing');
    assert.ok(result.jwt);
    assert.equal(result.token, undefined);
    assert.equal(store.size, 0);
  });

  it('issues no handle for an empty token', async () => {
    const { service } = makeService();
    await assert.rejects(exists(service, 'FARCASTER', 'code-empty'), {
      message: 'Invalid user',
    });
    assert.equal(store.size, 0);
  });
});

// Farcaster and the wallet answer a refusal with `{ id: '', email: '' }`.
// An empty id names nobody, so it must not reach a lookup that could find an
// account by it, link it, or open an account with it.
describe('an empty provider identity', () => {
  it('signs nobody in on the exists answer', async () => {
    const { service, seen } = makeService({ emptyIdAccount: true });
    await assert.rejects(exists(service, 'FARCASTER', 'code-revoked'), {
      message: 'Invalid user',
    });
    assert.deepEqual(seen.created, []);
    assert.equal(store.size, 0);
  });

  it('is not linked to the signed-in account', async () => {
    const { service, seen } = makeService();
    const nonce = 'n'.repeat(16);
    const state = `link-${nonce}`;
    await assert.rejects(
      service.checkExists(
        'FARCASTER',
        'code-revoked',
        undefined,
        state,
        state,
        '203.0.113.7',
        'spec',
        service.oauthLinkTicket(existingUser.id, nonce),
        false,
      ),
      { message: 'Invalid user' },
    );
    assert.deepEqual(seen.linked, []);
  });

  it('signs nobody in from the company form, and opens no account', async () => {
    for (const emptyIdAccount of [true, false]) {
      const { service, seen } = makeService({ emptyIdAccount });
      // Issued while the signer was approved, revoked before the form is sent.
      // Stored where the service looks, whatever the key's shape.
      const handle = 'D'.repeat(64);
      store.set(service.providerTokenKey('FARCASTER', handle), REVOKED_TOKEN);

      await assert.rejects(register(service, 'FARCASTER', handle), {
        message: 'Invalid provider token',
      });
      assert.deepEqual(seen.created, []);
    }
  });
});

// Nothing of ours sends these: the login form is password-only, and Google
// and Apple finish on the exists answer.
describe('provider combinations no client of ours sends', () => {
  it('refuses a provider on the login route, even with a live handle', async () => {
    const { service, seen } = makeService();
    const { token: handle } = await exists(service, 'GITHUB');
    seen.getUser.length = 0;

    await assert.rejects(
      service.routeAuth(
        'GITHUB',
        Object.assign(new LoginUserDto(), {
          provider: 'GITHUB',
          providerToken: handle,
          email: 'new.person@example.com',
        }),
        '203.0.113.7',
        'spec',
        false,
      ),
      { message: 'Invalid provider token' },
    );
    assert.deepEqual(seen.getUser, []);
    assert.equal(store.has(keyOf('GITHUB', handle)), true);
  });

  for (const provider of ['GOOGLE', 'APPLE']) {
    it(`refuses ${provider} on the register route`, async () => {
      const { service, seen } = makeService();
      const handle = 'C'.repeat(64);
      store.set(keyOf(provider, handle), PROVIDER_TOKEN);

      await assert.rejects(register(service, provider, handle), {
        message: 'Invalid provider token',
      });
      assert.deepEqual(seen.getUser, []);
      assert.deepEqual(seen.created, []);
    });
  }

  it('issues no handle to Google without an address', async () => {
    const { service } = makeService();
    const original = service['_providerManager'].getProvider;
    service['_providerManager'].getProvider = () => ({
      ...original(),
      getUser: async () => ({ id: 'google-new', email: '' }),
    });

    await assert.rejects(exists(service, 'GOOGLE'), {
      message: 'Invalid user',
    });
    assert.equal(store.size, 0);
  });
});

// The web flow carries a state nonce that must match its cookie; only the
// mobile flow (a redirect_uri, no cookies) and NOT_SECURED=true go without.
describe('the web sign-in state', () => {
  const withState = (service: any, state: string, cookie?: string) =>
    service.checkExists(
      'GITHUB',
      'code-existing',
      undefined,
      state,
      cookie,
      '203.0.113.7',
      'spec',
      undefined,
      false,
    );

  for (const notSecured of [undefined, 'false', '0']) {
    it(`is checked with NOT_SECURED=${notSecured ?? '(unset)'}`, async () => {
      if (notSecured !== undefined) process.env.NOT_SECURED = notSecured;
      const { service } = makeService();
      await assert.rejects(withState(service, 'login-abc', 'login-other'), {
        message: 'Invalid state',
      });
      await assert.rejects(withState(service, 'login-abc'), {
        message: 'Invalid state',
      });
    });
  }

  it('is not checked with NOT_SECURED=true', async () => {
    process.env.NOT_SECURED = 'true';
    const { service } = makeService();
    assert.ok((await withState(service, 'login-abc', 'login-other')).jwt);
  });
});
