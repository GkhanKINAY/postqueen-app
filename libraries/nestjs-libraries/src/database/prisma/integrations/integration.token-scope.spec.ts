import 'reflect-metadata';
import assert from 'node:assert/strict';
import * as nodeModule from 'node:module';
import { tmpdir } from 'node:os';
import { after, before, beforeEach, describe, it } from 'node:test';

// As in integration.pages.spec.ts: tsx follows tsconfig's mapping of
// `file-type` and `mime` to their declarations, so the code the repository
// imports is pointed at the packages' own entries. On a Node without
// registerHooks the spec is skipped rather than failed.
const entries: Record<string, string> = {
  'file-type': '../../../../../../node_modules/file-type/source/index.js',
  mime: '../../../../../../node_modules/mime/dist/src/index.js',
};
const canLoad = typeof nodeModule.registerHooks === 'function';
if (canLoad) {
  nodeModule.registerHooks({
    resolve: (specifier, context, next) =>
      entries[specifier]
        ? {
            url: new URL(entries[specifier], import.meta.url).href,
            shortCircuit: true,
          }
        : next(specifier, context),
  });
}

let IntegrationRepository: any;
let IntegrationService: any;
// The repository builds its storage when constructed: keep it the local one.
const KEYS = ['STORAGE_PROVIDER', 'UPLOAD_DIRECTORY'];
const saved = Object.fromEntries(KEYS.map((key) => [key, process.env[key]]));
before(async () => {
  process.env.STORAGE_PROVIDER = 'local';
  process.env.UPLOAD_DIRECTORY = tmpdir();
  if (canLoad) {
    ({ IntegrationRepository } = await import('./integration.repository.ts'));
    ({ IntegrationService } = await import('./integration.service.ts'));
  }
});
after(() => {
  for (const key of KEYS) {
    if (saved[key] === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = saved[key];
    }
  }
});

// The channel table in memory, over the Prisma calls the repository makes:
// enough to run a connect, a renewal and a page pick end to end, including
// the unique (organizationId, internalId) the database enforces.
type Row = Record<string, any>;
let rows: Row[];
let ids: number;
// The integrations whose posts were soft-deleted.
let postsRemoved: string[];

const matches = (row: Row, where: Row = {}): boolean =>
  Object.entries(where).every(([field, rule]) => {
    if (rule === undefined) {
      return true;
    }
    if (field === 'NOT') {
      return (Array.isArray(rule) ? rule : [rule]).every(
        (part: Row) => !matches(row, part)
      );
    }
    if (field === 'OR') {
      return rule.some((part: Row) => matches(row, part));
    }
    if (field === 'organizationId_internalId') {
      return (
        row.organizationId === rule.organizationId &&
        row.internalId === rule.internalId
      );
    }
    const value = row[field] ?? null;
    if (rule !== null && typeof rule === 'object' && !(rule instanceof Date)) {
      return (
        (!('not' in rule) || value !== rule.not) &&
        (!('in' in rule) || rule.in.includes(value))
      );
    }
    return value === rule;
  });

const pick = (row: Row, select?: Row) =>
  select
    ? Object.fromEntries(
        Object.keys(select)
          .filter((key) => select[key])
          .map((key) => [key, row[key] ?? null])
      )
    : { ...row };

const write = (row: Row, data: Row) => {
  const next = { ...row };
  for (const [key, value] of Object.entries(data)) {
    if (value !== undefined) {
      next[key] = value;
    }
  }
  if (
    rows.some(
      (other) =>
        other !== row &&
        other.organizationId === next.organizationId &&
        other.internalId === next.internalId
    )
  ) {
    throw new Error('Unique constraint failed on (organizationId, internalId)');
  }
  return Object.assign(row, next);
};

const create = (data: Row) => {
  const row: Row = { id: `row-${++ids}`, deletedAt: null };
  rows.push(row);
  try {
    return write(row, data);
  } catch (err) {
    rows.splice(rows.indexOf(row), 1);
    throw err;
  }
};

const integration = {
  findUnique: async ({ where, select }: Row) => {
    const row = rows.find((r) => matches(r, where));
    return row ? pick(row, select) : null;
  },
  findFirst: async ({ where, select }: Row) => {
    const row = rows.find((r) => matches(r, where));
    return row ? pick(row, select) : null;
  },
  findMany: async ({ where, select }: Row) =>
    rows.filter((r) => matches(r, where)).map((r) => pick(r, select)),
  update: async ({ where, data, select }: Row) => {
    const row = rows.find((r) => matches(r, where));
    if (!row) {
      throw new Error('Record to update not found');
    }
    return pick(write(row, data), select);
  },
  updateMany: async ({ where, data }: Row) => {
    const hit = rows.filter((r) => matches(r, where));
    hit.forEach((row) => write(row, data));
    return { count: hit.length };
  },
  create: async ({ data, select }: Row) => pick(create(data), select),
  upsert: async ({ where, create: created, update }: Row) => {
    const row = rows.find((r) => matches(r, where));
    return { ...(row ? write(row, update) : create(created)) };
  },
};

const repository = () =>
  new IntegrationRepository(
    { model: { integration } },
    {
      model: {
        post: {
          updateMany: async ({ where }: Row) => {
            postsRemoved.push(where.integrationId);
            return { count: 0 };
          },
        },
      },
    },
    {},
    {},
    {},
    {},
    {},
    {},
    {},
    {}
  );

const channel = (fields: Row) =>
  create({
    type: 'social',
    name: 'Channel',
    inBetweenSteps: false,
    refreshNeeded: false,
    platformUserId: null,
    ...fields,
  });

const byId = (id: string) => rows.find((row) => row.id === id)!;

// createOrUpdateIntegration's positional arguments after the token.
const renewal = (
  org: string,
  internalId: string,
  provider: string,
  token: string,
  expectedRootInternalId: string | null,
  oneTimeToken = true
) =>
  repository().createOrUpdateIntegration(
    undefined,
    oneTimeToken,
    org,
    'Channel',
    undefined,
    'social',
    internalId,
    provider,
    token,
    `${token}-refresh`,
    3600,
    undefined,
    false,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    expectedRootInternalId
  );

const connect = (
  org: string,
  internalId: string,
  provider: string,
  token: string,
  options: {
    oneTimeToken?: boolean;
    refreshToken?: string;
    rootInternalId?: string;
  } = {}
) =>
  repository().createOrUpdateIntegration(
    undefined,
    options.oneTimeToken ?? false,
    org,
    'Channel',
    undefined,
    'social',
    internalId,
    provider,
    token,
    options.refreshToken ?? '',
    3600,
    'someone',
    false,
    undefined,
    undefined,
    undefined,
    undefined,
    options.rootInternalId
  );

beforeEach(() => {
  rows = [];
  ids = 0;
  postsRemoved = [];
});

describe('the token copy of a oneTimeToken login', { skip: !canLoad }, () => {
  it("renews the login's channels of the same provider, and no other provider's channel with that id", async () => {
    const own = channel({
      organizationId: 'org-a',
      providerIdentifier: 'linkedin',
      internalId: 'member-1',
      rootInternalId: 'member-1',
      token: 'a-old',
    });
    const sameLogin = channel({
      organizationId: 'org-c',
      providerIdentifier: 'linkedin',
      internalId: 'member-1',
      rootInternalId: 'member-1',
      token: 'c-old',
    });
    const otherProvider = channel({
      organizationId: 'org-b',
      providerIdentifier: 'mastodon-custom',
      internalId: 'member-1',
      rootInternalId: 'member-1',
      token: 'b-own',
      refreshToken: 'b-own-refresh',
    });

    await renewal('org-a', 'member-1', 'linkedin', 'fresh', 'member-1');

    assert.equal(byId(own.id).token, 'fresh');
    assert.equal(byId(sameLogin.id).token, 'fresh');
    assert.equal(byId(otherProvider.id).token, 'b-own');
    assert.equal(byId(otherProvider.id).refreshToken, 'b-own-refresh');
  });

  it("copies a connect's tokens to no other provider's channel either", async () => {
    const otherProvider = channel({
      organizationId: 'org-b',
      providerIdentifier: 'wordpress',
      internalId: 'member-2',
      rootInternalId: 'member-2',
      token: 'b-own',
    });

    await connect('org-a', 'member-2', 'linkedin', 'fresh', {
      oneTimeToken: true,
      refreshToken: 'fresh-refresh',
      rootInternalId: 'member-2',
    });

    assert.equal(byId(otherProvider.id).token, 'b-own');
  });

  it('copies nothing from a channel without a root', async () => {
    channel({
      organizationId: 'org-a',
      providerIdentifier: 'linkedin',
      internalId: 'member-3',
      rootInternalId: null,
      token: 'a-old',
    });
    const usesItAsRoot = channel({
      organizationId: 'org-b',
      providerIdentifier: 'linkedin',
      internalId: 'member-3',
      rootInternalId: 'member-3',
      token: 'b-own',
    });

    await renewal('org-a', 'member-3', 'linkedin', 'fresh', null);

    assert.equal(byId(usesItAsRoot.id).token, 'b-own');
  });

  it('copies nothing to a deleted channel of the login', async () => {
    channel({
      organizationId: 'org-a',
      providerIdentifier: 'linkedin',
      internalId: 'member-4',
      rootInternalId: 'member-4',
      token: 'a-old',
    });
    const removed = channel({
      organizationId: 'org-b',
      providerIdentifier: 'linkedin',
      internalId: 'member-4',
      rootInternalId: 'member-4',
      token: 'gone',
      deletedAt: new Date('2026-11-01T00:00:00Z'),
    });

    await renewal('org-a', 'member-4', 'linkedin', 'fresh', 'member-4');

    assert.equal(byId(removed.id).token, 'gone');
  });
});

describe('a token renewal', { skip: !canLoad }, () => {
  it('is dropped when a reconnect moved the channel to another login in between', async () => {
    const moved = channel({
      organizationId: 'org-a',
      providerIdentifier: 'linkedin-page',
      internalId: '1001',
      rootInternalId: 'linkedin-page_member-new',
      token: 'new-login',
    });
    const previousLogin = channel({
      organizationId: 'org-b',
      providerIdentifier: 'linkedin-page',
      internalId: '1002',
      rootInternalId: 'linkedin-page_member-old',
      token: 'old-login',
    });

    await renewal(
      'org-a',
      '1001',
      'linkedin-page',
      'stale',
      'linkedin-page_member-old'
    );

    assert.equal(byId(moved.id).token, 'new-login');
    assert.equal(byId(previousLogin.id).token, 'old-login');
  });

  it('never brings a deleted channel back', async () => {
    const removed = channel({
      organizationId: 'org-a',
      providerIdentifier: 'linkedin',
      internalId: 'member-5',
      rootInternalId: 'member-5',
      token: 'gone',
      deletedAt: new Date('2026-11-01T00:00:00Z'),
    });

    await renewal('org-a', 'member-5', 'linkedin', 'fresh', 'member-5');

    assert.equal(byId(removed.id).token, 'gone');
    assert.ok(byId(removed.id).deletedAt);
  });
});

describe('a connect', { skip: !canLoad }, () => {
  it("that lands on another provider's channel starts from its own root, without that login's refresh token or person", async () => {
    const replaced = channel({
      organizationId: 'org-a',
      providerIdentifier: 'linkedin',
      internalId: 'shared-id',
      rootInternalId: 'member-9',
      token: 'li-token',
      refreshToken: 'li-refresh',
      platformUserId: 'member-9',
    });

    await connect('org-a', 'shared-id', 'mastodon-custom', 'm-token');

    const row = byId(replaced.id);
    assert.equal(row.providerIdentifier, 'mastodon-custom');
    assert.equal(row.rootInternalId, 'shared-id');
    assert.equal(row.refreshToken, '');
    assert.equal(row.platformUserId, null);
  });

  it('moves a reconnected channel to the login that reconnected it, and drops the previous refresh token', async () => {
    const page = channel({
      organizationId: 'org-a',
      providerIdentifier: 'linkedin-page',
      internalId: '2001',
      // Older rows hold the page id as their root.
      rootInternalId: '2001',
      token: 'old',
      refreshToken: 'old-refresh',
    });
    const otherOrgSamePage = channel({
      organizationId: 'org-b',
      providerIdentifier: 'linkedin-page',
      internalId: '2001',
      rootInternalId: '2001',
      token: 'b-own',
    });

    await connect('org-a', '2001', 'linkedin-page', 'fresh', {
      oneTimeToken: true,
      rootInternalId: 'linkedin-page_member-2',
    });

    assert.equal(byId(page.id).rootInternalId, 'linkedin-page_member-2');
    assert.equal(byId(page.id).refreshToken, '');
    assert.equal(byId(otherOrgSamePage.id).token, 'b-own');
  });

  it('keeps a stored refresh token over an empty one on the same login', async () => {
    const own = channel({
      organizationId: 'org-a',
      providerIdentifier: 'youtube',
      internalId: 'UC-1',
      rootInternalId: 'google-1',
      token: 'old',
      refreshToken: 'kept',
    });

    await connect('org-a', 'UC-1', 'youtube', 'fresh');

    assert.equal(byId(own.id).refreshToken, 'kept');
    assert.equal(byId(own.id).rootInternalId, 'google-1');
  });
});

describe('a page pick', { skip: !canLoad }, () => {
  const params = {
    internalId: 'page-1',
    organizationId: 'org-a',
    name: 'Brand',
    inBetweenSteps: false,
    token: 'page-token',
  };

  it("never hands the page's token to another provider's channel with the page's id", async () => {
    const picked = channel({
      organizationId: 'org-a',
      providerIdentifier: 'facebook',
      internalId: 'user-1',
      rootInternalId: 'user-1',
      inBetweenSteps: true,
      token: 'user-token',
    });
    const otherProvider = channel({
      organizationId: 'org-a',
      providerIdentifier: 'mastodon-custom',
      internalId: 'page-1',
      rootInternalId: 'page-1',
      token: 'theirs',
    });

    await assert.rejects(
      repository().updateIntegration(picked.id, { ...params }, {
        providerIdentifier: 'facebook',
        internalId: 'user-1',
      })
    );

    assert.equal(byId(otherProvider.id).token, 'theirs');
    assert.equal(byId(otherProvider.id).deletedAt, null);
  });

  it('takes over an earlier channel of the same provider with that page', async () => {
    const picked = channel({
      organizationId: 'org-a',
      providerIdentifier: 'facebook',
      internalId: 'user-1',
      rootInternalId: 'user-1',
      inBetweenSteps: true,
      token: 'user-token',
    });
    const earlier = channel({
      organizationId: 'org-a',
      providerIdentifier: 'facebook',
      internalId: 'page-1',
      rootInternalId: 'user-0',
      token: 'old-page-token',
    });

    const result = await repository().updateIntegration(
      picked.id,
      { ...params },
      { providerIdentifier: 'facebook', internalId: 'user-1' }
    );

    assert.deepEqual(result, { id: earlier.id });
    assert.equal(byId(earlier.id).token, 'page-token');
    assert.ok(byId(picked.id).deletedAt);
    assert.deepEqual(postsRemoved, [picked.id]);
  });

  it('writes nothing to a channel removed while its page was looked up', async () => {
    const picked = channel({
      organizationId: 'org-a',
      providerIdentifier: 'facebook',
      internalId: 'user-1',
      rootInternalId: 'user-1',
      inBetweenSteps: true,
      token: 'user-token',
      deletedAt: new Date('2026-11-25T00:00:00Z'),
    });

    const result = await repository().updateIntegration(
      picked.id,
      { ...params },
      { providerIdentifier: 'facebook', internalId: 'user-1' }
    );

    assert.equal(result, null);
    assert.ok(byId(picked.id).deletedAt);
    assert.equal(byId(picked.id).token, 'user-token');
  });

  it('keeps the posts of a channel put back between steps that picks its own page again', async () => {
    const picked = channel({
      organizationId: 'org-a',
      providerIdentifier: 'facebook',
      internalId: 'page-1',
      rootInternalId: 'user-1',
      inBetweenSteps: true,
      token: 'old-page-token',
    });

    const result = await repository().updateIntegration(
      picked.id,
      { ...params },
      { providerIdentifier: 'facebook', internalId: 'page-1' }
    );

    assert.deepEqual(result, { id: picked.id });
    assert.equal(byId(picked.id).token, 'page-token');
    assert.equal(byId(picked.id).deletedAt, null);
    assert.deepEqual(postsRemoved, []);
  });

  // A renewal writes inBetweenSteps: false, also over a channel that never
  // picked its page, which then still holds the login's id.
  it('saves the page of a channel a renewal turned the flag off for', async () => {
    const picked = channel({
      organizationId: 'org-a',
      providerIdentifier: 'facebook',
      internalId: 'user-1',
      rootInternalId: 'user-1',
      inBetweenSteps: false,
      token: 'user-token',
    });

    const result = await repository().updateIntegration(
      picked.id,
      { ...params },
      {
        providerIdentifier: 'facebook',
        internalId: 'user-1',
        inBetweenSteps: false,
      }
    );

    assert.deepEqual(result, { id: picked.id });
    assert.equal(byId(picked.id).internalId, 'page-1');
    assert.equal(byId(picked.id).token, 'page-token');
  });

  it('writes nothing to a channel that got its page while this one was looked up', async () => {
    const picked = channel({
      organizationId: 'org-a',
      providerIdentifier: 'facebook',
      // read while it still held user-1; another tab picked page-0 since
      internalId: 'page-0',
      rootInternalId: 'user-1',
      inBetweenSteps: false,
      token: 'page-0-token',
    });

    for (const read of ['user-1', 'page-0']) {
      const result = await repository().updateIntegration(
        picked.id,
        { ...params },
        { providerIdentifier: 'facebook', internalId: read, inBetweenSteps: false }
      );

      assert.equal(result, null, `read as ${read}`);
      assert.equal(byId(picked.id).internalId, 'page-0');
      assert.equal(byId(picked.id).token, 'page-0-token');
    }
  });

  // A page whose id is the login's (a Tumblr primary blog) finishes the
  // channel without changing its id.
  it('writes nothing to a channel read as flagged that was finished meanwhile under the same id', async () => {
    const picked = channel({
      organizationId: 'org-a',
      providerIdentifier: 'tumblr',
      internalId: 'blog-1',
      rootInternalId: 'blog-1',
      inBetweenSteps: false,
      token: 'finished-token',
    });

    const result = await repository().updateIntegration(
      picked.id,
      { ...params },
      { providerIdentifier: 'tumblr', internalId: 'blog-1', inBetweenSteps: true }
    );

    assert.equal(result, null);
    assert.equal(byId(picked.id).internalId, 'blog-1');
    assert.equal(byId(picked.id).token, 'finished-token');
  });

  it('writes nothing when the channel became another one while its page was looked up', async () => {
    const picked = channel({
      organizationId: 'org-a',
      providerIdentifier: 'facebook',
      // read as user-1, a reconnect changed it since
      internalId: 'user-2',
      rootInternalId: 'user-2',
      inBetweenSteps: true,
      token: 'user-2-token',
    });

    const result = await repository().updateIntegration(
      picked.id,
      { ...params },
      { providerIdentifier: 'facebook', internalId: 'user-1' }
    );

    assert.equal(result, null);
    assert.equal(byId(picked.id).token, 'user-2-token');
    assert.equal(byId(picked.id).internalId, 'user-2');
  });

  it('keeps the stored picture when the page picture cannot be stored', async () => {
    const stored = 'https://uploads.test/own/avatar.png';
    const picked = channel({
      organizationId: 'org-a',
      providerIdentifier: 'facebook',
      internalId: 'user-1',
      rootInternalId: 'user-1',
      inBetweenSteps: true,
      token: 'user-token',
      picture: stored,
    });
    const removed: string[] = [];
    const repo = repository();
    repo.storage = {
      uploadSimple: async () => {
        throw new Error('refused by the storage');
      },
      isOwnFile: (url: string) => url === stored,
      removeFile: async (url: string) => {
        removed.push(url);
      },
    };
    repo._media = { model: { media: { findFirst: async () => null } } };

    const result = await repo.updateIntegration(
      picked.id,
      { ...params, picture: 'https://cdn.platform.test/page.jpg?expires=1' },
      { providerIdentifier: 'facebook', internalId: 'user-1' }
    );

    // The save goes through, with the picture the channel had: the
    // platform's address expires, and the stored copy is not removed for it.
    assert.deepEqual(result, { id: picked.id });
    assert.equal(byId(picked.id).token, 'page-token');
    assert.equal(byId(picked.id).picture, stored);
    assert.deepEqual(removed, []);
  });

  it("does not turn another provider's channel into an extra page", async () => {
    const otherProvider = channel({
      organizationId: 'org-a',
      providerIdentifier: 'mastodon-custom',
      internalId: 'page-2',
      rootInternalId: 'page-2',
      token: 'theirs',
    });
    const template = {
      id: 'tpl',
      organizationId: 'org-a',
      providerIdentifier: 'facebook',
      type: 'social',
      internalId: 'page-1',
      rootInternalId: 'user-1',
      token: 'user-token',
      refreshToken: 'user-refresh',
      tokenExpiration: null,
      platformUserId: null,
    };

    await assert.rejects(
      repository().createExtraProviderPage(template, {
        name: 'Second',
        internalId: 'page-2',
        token: 'page-2-token',
      })
    );

    assert.equal(byId(otherProvider.id).token, 'theirs');
    assert.equal(byId(otherProvider.id).providerIdentifier, 'mastodon-custom');
  });
});

describe('a page pick over a channel that is switched off', { skip: !canLoad }, () => {
  const params = {
    internalId: 'page-1',
    organizationId: 'org-a',
    name: 'Brand',
    inBetweenSteps: false,
    token: 'page-token',
  };
  const login = () =>
    channel({
      organizationId: 'org-a',
      providerIdentifier: 'facebook',
      internalId: 'user-1',
      rootInternalId: 'user-1',
      inBetweenSteps: true,
      token: 'user-token',
    });
  const downgrade = new Date('2026-11-01T00:00:00Z');
  const earlierPage = (internalId: string, autoDisabledAt: Date | null) =>
    channel({
      organizationId: 'org-a',
      providerIdentifier: 'facebook',
      internalId,
      rootInternalId: 'user-0',
      token: 'old-page-token',
      disabled: true,
      autoDisabledAt,
    });
  const template = {
    id: 'tpl',
    organizationId: 'org-a',
    providerIdentifier: 'facebook',
    type: 'social',
    internalId: 'page-1',
    rootInternalId: 'user-1',
    token: 'user-token',
    refreshToken: 'user-refresh',
    tokenExpiration: null,
    platformUserId: null,
  };
  const read = { providerIdentifier: 'facebook', internalId: 'user-1' };

  it('keeps one a downgrade switched off, off, unless it may be switched on', async () => {
    for (const mayEnable of [false, true]) {
      const earlier = earlierPage('page-1', downgrade);
      await repository().updateIntegration(
        login().id,
        { ...params },
        read,
        mayEnable
      );
      assert.equal(byId(earlier.id).token, 'page-token');
      assert.equal(byId(earlier.id).disabled, !mayEnable);
      assert.deepEqual(
        byId(earlier.id).autoDisabledAt,
        mayEnable ? null : downgrade
      );
      rows.length = 0;
    }
  });

  it('keeps one switched off by hand, off', async () => {
    const earlier = earlierPage('page-1', null);
    await repository().updateIntegration(login().id, { ...params }, read, true);
    assert.equal(byId(earlier.id).token, 'page-token');
    assert.equal(byId(earlier.id).disabled, true);
  });

  it('keeps a channel put back between steps that was switched off, off, when it picks its own page', async () => {
    const picked = channel({
      organizationId: 'org-a',
      providerIdentifier: 'facebook',
      internalId: 'page-1',
      rootInternalId: 'user-1',
      inBetweenSteps: true,
      token: 'old-page-token',
      disabled: true,
      autoDisabledAt: null,
    });
    await repository().updateIntegration(
      picked.id,
      { ...params },
      { providerIdentifier: 'facebook', internalId: 'page-1' }
    );
    assert.equal(byId(picked.id).token, 'page-token');
    assert.equal(byId(picked.id).disabled, true);
  });

  it('does the same for an extra page', async () => {
    for (const [autoDisabledAt, mayEnable, off] of [
      [downgrade, false, true],
      [downgrade, true, false],
      [null, true, true],
    ] as const) {
      const earlier = earlierPage('page-2', autoDisabledAt);
      await repository().createExtraProviderPage(
        template,
        { name: 'Second', internalId: 'page-2', token: 'page-2-token' },
        mayEnable
      );
      assert.equal(byId(earlier.id).token, 'page-2-token');
      assert.equal(byId(earlier.id).disabled, off, `${autoDisabledAt} ${mayEnable}`);
      rows.length = 0;
    }
  });

  it('still switches on a page that was on, and makes a new one on', async () => {
    const on = channel({
      organizationId: 'org-a',
      providerIdentifier: 'facebook',
      internalId: 'page-2',
      rootInternalId: 'user-0',
      token: 'old',
      disabled: false,
    });
    await repository().createExtraProviderPage(template, {
      name: 'Second',
      internalId: 'page-2',
      token: 'page-2-token',
    });
    const created = await repository().createExtraProviderPage(template, {
      name: 'Third',
      internalId: 'page-3',
      token: 'page-3-token',
    });
    assert.equal(byId(on.id).disabled, false);
    assert.equal(byId(created.id).disabled, false);
  });
});

describe('the hourly token renewal', { skip: !canLoad }, () => {
  const renewAll = async (channels: Row[], stored: Row[] = []) => {
    const writes: any[][] = [];
    const { LinkedinPageProvider } = await import(
      '../../../integrations/social/linkedin.page.provider.ts'
    );
    const service = new IntegrationService(
      {
        needsToBeRefreshed: async () => channels,
        getIntegrationById: async (org: string, id: string) =>
          stored.find(
            (row) => row.organizationId === org && row.id === id
          ) || null,
        createOrUpdateIntegration: async (...args: any[]) => {
          writes.push(args);
        },
      },
      {},
      {
        getSocialIntegration: () => ({
          oneTimeToken: true,
          isPageId: LinkedinPageProvider.prototype.isPageId,
          refreshToken: async () => ({
            accessToken: 'fresh',
            refreshToken: 'fresh-refresh',
            expiresIn: 3600,
          }),
        }),
      },
      {},
      {},
      {},
      {}
    );
    await service.refreshTokens();
    return writes.map((args) => ({
      oneTimeToken: args[1],
      expectedRoot: args[18],
    }));
  };

  it('shares tokens only by a root that names the login, and stores them only under the root read', async () => {
    const page = {
      organizationId: 'org-a',
      providerIdentifier: 'linkedin-page',
      name: 'Brand',
      refreshToken: 'old',
    };

    assert.deepEqual(
      await renewAll([
        { ...page, internalId: '3001', rootInternalId: 'linkedin-page_m1' },
        // Older rows hold the page id as their root.
        { ...page, internalId: '3002', rootInternalId: '3002' },
      ]),
      [
        { oneTimeToken: true, expectedRoot: 'linkedin-page_m1' },
        { oneTimeToken: false, expectedRoot: '3002' },
      ]
    );
  });

  it('reads the root again for a row without it, and skips one that is gone', async () => {
    const page = {
      organizationId: 'org-a',
      providerIdentifier: 'linkedin-page',
      name: 'Brand',
      refreshToken: 'old',
    };

    assert.deepEqual(
      await renewAll(
        [
          { ...page, id: 'kept', internalId: '3003' },
          { ...page, id: 'gone', internalId: '3004' },
        ],
        [{ id: 'kept', organizationId: 'org-a', rootInternalId: '3003' }]
      ),
      [{ oneTimeToken: false, expectedRoot: '3003' }]
    );
  });
});

// A renewal the platform refuses: another flow may have stored new tokens
// meanwhile, and otherwise the person is told once, by whichever attempt
// turns the flag on.
describe('the hourly token renewal, refused', { skip: !canLoad }, () => {
  const refuseAll = async (renewedElsewhere: string[], claims: boolean[]) => {
    const log: string[] = [];
    const channel = (id: string) => ({
      id,
      organizationId: 'org-a',
      internalId: `internal-${id}`,
      rootInternalId: `internal-${id}`,
      providerIdentifier: 'tiktok',
      name: id,
      refreshToken: 'old',
    });
    const service = new IntegrationService(
      {
        needsToBeRefreshed: async () => [channel('renewed'), channel('revoked')],
        refreshNeeded: async (_: string, id: string) => {
          log.push(`flag ${id}`);
          return claims.shift() ?? false;
        },
        createOrUpdateIntegration: async () => {
          log.push('write');
        },
      },
      {},
      {
        getSocialIntegration: () => ({
          refreshToken: async () => {
            throw new Error('invalid_grant');
          },
        }),
      },
      {},
      {
        renewedMeanwhile: async (integration: Row) =>
          renewedElsewhere.includes(integration.id)
            ? { accessToken: 'stored', refreshToken: 'stored-refresh' }
            : false,
      },
      {},
      {},
      {}
    );
    service.informAboutRefreshError = async (_: string, integration: Row) => {
      log.push(`notify ${integration.id}`);
    };
    await service.refreshTokens();
    return log;
  };

  it('leaves a channel another flow renewed meanwhile alone', async () => {
    assert.deepEqual(await refuseAll(['renewed'], [true]), [
      'flag revoked',
      'notify revoked',
    ]);
  });

  it('tells the person once, on the run that flags the channel', async () => {
    assert.deepEqual(await refuseAll([], [false, false]), [
      'flag renewed',
      'flag revoked',
    ]);
  });
});

describe('a LinkedIn Page, end to end', { skip: !canLoad }, () => {
  // Two organizations connect the same Page, each through its own admin:
  // connect (placeholder row), pick the Page, then the hourly renewal. Two
  // older rows of that Page, in two more organizations, hold its id as root.
  it('shares no token between the logins of the same Page', async () => {
    const { LinkedinPageProvider } = await import(
      '../../../integrations/social/linkedin.page.provider.ts'
    );
    const repo = repository();
    const service = new IntegrationService(
      repo,
      {},
      {
        getSocialIntegration: () => ({
          oneTimeToken: true,
          isPageId: LinkedinPageProvider.prototype.isPageId,
          fetchPageInformation: async (token: string, { page }: Row) => ({
            id: page,
            name: 'Brand',
            access_token: token,
            username: 'brand',
          }),
          refreshToken: async (refresh: string) => ({
            accessToken: `${refresh}-renewed`,
            refreshToken: `${refresh}-next`,
            expiresIn: 3600,
          }),
        }),
      },
      {},
      {},
      {},
      {}
    );

    for (const [org, member] of [
      ['org-a', 'member-a'],
      ['org-b', 'member-b'],
    ]) {
      const placeholder = `linkedin-page_${member}`;
      const row = await service.createOrUpdateIntegration(
        undefined,
        true,
        org,
        'Admin',
        undefined,
        'social',
        placeholder,
        'linkedin-page',
        `${member}-token`,
        `${member}-refresh`,
        3600,
        'admin',
        true,
        undefined,
        undefined,
        undefined,
        undefined,
        placeholder
      );
      await service.saveProviderPage(org, row.id, { page: '5001' });
    }

    const pages = () =>
      rows.filter((row) => row.internalId === '5001' && !row.deletedAt);
    assert.deepEqual(
      pages().map((row) => [row.organizationId, row.rootInternalId, row.token]),
      [
        ['org-a', 'linkedin-page_member-a', 'member-a-token'],
        ['org-b', 'linkedin-page_member-b', 'member-b-token'],
      ]
    );
    for (const member of ['c', 'd']) {
      channel({
        organizationId: `org-${member}`,
        providerIdentifier: 'linkedin-page',
        internalId: '5001',
        rootInternalId: '5001',
        token: `member-${member}-token`,
        refreshToken: `member-${member}-refresh`,
      });
    }

    // The hourly renewal reads every channel due and renews it.
    repo.needsToBeRefreshed = async () => pages().map((row) => ({ ...row }));
    await service.refreshTokens();

    assert.deepEqual(
      pages().map((row) => [row.organizationId, row.token]),
      [
        ['org-a', 'member-a-refresh-renewed'],
        ['org-b', 'member-b-refresh-renewed'],
        ['org-c', 'member-c-refresh-renewed'],
        ['org-d', 'member-d-refresh-renewed'],
      ]
    );
  });
});

// X ends OAuth 1.0a on 2027-03-31. A boot job exchanges the stored pairs
// for OAuth 2.0 tokens. X keeps one live OAuth 2.0 grant per account, and
// exchanging a token again ends the pair it gave before: so each account is
// asked once, and all of its channels, in every workspace, take the answer.
describe('the exchange of stored X tokens', { skip: !canLoad }, () => {
  let asked: string[];
  let notices: string[];
  let alerts: string[];
  let answers: Record<string, any>;

  const xProvider = {
    identifier: 'x',
    name: 'X',
    exchangeableToken: (token: string) => token.includes(':'),
    exchangeToken: async (token: string) => {
      asked.push(token);
      const answer = answers[token];
      return typeof answer === 'function' ? answer() : answer;
    },
  };

  const service = () =>
    new IntegrationService(
      repository(),
      {},
      {
        getAllowedSocialsIntegrations: () => ['linkedin', 'x'],
        getSocialIntegration: (id: string) =>
          id === 'x' ? xProvider : { identifier: id, name: 'LinkedIn' },
        getSocialIntegrationName: () => 'X',
      },
      {
        inAppNotification: async (org: string, subject: string) => {
          notices.push(`${org} ${subject}`);
        },
      },
      {},
      {},
      {},
      { alert: async (text: string) => alerts.push(text) }
    );

  const xChannel = (fields: Row) =>
    channel({
      providerIdentifier: 'x',
      refreshToken: '',
      tokenExpiration: new Date('2058-01-01T00:00:00Z'),
      dataErasedAt: null,
      updatedAt: new Date('2026-12-01T00:00:00Z'),
      ...fields,
    });

  const SCOPES = ['tweet.read', 'tweet.write', 'users.read', 'media.write', 'offline.access'];
  const pair = (n: number) => ({
    id: '',
    name: '',
    username: '',
    accessToken: `access-${n}`,
    refreshToken: `refresh-${n}`,
    expiresIn: 7200,
    scopes: SCOPES,
  });

  beforeEach(() => {
    asked = [];
    notices = [];
    alerts = [];
    answers = {};
  });

  it("asks once per account and gives the pair to the account's channel in every workspace", async () => {
    const a = xChannel({
      organizationId: 'org-a',
      internalId: 'user-1',
      rootInternalId: 'user-1',
      token: 'tok1:sec1',
    });
    // Connected before roots were kept
    const b = xChannel({
      organizationId: 'org-b',
      internalId: 'user-1',
      rootInternalId: null,
      token: 'tok1:sec1',
    });
    // The same X account under a root that names something else
    const c = xChannel({
      organizationId: 'org-c',
      internalId: 'user-1',
      rootInternalId: 'another-root',
      token: 'tok1:sec1',
    });
    const other = xChannel({
      organizationId: 'org-a',
      internalId: 'user-2',
      rootInternalId: 'user-2',
      token: 'tok2:sec2',
    });
    const removed = xChannel({
      organizationId: 'org-c',
      internalId: 'user-3',
      rootInternalId: 'user-3',
      token: 'tok3:sec3',
      deletedAt: new Date('2026-11-01T00:00:00Z'),
    });
    const erased = xChannel({
      organizationId: 'org-c',
      internalId: 'user-4',
      rootInternalId: 'user-4',
      token: 'tok4:sec4',
      dataErasedAt: new Date('2026-11-01T00:00:00Z'),
    });
    const linkedin = channel({
      organizationId: 'org-a',
      providerIdentifier: 'linkedin',
      internalId: 'member-1',
      rootInternalId: 'member-1',
      token: 'li:token',
    });
    answers = { 'tok1:sec1': pair(1), 'tok2:sec2': pair(2) };

    assert.equal(await service().exchangeStoredTokensOnce(), false);

    assert.deepEqual(asked, ['tok1:sec1', 'tok2:sec2']);
    for (const row of [a, b, c]) {
      assert.equal(byId(row.id).token, 'access-1');
      assert.equal(byId(row.id).refreshToken, 'refresh-1');
      assert.equal(byId(row.id).rootInternalId, 'user-1');
      // as a connect stores them
      assert.equal(byId(row.id).scopes, JSON.stringify(SCOPES));
      const left = byId(row.id).tokenExpiration.getTime() - Date.now();
      assert.ok(left > 7100 * 1000 && left <= 7200 * 1000);
    }
    assert.equal(byId(other.id).token, 'access-2');
    assert.equal(byId(removed.id).token, 'tok3:sec3');
    assert.equal(byId(erased.id).token, 'tok4:sec4');
    assert.equal(byId(linkedin.id).token, 'li:token');
  });

  it('asks nothing on the next boot', async () => {
    xChannel({
      organizationId: 'org-a',
      internalId: 'user-1',
      rootInternalId: 'user-1',
      token: 'tok1:sec1',
    });
    answers = { 'tok1:sec1': pair(1) };
    await service().exchangeStoredTokensOnce();
    await service().exchangeStoredTokensOnce();
    assert.deepEqual(asked, ['tok1:sec1']);
  });

  it('never exchanges an account that has an OAuth 2.0 token already: its other channels take that one', async () => {
    xChannel({
      organizationId: 'org-a',
      internalId: 'user-1',
      rootInternalId: 'user-1',
      token: 'access-live',
      refreshToken: 'refresh-live',
      tokenExpiration: new Date(Date.now() + 60 * 60 * 1000),
    });
    const old = xChannel({
      organizationId: 'org-b',
      internalId: 'user-1',
      rootInternalId: 'user-1',
      token: 'tok1:sec1',
    });

    await service().exchangeStoredTokensOnce();

    assert.deepEqual(asked, []);
    assert.equal(byId(old.id).token, 'access-live');
    assert.equal(byId(old.id).refreshToken, 'refresh-live');
  });

  it('copies the token whatever the scopes stored with it hold', async () => {
    xChannel({
      organizationId: 'org-a',
      internalId: 'user-1',
      rootInternalId: 'user-1',
      token: 'access-live',
      refreshToken: 'refresh-live',
      tokenExpiration: new Date(Date.now() + 60 * 60 * 1000),
      scopes: '{not json',
    });
    const old = xChannel({
      organizationId: 'org-b',
      internalId: 'user-1',
      rootInternalId: 'user-1',
      token: 'tok1:sec1',
    });

    assert.equal(await service().exchangeStoredTokensOnce(), false);
    assert.deepEqual(asked, []);
    assert.equal(byId(old.id).token, 'access-live');
  });

  it('flags the channels of a token X no longer takes, tells each workspace once, and leaves them to the reconnect', async () => {
    const a = xChannel({
      organizationId: 'org-a',
      internalId: 'user-1',
      rootInternalId: 'user-1',
      token: 'dead:sec',
    });
    const b = xChannel({
      organizationId: 'org-b',
      internalId: 'user-1',
      rootInternalId: 'user-1',
      token: 'dead:sec',
    });
    // Waiting for a reconnect already: asked for one, nothing to exchange
    xChannel({
      organizationId: 'org-a',
      internalId: 'user-2',
      rootInternalId: 'user-2',
      token: 'tok2:sec2',
      refreshNeeded: true,
    });
    answers = { 'dead:sec': 'refused' };

    await service().exchangeStoredTokensOnce();
    await service().exchangeStoredTokensOnce();

    assert.deepEqual(asked, ['dead:sec']);
    assert.equal(byId(a.id).refreshNeeded, true);
    assert.equal(byId(b.id).refreshNeeded, true);
    assert.equal(byId(a.id).token, 'dead:sec');
    assert.deepEqual(notices, [
      'org-a Reconnect your X channel',
      'org-b Reconnect your X channel',
    ]);
    // and the alerts channel, once per channel flagged
    assert.deepEqual(alerts, [
      `X channel ${a.id} now waits for a reconnect. The network did not renew its sign-in.`,
      `X channel ${b.id} now waits for a reconnect. The network did not renew its sign-in.`,
    ]);
  });

  it("tries the account's other token before it gives up, and the pair then fixes every channel", async () => {
    const stale = xChannel({
      organizationId: 'org-a',
      internalId: 'user-1',
      rootInternalId: 'user-1',
      token: 'old:sec',
    });
    const current = xChannel({
      organizationId: 'org-b',
      internalId: 'user-1',
      rootInternalId: 'user-1',
      token: 'cur:sec',
    });
    answers = { 'old:sec': 'refused', 'cur:sec': pair(1) };

    await service().exchangeStoredTokensOnce();

    assert.deepEqual(asked, ['old:sec', 'cur:sec']);
    for (const row of [stale, current]) {
      assert.equal(byId(row.id).token, 'access-1');
      assert.equal(byId(row.id).refreshNeeded, false);
    }
    assert.deepEqual(notices, []);
  });

  it('leaves the channels as they are when X is busy, for the next pass', async () => {
    const a = xChannel({
      organizationId: 'org-a',
      internalId: 'user-1',
      rootInternalId: 'user-1',
      token: 'tok1:sec1',
    });
    answers = { 'tok1:sec1': 'later' };

    assert.equal(await service().exchangeStoredTokensOnce(), true);
    assert.equal(byId(a.id).token, 'tok1:sec1');
    assert.equal(byId(a.id).refreshNeeded, false);
  });

  it('stops, changing nothing, after three accounts in a row answer as if the keys were wrong', async () => {
    const stopped = [1, 2, 3, 4].map((n) =>
      xChannel({
        organizationId: 'org-a',
        internalId: `user-${n}`,
        rootInternalId: `user-${n}`,
        token: `tok${n}:sec${n}`,
      })
    );
    answers = {
      'tok1:sec1': 'stop',
      'tok2:sec2': 'stop',
      'tok3:sec3': 'stop',
      'tok4:sec4': pair(4),
    };

    assert.equal(await service().exchangeStoredTokensOnce(), false);
    assert.deepEqual(asked, ['tok1:sec1', 'tok2:sec2', 'tok3:sec3']);
    for (const row of stopped) {
      assert.match(byId(row.id).token, /^tok\d:sec\d$/);
      assert.equal(byId(row.id).refreshNeeded, false);
    }
  });

  // An odd account that comes first must not hold up every other one, boot
  // after boot.
  it('goes on past one odd account before the keys have worked, and leaves it for later', async () => {
    const odd = xChannel({
      organizationId: 'org-a',
      internalId: 'user-1',
      rootInternalId: 'user-1',
      token: 'tok1:sec1',
    });
    const next = xChannel({
      organizationId: 'org-a',
      internalId: 'user-2',
      rootInternalId: 'user-2',
      token: 'tok2:sec2',
    });
    answers = { 'tok1:sec1': 'stop', 'tok2:sec2': pair(2) };

    assert.equal(await service().exchangeStoredTokensOnce(), true);
    assert.deepEqual(asked, ['tok1:sec1', 'tok2:sec2']);
    assert.equal(byId(odd.id).token, 'tok1:sec1');
    assert.equal(byId(next.id).token, 'access-2');
  });

  it('keeps the old token of a channel changed meanwhile, and gives it the new one on the next pass', async () => {
    xChannel({
      organizationId: 'org-a',
      internalId: 'user-1',
      rootInternalId: 'user-1',
      token: 'tok1:sec1',
    });
    const changed = xChannel({
      organizationId: 'org-b',
      internalId: 'user-1',
      rootInternalId: 'user-1',
      token: 'tok1:sec1',
    });
    answers = {
      'tok1:sec1': () => {
        // its posting times were saved while X answered
        byId(changed.id).updatedAt = new Date();
        return pair(1);
      },
    };

    assert.equal(await service().exchangeStoredTokensOnce(), true);
    assert.equal(byId(changed.id).token, 'tok1:sec1');

    await service().exchangeStoredTokensOnce();
    assert.deepEqual(asked, ['tok1:sec1']);
    assert.equal(byId(changed.id).token, 'access-1');
    assert.equal(byId(changed.id).refreshToken, 'refresh-1');
  });

  // A turn another process holds counts as work left: if that process was
  // killed mid-pass, the next pass here does it.
  // X keeps one grant per account: a reconnect while the pass was busy
  // with other accounts brought a pair an exchange would end.
  it("reads an account again right before X is asked, and takes a reconnect's token made meanwhile", async () => {
    xChannel({
      organizationId: 'org-a',
      internalId: 'user-1',
      rootInternalId: 'user-1',
      token: 'tok1:sec1',
    });
    const reconnected = xChannel({
      organizationId: 'org-a',
      internalId: 'user-2',
      rootInternalId: 'user-2',
      token: 'tok2:sec2',
    });
    const other = xChannel({
      organizationId: 'org-b',
      internalId: 'user-2',
      rootInternalId: 'user-2',
      token: 'tok2:sec2',
    });
    answers = {
      'tok1:sec1': () => {
        Object.assign(byId(reconnected.id), {
          token: 'access-live',
          refreshToken: 'refresh-live',
          tokenExpiration: new Date(Date.now() + 60 * 60 * 1000),
          updatedAt: new Date(),
        });
        return pair(1);
      },
      'tok2:sec2': pair(2),
    };

    await service().exchangeStoredTokensOnce();

    assert.deepEqual(asked, ['tok1:sec1']);
    assert.equal(byId(reconnected.id).token, 'access-live');
    assert.equal(byId(other.id).token, 'access-live');
  });

  it('leaves an account alone whose OAuth 2.0 channel waits for a reconnect: that reconnect brings its token', async () => {
    xChannel({
      organizationId: 'org-a',
      internalId: 'user-1',
      rootInternalId: 'user-1',
      token: 'access-dead',
      refreshToken: 'refresh-dead',
      refreshNeeded: true,
    });
    const old = xChannel({
      organizationId: 'org-b',
      internalId: 'user-1',
      rootInternalId: 'user-1',
      token: 'tok1:sec1',
    });
    answers = { 'tok1:sec1': pair(1) };

    assert.equal(await service().exchangeStoredTokensOnce(), false);
    assert.deepEqual(asked, []);
    assert.equal(byId(old.id).token, 'tok1:sec1');
  });

  // Once an account was exchanged the keys are proven: a refusal of a token
  // that still works is that account's, not the keys'.
  it('leaves one account for later, not the whole run, once the keys have worked', async () => {
    xChannel({
      organizationId: 'org-a',
      internalId: 'user-1',
      rootInternalId: 'user-1',
      token: 'tok1:sec1',
    });
    const odd = xChannel({
      organizationId: 'org-a',
      internalId: 'user-2',
      rootInternalId: 'user-2',
      token: 'tok2:sec2',
    });
    const after = xChannel({
      organizationId: 'org-a',
      internalId: 'user-3',
      rootInternalId: 'user-3',
      token: 'tok3:sec3',
    });
    answers = { 'tok1:sec1': pair(1), 'tok2:sec2': 'stop', 'tok3:sec3': pair(3) };

    assert.equal(await service().exchangeStoredTokensOnce(), true);
    assert.deepEqual(asked, ['tok1:sec1', 'tok2:sec2', 'tok3:sec3']);
    assert.equal(byId(odd.id).token, 'tok2:sec2');
    assert.equal(byId(odd.id).refreshNeeded, false);
    assert.equal(byId(after.id).token, 'access-3');
  });

  it('runs in one process at a time, and tries again later', async (t) => {
    xChannel({
      organizationId: 'org-a',
      internalId: 'user-1',
      rootInternalId: 'user-1',
      token: 'tok1:sec1',
    });
    answers = { 'tok1:sec1': pair(1) };
    const { ioRedis } = (await import('../../../redis/redis.service.ts')) as any;
    t.mock.method(ioRedis, 'set', async () => null);

    assert.equal(await service().exchangeStoredTokensOnce(), true);
    assert.deepEqual(asked, []);
  });

  it('goes on with the next account when one fails, and leaves that one for later', async () => {
    const failing = xChannel({
      organizationId: 'org-a',
      internalId: 'user-1',
      rootInternalId: 'user-1',
      token: 'tok1:sec1',
    });
    const next = xChannel({
      organizationId: 'org-a',
      internalId: 'user-2',
      rootInternalId: 'user-2',
      token: 'tok2:sec2',
    });
    answers = { 'tok1:sec1': pair(1), 'tok2:sec2': pair(2) };
    // The write of the first account fails, as a database that went away
    // would; exchangeToken itself never throws.
    const s = service();
    const store = s._integrationRepository.storeExchangedTokens.bind(
      s._integrationRepository
    );
    s._integrationRepository.storeExchangedTokens = async (
      channel: Row,
      ...rest: any[]
    ) => {
      if (channel.id === failing.id) {
        throw new Error('database went away');
      }
      return store(channel, ...rest);
    };

    assert.equal(await s.exchangeStoredTokensOnce(), true);
    assert.equal(byId(failing.id).token, 'tok1:sec1');
    assert.equal(byId(next.id).token, 'access-2');
  });

  it('asks nothing new once its time is spent, and leaves the rest for the next pass', async (t) => {
    const a = xChannel({
      organizationId: 'org-a',
      internalId: 'user-1',
      rootInternalId: 'user-1',
      token: 'tok1:sec1',
    });
    answers = { 'tok1:sec1': pair(1) };
    const now = Date.now();
    let calls = 0;
    // the budget is set, then every later reading of the clock is past it
    t.mock.method(Date, 'now', () => (calls++ ? now + 16 * 60 * 1000 : now));

    assert.equal(await service().exchangeStoredTokensOnce(), true);
    assert.deepEqual(asked, []);
    assert.equal(byId(a.id).token, 'tok1:sec1');
  });
});

// An OAuth 2.0 renewal replaces the refresh token, and X keeps one grant per
// account: a renewal in one workspace has to reach the account's channel in
// every other, or the next renewal there is refused.
describe('an X channel on OAuth 2.0, renewed', { skip: !canLoad }, () => {
  it("hands the new pair to the account's channel in every workspace", async (t) => {
    const saved = {
      id: process.env.X_CLIENT_ID,
      secret: process.env.X_CLIENT_SECRET,
    };
    process.env.X_CLIENT_ID = 'client-id';
    process.env.X_CLIENT_SECRET = 'client-secret';
    t.after(() => {
      for (const [key, value] of [
        ['X_CLIENT_ID', saved.id],
        ['X_CLIENT_SECRET', saved.secret],
      ] as const) {
        if (value === undefined) {
          delete process.env[key];
        } else {
          process.env[key] = value;
        }
      }
    });
    const sent: string[] = [];
    t.mock.method(globalThis, 'fetch', async (_url: string, init: any) => {
      sent.push(new URLSearchParams(init.body).get('refresh_token')!);
      return new Response(
        JSON.stringify({
          token_type: 'bearer',
          expires_in: 7200,
          access_token: 'access-2',
          refresh_token: 'refresh-2',
          scope: 'tweet.read tweet.write users.read media.write offline.access',
        }),
        { status: 200 }
      );
    });

    const own = channel({
      organizationId: 'org-a',
      providerIdentifier: 'x',
      internalId: 'user-1',
      rootInternalId: 'user-1',
      token: 'access-1',
      refreshToken: 'refresh-1',
    });
    const otherWorkspace = channel({
      organizationId: 'org-b',
      providerIdentifier: 'x',
      internalId: 'user-1',
      rootInternalId: 'user-1',
      token: 'access-1',
      refreshToken: 'refresh-1',
    });

    const { XProvider } = await import(
      '../../../integrations/social/x.provider.ts'
    );
    const { RefreshIntegrationService } = await import(
      '../../../integrations/refresh.integration.service.ts'
    );
    const manager = { getSocialIntegration: () => new XProvider() };
    const integrations = new IntegrationService(
      repository(),
      {},
      manager,
      {},
      {},
      {},
      {},
      {}
    );
    const renewed = await new RefreshIntegrationService(
      manager as any,
      integrations,
      {} as any
    ).refresh(byId(own.id) as any);

    assert.deepEqual(sent, ['refresh-1']);
    assert.equal((renewed as any).accessToken, 'access-2');
    for (const row of [own, otherWorkspace]) {
      assert.equal(byId(row.id).token, 'access-2');
      assert.equal(byId(row.id).refreshToken, 'refresh-2');
    }
  });
});

// A new channel's posting times (Auto Post, find-slot and the generator pick
// from them) start at 09:20, 14:10 and 19:00 where the person connecting is:
// Create Post's callback sends the offset of the timezone the app shows. Only
// without one does the column default, 02:00, 06:40 and 11:40 UTC, apply, and
// a channel that exists keeps the times it has.
describe('the posting times of a channel', { skip: !canLoad }, () => {
  const connectFrom = (timezone?: number) =>
    repository().createOrUpdateIntegration(
      undefined,
      false,
      'org-1',
      'Channel',
      undefined,
      'social',
      'page-1',
      'linkedin',
      'token',
      '',
      3600,
      'someone',
      false,
      undefined,
      timezone
    );
  const times = (row: Row) =>
    row.postingTimes === undefined
      ? undefined
      : JSON.parse(row.postingTimes).map((slot: { time: number }) => slot.time);

  it('start at 09:20, 14:10 and 19:00 in the timezone of the connect', async () => {
    for (const [offset, utcMinutes] of [
      [0, [560, 850, 1140]],
      // UTC+3: 06:20, 11:10 and 16:00 UTC
      [180, [380, 670, 960]],
      // UTC-5
      [-300, [860, 1150, 1440]],
    ] as const) {
      rows = [];
      assert.deepEqual(times(await connectFrom(offset)), utcMinutes, String(offset));
    }
  });

  it('are left to the column default when no offset came', async () => {
    for (const offset of [undefined, NaN]) {
      rows = [];
      assert.equal(times(await connectFrom(offset)), undefined);
    }
  });

  it('stay as they are on a reconnect, from wherever it is made', async () => {
    const row = await connectFrom(180);
    byId(row.id).postingTimes = JSON.stringify([{ time: 600 }]);
    await connectFrom(-300);
    assert.deepEqual(times(byId(row.id)), [600]);
  });
});

// "Reconnect your channel" went out again on every Disconnect of a post in
// flight, to the whole team each time. Only the call that flags the channel
// tells them now, as a failed renewal does.
describe('the reconnect alert on a Disconnect', { skip: !canLoad }, () => {
  const disconnecting = (flips: boolean[]) => {
    const sent: unknown[][] = [];
    const alerts: string[] = [];
    const service = new IntegrationService(
      { refreshNeeded: async () => flips.shift() ?? false },
      {},
      { getSocialIntegrationName: () => 'TikTok' },
      {
        inAppNotification: async (...args: unknown[]) => {
          sent.push(args);
        },
      },
      {},
      {},
      {},
      { alert: async (text: string) => alerts.push(text) }
    );
    const channel = {
      id: 'ch1',
      organizationId: 'org-a',
      providerIdentifier: 'tiktok',
      name: 'Shop',
    };
    return { service, channel, sent, alerts };
  };

  it('is sent by the Disconnect that flags the channel, and not by the ones after it', async () => {
    const { service, channel, sent, alerts } = disconnecting([true, false, false]);
    for (let i = 0; i < 3; i++) {
      await service.disconnectChannel('org-a', channel, 'The access was revoked.');
    }
    assert.equal(sent.length, 1);
    assert.equal(sent[0][1], 'Reconnect your TikTok channel');
    assert.equal(sent[0][3], true);
    // The alerts channel hears of it once too, with the network, the
    // channel id and the reason, and never the account's name.
    assert.deepEqual(alerts, [
      'TikTok channel ch1 now waits for a reconnect. The access was revoked.',
    ]);
  });

  it('is sent again when the channel breaks again after a reconnect', async () => {
    // Reconnecting clears the flag, so the next Disconnect flips it again.
    const { service, channel, sent, alerts } = disconnecting([true, true]);
    await service.disconnectChannel('org-a', channel);
    await service.disconnectChannel('org-a', channel);
    assert.equal(sent.length, 2);
    assert.equal(alerts.length, 2);
  });

  // The reason is a platform's, so it is cleaned as the post failure line
  // is: one line, no query string, nothing token-shaped.
  it('keeps tokens and query strings out of the alert', async () => {
    const { service, channel, alerts } = disconnecting([true]);
    await service.disconnectChannel(
      'org-a',
      channel,
      'Refused https://open.tiktokapis.com/v2/x?access_token=abc for act.ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789abcdef\nsecond line'
    );
    assert.equal(alerts.length, 1);
    assert.doesNotMatch(alerts[0], /access_token|ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789|second line|Shop/);
    assert.match(alerts[0], /^TikTok channel ch1 now waits for a reconnect\. Refused https:\/\/open\.tiktokapis\.com\/v2\/x for/);
  });
});

// A renewal the network did not answer flags nothing, so the alerts channel
// is told instead, at most once an hour per network: an endpoint that never
// answers again, or app keys PostQueen's network refuses, would otherwise go
// unseen while every post to those channels fails.
describe('the alert on a renewal the network did not answer', { skip: !canLoad }, () => {
  it('goes out once an hour per network, with the reason cleaned', async () => {
    const { RefreshUnavailable } = await import(
      '../../../integrations/social.abstract.ts'
    );
    const once: [string, number, string][] = [];
    const service = new IntegrationService(
      {},
      {},
      { getSocialIntegrationName: () => 'YouTube' },
      {},
      {},
      {},
      {},
      {
        alertOnce: async (key: string, seconds: number, text: string) => {
          once.push([key, seconds, text]);
          return true;
        },
      }
    );
    const later = await service.refreshToken(
      {
        identifier: 'youtube',
        refreshToken: async () => {
          throw new RefreshUnavailable(
            'youtube could not renew the token just now: 503 at https://oauth2.googleapis.com/token?refresh_token=1//0abcdefghijklmnopqrstuvwxyz0123456789'
          );
        },
      },
      'refresh-old',
      { id: 'ch-7' }
    );
    assert.equal(later, 'later');
    assert.equal(once.length, 1);
    assert.deepEqual(once[0].slice(0, 2), ['renewal-unanswered:youtube', 3600]);
    assert.match(once[0][2], /^YouTube did not answer the sign-in renewal of channel ch-7, so the channel was not flagged\. youtube could not renew the token just now: 503/);
    assert.doesNotMatch(once[0][2], /refresh_token|abcdefghijklmnopqrstuvwxyz0123456789/);
  });
});
