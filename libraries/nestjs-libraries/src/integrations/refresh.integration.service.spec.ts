import 'reflect-metadata';
import assert from 'node:assert/strict';
import * as nodeModule from 'node:module';
import { before, describe, it } from 'node:test';
import dayjs from 'dayjs';

// As in integration.credits.spec.ts: tsx follows tsconfig's mapping of
// `file-type` and `mime` to their declarations, so the code the service and
// the providers import is pointed at the packages' own entries. On a Node
// without registerHooks the spec is skipped rather than failed.
const entries: Record<string, string> = {
  'file-type': '../../../../node_modules/file-type/source/index.js',
  mime: '../../../../node_modules/mime/dist/src/index.js',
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

let service: any;
before(async () => {
  if (!canLoad) {
    return;
  }
  const { RefreshIntegrationService } =
    await import('./refresh.integration.service.ts');
  const providers: Record<string, any> = {
    facebook: new (
      await import('./social/facebook.provider.ts')
    ).FacebookProvider(),
    instagram: new (
      await import('./social/instagram.provider.ts')
    ).InstagramProvider(),
    'instagram-standalone': new (
      await import('./social/instagram.standalone.provider.ts')
    ).InstagramStandaloneProvider(),
    'linkedin-page': new (
      await import('./social/linkedin.page.provider.ts')
    ).LinkedinPageProvider(),
  };
  service = new RefreshIntegrationService(
    { getSocialIntegration: (id: string) => providers[id] } as any,
    {} as any,
    {} as any,
  );
});

const expired = (providerIdentifier: string, tokenExpiration: Date | null) =>
  service.isExpired({ providerIdentifier, tokenExpiration });

const past = dayjs().subtract(1, 'day').toDate();
const future = dayjs().add(1, 'day').toDate();

// Facebook stored now + 59 days for a Page token that never expires, then
// asked the person to reconnect a working channel once that date passed.
describe('RefreshIntegrationService.isExpired', { skip: !canLoad }, () => {
  it('never refreshes a Facebook Page on its stored date', () => {
    assert.equal(expired('facebook', past), false);
    assert.equal(expired('facebook', future), false);
  });

  // Instagram through Facebook stored the user token's 59 days, and its
  // channels were flagged on that date though they publish with the Page
  // token. Rows already stored keep that date: the provider decides.
  it('never refreshes Instagram (Facebook login) on its stored date', () => {
    assert.equal(expired('instagram', past), false);
    assert.equal(expired('instagram', future), false);
  });

  it('still refreshes the providers whose tokens expire', () => {
    for (const id of ['instagram-standalone', 'linkedin-page']) {
      assert.equal(expired(id, past), true, id);
      assert.equal(expired(id, future), false, id);
    }
  });

  it('treats a channel without a stored expiry as not expired', () => {
    assert.equal(expired('linkedin-page', null), false);
  });
});

// A provider whose terms limit how long a Page's name and logo may be kept,
// and one that sets no limit.
const pageProvider = {
  profileRetentionDays: 56,
  fetchPageInformation: async (token: string, { page }: { page: string }) => {
    reads.push(`${token}:${page}`);
    return answer(page);
  },
};
let reads: string[];
let answer: (page: string) => any;
let saved: Array<{ id: string; profile: any }>;
let marks: Record<string, number>;
let channels: any[];
let copyFails: boolean;

const profileService = async (redis: any) => {
  const { RefreshIntegrationService } =
    await import('./refresh.integration.service.ts');
  const { ioRedis } = (await import('../redis/redis.service.ts')) as any;
  ioRedis.get = async (key: string) => redis.get(key);
  ioRedis.set = async (key: string, _: string, __: string, ttl: number) => {
    marks[key] = ttl;
    return 'OK';
  };
  const service = new RefreshIntegrationService(
    {
      getAllowedSocialsIntegrations: () => ['linkedin-page', 'x'],
      getSocialIntegration: (id: string) =>
        id === 'linkedin-page' ? pageProvider : { fetchPageInformation: async () => ({}) },
    } as any,
    {
      listProfileRefreshCandidates: async (id: string) =>
        id === 'linkedin-page' ? channels : [{ id: 'x-1', internalId: 'x' }],
      refreshProfile: async (id: string, profile: any) => {
        saved.push({ id, profile });
        return { copyFailed: copyFails };
      },
    } as any,
    {} as any,
  );
  return service;
};

const page = (id: string, extra: Record<string, unknown> = {}) => ({
  id: `ch-${id}`,
  internalId: id,
  providerIdentifier: 'linkedin-page',
  token: 'token',
  tokenExpiration: future,
  ...extra,
});

describe('RefreshIntegrationService.refreshDueProfiles', { skip: !canLoad }, () => {
  const reset = () => {
    reads = [];
    saved = [];
    marks = {};
    channels = [page('100')];
    copyFails = false;
    answer = (id) => ({
      id,
      name: 'PostQueen',
      picture: 'https://media.licdn.com/logo.png',
      username: 'postqueen',
    });
  };

  it("stores the Page's current name, logo and public name, and reads it again a day before the limit", async () => {
    reset();
    await (await profileService({ get: async () => null })).refreshDueProfiles();
    assert.deepEqual(reads, ['token:100']);
    assert.deepEqual(saved, [
      {
        id: 'ch-100',
        profile: {
          name: 'PostQueen',
          picture: 'https://media.licdn.com/logo.png',
          profile: 'postqueen',
        },
      },
    ]);
    assert.equal(marks['integration:profile-read:ch-100'], 55 * 24 * 60 * 60);
  });

  it('leaves a channel read within the limit alone', async () => {
    reset();
    await (await profileService({ get: async () => '1' })).refreshDueProfiles();
    assert.deepEqual(reads, []);
    assert.deepEqual(saved, []);
  });

  it('keeps the stored profile when LinkedIn answers without a name or for another Page, and tries a day later', async () => {
    for (const reply of [{ id: '100' }, { id: '999', name: 'Someone else' }]) {
      reset();
      answer = () => reply;
      await (await profileService({ get: async () => null })).refreshDueProfiles();
      assert.deepEqual(saved, []);
      assert.equal(marks['integration:profile-read:ch-100'], 24 * 60 * 60);
    }
  });

  it('saves the new name but tries again a day later when the logo could not be copied', async () => {
    reset();
    copyFails = true;
    await (await profileService({ get: async () => null })).refreshDueProfiles();
    assert.equal(saved.length, 1);
    assert.equal(marks['integration:profile-read:ch-100'], 24 * 60 * 60);
  });

  it('refreshes an expired token before reading the Page', async () => {
    reset();
    channels = [page('100', { tokenExpiration: past })];
    const service = await profileService({ get: async () => null });
    service.refresh = async () => ({ accessToken: 'fresh' });
    await service.refreshDueProfiles();
    assert.deepEqual(reads, ['fresh:100']);
  });

  it('reads at most 25 channels in one run, and none of a provider without the limit', async () => {
    reset();
    channels = Array.from({ length: 30 }, (_, i) => page(String(i)));
    await (await profileService({ get: async () => null })).refreshDueProfiles();
    assert.equal(reads.length, 25);
    assert.ok(!saved.some((s) => s.id === 'x-1'));
  });
});

// A removed channel's token must not be refreshed: the write would bring the
// row back, and a failure would email its person to reconnect it.
describe('RefreshIntegrationService.refresh on a removed channel', { skip: !canLoad }, () => {
  it('returns false without asking the platform or writing anything', async () => {
    const { RefreshIntegrationService } =
      await import('./refresh.integration.service.ts');
    const touched: string[] = [];
    const removed = new RefreshIntegrationService(
      {
        getSocialIntegration: () => ({
          refreshToken: async () => {
            touched.push('refreshToken');
            return { accessToken: 'fresh' };
          },
        }),
      } as any,
      {
        createOrUpdateIntegration: async () => touched.push('write'),
        refreshNeeded: async () => touched.push('flag'),
        informAboutRefreshError: async () => touched.push('notify'),
      } as any,
      {} as any,
    );

    assert.equal(
      await removed.refresh({
        id: 'ch-gone',
        providerIdentifier: 'youtube',
        deletedAt: new Date(),
      } as any),
      false,
    );
    assert.deepEqual(touched, []);
  });
});

// A channel deleted from its account keeps a working token, so the refresh
// throws a Disconnect from reConnect: the channel then waits for its person.
// A failure that may pass (an outage, a spent quota) is tried a day later.
describe('RefreshIntegrationService.refreshDueProfiles when the refresh throws', { skip: !canLoad }, () => {
  const run = async (failure: Error) => {
    reads = [];
    saved = [];
    marks = {};
    channels = [page('100', { tokenExpiration: past })];
    const between: string[] = [];
    const service = await profileService({ get: async () => null });
    service.refresh = async () => {
      throw failure;
    };
    service.setBetweenSteps = async (channel: any, cause: string) => {
      between.push(`${channel.id}:${cause}`);
    };
    await service.refreshDueProfiles();
    return between;
  };

  it('sets the channel between steps when it is gone from the account', async () => {
    const { Disconnect } = await import('./social.abstract.ts');
    assert.deepEqual(
      await run(new Disconnect('youtube', '{}', '{}', 'Channel not found')),
      ['ch-100:Channel not found'],
    );
    assert.deepEqual(reads, []);
    assert.equal(marks['integration:profile-read:ch-100'], 24 * 60 * 60);
  });

  it('only tries again a day later on any other failure', async () => {
    assert.deepEqual(await run(new Error('quotaExceeded')), []);
    assert.equal(marks['integration:profile-read:ch-100'], 24 * 60 * 60);
  });
});

// A oneTimeToken login shares its renewed tokens with its other channels, by
// root. A root that is a page id names no login, and a renewal is only stored
// on the channel while it still has the root it was read with.
describe('RefreshIntegrationService.refresh stores the renewal', { skip: !canLoad }, () => {
  const renewWith = async (
    channel: Record<string, unknown>,
    stored: Record<string, unknown> | null = null
  ) => {
    const { RefreshIntegrationService } =
      await import('./refresh.integration.service.ts');
    const { LinkedinPageProvider } =
      await import('./social/linkedin.page.provider.ts');
    const writes: any[][] = [];
    const asked: string[] = [];
    const service = new RefreshIntegrationService(
      {
        getSocialIntegration: () => ({
          oneTimeToken: true,
          isPageId: LinkedinPageProvider.prototype.isPageId,
          refreshToken: async () => {
            asked.push('refreshToken');
            return {
              accessToken: 'fresh',
              refreshToken: 'fresh-refresh',
              expiresIn: 3600,
            };
          },
        }),
      } as any,
      {
        getIntegrationById: async (org: string, id: string) => {
          asked.push(`read ${org} ${id}`);
          return stored;
        },
        createOrUpdateIntegration: async (...args: any[]) => {
          writes.push(args);
        },
      } as any,
      {} as any,
    );

    const result = await service.refresh({
      id: 'ch-1',
      organizationId: 'org-1',
      providerIdentifier: 'linkedin-page',
      internalId: '1234',
      name: 'Brand',
      refreshToken: 'old-refresh',
      deletedAt: null,
      ...channel,
    } as any);
    return { result, writes, asked };
  };

  const renew = async (rootInternalId: string | null) => {
    const { writes } = await renewWith({ rootInternalId });
    assert.equal(writes.length, 1);
    return { oneTimeToken: writes[0][1], expectedRoot: writes[0][18] };
  };

  it("shares it with the login's channels when the root names the login", async () => {
    assert.deepEqual(await renew('linkedin-page_m1'), {
      oneTimeToken: true,
      expectedRoot: 'linkedin-page_m1',
    });
  });

  it('shares it with nobody when the root is a page id', async () => {
    assert.deepEqual(await renew('1234'), {
      oneTimeToken: false,
      expectedRoot: '1234',
    });
  });

  // A caller holding a partial row must not fall back to the unchecked write
  // of a connect, which an absent root would select.
  it('reads the root again for a channel passed without it', async () => {
    const { writes, asked } = await renewWith({}, {
      id: 'ch-1',
      rootInternalId: '1234',
      deletedAt: null,
    });

    assert.deepEqual(asked, ['read org-1 ch-1', 'refreshToken']);
    assert.equal(writes.length, 1);
    assert.equal(writes[0][1], false);
    assert.equal(writes[0][18], '1234');
  });

  it('keeps a root read again as null, which matches only a channel without one', async () => {
    const { writes } = await renewWith({}, {
      id: 'ch-1',
      rootInternalId: null,
      deletedAt: null,
    });

    assert.equal(writes[0][18], null);
  });

  it('asks the platform nothing for a channel passed without its root that is gone', async () => {
    const { result, writes, asked } = await renewWith({}, null);

    assert.equal(result, false);
    assert.deepEqual(asked, ['read org-1 ch-1']);
    assert.deepEqual(writes, []);
  });
});


// YouTube channels connected before PostQueen kept their made-for-kids answer
// get it on a refresh, from the provider, only while it is missing; an entry
// the channel has, perhaps edited in Publishing options, is never replaced.
describe('RefreshIntegrationService.refresh fills the settings a channel is missing', { skip: !canLoad }, () => {
  const kids = {
    title: 'Made for kids',
    description: '',
    type: 'checkbox',
    value: true,
  };
  const renew = async (
    channel: Record<string, unknown>,
    answer: () => Promise<unknown[]>
  ) => {
    const { RefreshIntegrationService } =
      await import('./refresh.integration.service.ts');
    const asked: unknown[][] = [];
    const added: unknown[][] = [];
    const service = new RefreshIntegrationService(
      {
        getSocialIntegration: () => ({
          refreshToken: async () => ({
            accessToken: 'fresh',
            refreshToken: 'fresh-refresh',
            expiresIn: 3600,
          }),
          missingAdditionalSettings: async (...args: unknown[]) => {
            asked.push(args);
            return answer();
          },
        }),
      } as any,
      {
        createOrUpdateIntegration: async () => undefined,
        addMissingProviderSettings: async (...args: unknown[]) => {
          added.push(args);
        },
      } as any,
      {} as any,
    );

    const result = await service.refresh({
      id: 'ch-1',
      organizationId: 'org-1',
      providerIdentifier: 'youtube',
      internalId: 'UC-1',
      rootInternalId: 'UC-1',
      name: 'Kids TV',
      refreshToken: 'old-refresh',
      deletedAt: null,
      ...channel,
    } as any);
    return { result, asked, added };
  };

  it('adds what the provider reads for a channel without it, with the fresh token', async () => {
    const { result, asked, added } = await renew(
      { additionalSettings: '[]' },
      async () => [kids]
    );
    assert.equal((result as any).accessToken, 'fresh');
    assert.deepEqual(asked, [['fresh', 'UC-1', []]]);
    assert.deepEqual(added, [['org-1', 'ch-1', [kids]]]);
  });

  it('writes nothing when the provider finds nothing missing', async () => {
    const stored = [{ ...kids, value: false }];
    const { asked, added } = await renew(
      { additionalSettings: JSON.stringify(stored) },
      async () => []
    );
    assert.deepEqual(asked, [['fresh', 'UC-1', stored]]);
    assert.deepEqual(added, []);
  });

  it('keeps the refresh when the read fails, and changes nothing', async () => {
    const { result, added } = await renew({ additionalSettings: '[]' }, async () => {
      throw new Error('quotaExceeded');
    });
    assert.equal((result as any).accessToken, 'fresh');
    assert.deepEqual(added, []);
  });

  it('asks nothing for a row passed without its settings', async () => {
    const { asked, added } = await renew({}, async () => [kids]);
    assert.deepEqual(asked, []);
    assert.deepEqual(added, []);
  });
});

// A channel whose token cannot be refreshed fails again on every later
// attempt (an analytics poll, a post), and each one used to email its person.
// The flag is claimed: only the attempt that turns it on notifies.
describe('A failed refresh notifies once per disconnect', { skip: !canLoad }, () => {
  it('claims the flag only while it is off', async () => {
    const { IntegrationRepository } = await import(
      '../database/prisma/integrations/integration.repository.ts'
    );
    const calls: any[] = [];
    let flagged = false;
    // Over the one model it touches: constructing the repository builds its
    // storage, which these tests do not need.
    const repository = {
      _integration: {
        model: {
          integration: {
            updateMany: async (args: any) => {
              calls.push(args);
              const flips = args.where.refreshNeeded === false && !flagged;
              flagged = flagged || flips;
              return { count: flips ? 1 : 0 };
            },
          },
        },
      },
    };
    const claim = () =>
      IntegrationRepository.prototype.refreshNeeded.call(
        repository,
        'org-1',
        'ch-1',
      );

    assert.equal(await claim(), true);
    assert.equal(await claim(), false);
    assert.deepEqual(calls[0], {
      where: { id: 'ch-1', organizationId: 'org-1', refreshNeeded: false },
      data: { refreshNeeded: true },
    });
  });

  const failing = async (claims: boolean[]) => {
    const { RefreshIntegrationService } =
      await import('./refresh.integration.service.ts');
    const notified: string[] = [];
    const service = new RefreshIntegrationService(
      {
        getSocialIntegration: () => ({
          refreshToken: async () => {
            throw new Error('invalid_grant');
          },
          refreshErrorMessage: () => 'The token was revoked.',
        }),
      } as any,
      {
        // No other flow stored anything meanwhile.
        getIntegrationById: async () => null,
        refreshNeeded: async () => claims.shift() ?? false,
        informAboutRefreshError: async (
          _org: string,
          _integration: unknown,
          cause: string,
          reason: string,
        ) => {
          notified.push(`${cause}|${reason}`);
        },
      } as any,
      {} as any,
    );
    const channel = {
      id: 'ch-1',
      organizationId: 'org-1',
      providerIdentifier: 'youtube',
      refreshToken: 'refresh',
      rootInternalId: 'yt-1',
    } as any;
    return { service, channel, notified };
  };

  it('tells its person on the attempt that flags the channel, with the cause', async () => {
    const { service, channel, notified } = await failing([true]);
    assert.equal(await service.refresh(channel, 'analytics'), false);
    assert.deepEqual(notified, ['analytics|The token was revoked.']);
  });

  it('stays quiet on later attempts of a channel already flagged', async () => {
    const { service, channel, notified } = await failing([true, false, false]);
    await service.refresh(channel);
    await service.refresh(channel);
    await service.refresh(channel);
    assert.equal(notified.length, 1);
  });
});

// Two flows refreshing one channel at once: with a provider that issues a new
// refresh token every time, the platform takes the first and refuses the
// second. The second reads the row again and uses what the first stored.
describe('A refresh that lost a race to another', { skip: !canLoad }, () => {
  const future = () => new Date(Date.now() + 2 * 60 * 60 * 1000);
  // What the caller holds: always a row read through Prisma, whose extension
  // decrypts the tokens (see prisma.service.ts).
  const held = {
    id: 'ch-1',
    organizationId: 'org-1',
    internalId: 'tt-1',
    rootInternalId: 'tt-1',
    providerIdentifier: 'tiktok',
    name: 'Creator',
    token: 'access-1',
    refreshToken: 'refresh-1',
  } as any;

  const race = async (reads: any[]) => {
    const { RefreshIntegrationService } =
      await import('./refresh.integration.service.ts');
    const log: string[] = [];
    const realSetTimeout = globalThis.setTimeout;
    globalThis.setTimeout = ((fn: () => void) => {
      fn();
      return 0;
    }) as any;
    try {
      const result = await new RefreshIntegrationService(
        {
          getSocialIntegration: () => ({
            refreshToken: async () => {
              throw new Error('invalid_grant');
            },
          }),
        } as any,
        {
          getIntegrationById: async () => {
            log.push('read');
            // the last row stays, as a database would keep answering it
            return reads.length > 1 ? reads.shift() : reads[0];
          },
          refreshNeeded: async () => {
            log.push('flag');
            return true;
          },
          informAboutRefreshError: async () => {
            log.push('notify');
          },
          createOrUpdateIntegration: async () => {
            log.push('store');
          },
        } as any,
        {} as any,
      ).refresh(held);
      return { result, log };
    } finally {
      globalThis.setTimeout = realSetTimeout;
    }
  };

  // Written again, they could replace newer ones stored since with a
  // refresh token that is spent by then.
  it('uses the tokens the other flow stored, once they are there, and leaves them as stored', async () => {
    const won = {
      ...held,
      token: 'access-2',
      refreshToken: 'refresh-2',
      tokenExpiration: future(),
      refreshNeeded: false,
      inBetweenSteps: false,
      deletedAt: null,
    };
    const { result, log } = await race([
      { ...won, token: held.token, refreshToken: held.refreshToken },
      won,
    ]);
    assert.equal((result as any).accessToken, 'access-2');
    assert.equal((result as any).refreshToken, 'refresh-2');
    assert.equal((result as any).alreadyStored, undefined);
    assert.deepEqual(log, ['read', 'read']);
  });

  // X's token endpoint busy or away: nothing says the token is gone.
  it('flags nothing when the platform did not answer the renewal', async () => {
    const { RefreshIntegrationService } =
      await import('./refresh.integration.service.ts');
    const { RefreshUnavailable } = await import('./social.abstract.ts');
    const log: string[] = [];
    const realSetTimeout = globalThis.setTimeout;
    globalThis.setTimeout = ((fn: () => void) => {
      fn();
      return 0;
    }) as any;
    try {
      const result = await new RefreshIntegrationService(
        {
          getSocialIntegration: () => ({
            refreshToken: async () => {
              throw new RefreshUnavailable('X did not answer');
            },
          }),
        } as any,
        {
          getIntegrationById: async () => {
            log.push('read');
            return {
              ...held,
              tokenExpiration: future(),
              refreshNeeded: false,
              inBetweenSteps: false,
              deletedAt: null,
            };
          },
          refreshNeeded: async () => {
            log.push('flag');
            return true;
          },
          informAboutRefreshError: async () => {
            log.push('notify');
          },
          // the alerts channel hears of it instead, by network
          alertRenewalUnanswered: async (
            channel: { id: string; providerIdentifier: string },
            reason: string
          ) => {
            log.push(`alert ${channel.providerIdentifier} ${channel.id}: ${reason}`);
          },
        } as any,
        {} as any,
      ).refresh(held);
      assert.equal(result, false);
      assert.deepEqual(log, [
        'read',
        'read',
        'read',
        `alert ${held.providerIdentifier} ${held.id}: X did not answer`,
      ]);
    } finally {
      globalThis.setTimeout = realSetTimeout;
    }
  });

  it('flags the channel when the row still holds the tokens that failed', async () => {
    const same = {
      ...held,
      tokenExpiration: future(),
      refreshNeeded: false,
      inBetweenSteps: false,
      deletedAt: null,
    };
    const { result, log } = await race([same]);
    assert.equal(result, false);
    assert.deepEqual(log, ['read', 'read', 'read', 'flag', 'notify']);
  });

  // #419 drops a renewal when a reconnect moved the channel to another login
  // meanwhile; the platform did renew, so nothing is flagged or sent.
  it('treats a renewal the root guard dropped as a renewal, not a failure', async () => {
    const { RefreshIntegrationService } =
      await import('./refresh.integration.service.ts');
    const log: string[] = [];
    const result = await new RefreshIntegrationService(
      {
        getSocialIntegration: () => ({
          refreshToken: async () => ({
            accessToken: 'access-2',
            refreshToken: 'refresh-2',
            expiresIn: 3600,
          }),
        }),
      } as any,
      {
        // What the repository answers for a dropped renewal: the row as it
        // is, under the login the reconnect moved it to.
        createOrUpdateIntegration: async () => {
          log.push('store');
          return { ...held, rootInternalId: 'another-login' };
        },
        getIntegrationById: async () => {
          log.push('read');
          return null;
        },
        refreshNeeded: async () => {
          log.push('flag');
          return true;
        },
        informAboutRefreshError: async () => {
          log.push('notify');
        },
      } as any,
      {} as any,
    ).refresh(held);
    assert.equal((result as any).accessToken, 'access-2');
    assert.deepEqual(log, ['store']);
  });

  // A copy held for longer than the tokens last (a thread's reply sent hours
  // after its post; an X token on OAuth 2.0 lasts two hours): another flow
  // replaced the refresh token meanwhile, and what it got has run out too.
  const staleRow = () => ({
    ...held,
    token: 'access-2',
    refreshToken: 'refresh-2',
    tokenExpiration: new Date(Date.now() - 60 * 1000),
    refreshNeeded: false,
    inBetweenSteps: false,
    deletedAt: null,
  });
  const heldTooLong = async (
    second: () => Promise<any>,
    reads: Array<() => any> = [staleRow],
    copy: any = held
  ) => {
    const { RefreshIntegrationService } =
      await import('./refresh.integration.service.ts');
    const asked: string[] = [];
    const log: string[] = [];
    const realSetTimeout = globalThis.setTimeout;
    globalThis.setTimeout = ((fn: () => void) => {
      fn();
      return 0;
    }) as any;
    try {
      const result = await new RefreshIntegrationService(
        {
          getSocialIntegration: () => ({
            refreshToken: async (refreshToken: string) => {
              asked.push(refreshToken);
              if (refreshToken === 'refresh-1') {
                throw new Error('invalid_grant');
              }
              return second();
            },
          }),
        } as any,
        {
          getIntegrationById: async () => {
            log.push('read');
            // the last row stays, as a database would keep answering it
            return (reads.length > 1 ? reads.shift()! : reads[0])();
          },
          refreshNeeded: async () => {
            log.push('flag');
            return true;
          },
          informAboutRefreshError: async () => {
            log.push('notify');
          },
          createOrUpdateIntegration: async (...args: any[]) => {
            log.push(`store ${args[8]} ${args[9]}`);
          },
        } as any,
        {} as any,
      ).refresh(copy);
      return { result, asked, log };
    } finally {
      globalThis.setTimeout = realSetTimeout;
    }
  };

  it('renews from the refresh token the row holds when what the other flow stored ran out too', async () => {
    const { result, asked, log } = await heldTooLong(async () => ({
      accessToken: 'access-3',
      refreshToken: 'refresh-3',
      expiresIn: 7200,
    }));
    assert.deepEqual(asked, ['refresh-1', 'refresh-2']);
    assert.equal((result as any).accessToken, 'access-3');
    assert.deepEqual(log, ['read', 'read', 'read', 'store access-3 refresh-3']);
  });

  it('flags the channel when that renewal is refused as well', async () => {
    const { result, asked, log } = await heldTooLong(async () => {
      throw new Error('invalid_grant');
    });
    assert.deepEqual(asked, ['refresh-1', 'refresh-2']);
    assert.equal(result, false);
    assert.deepEqual(log, [
      ...Array(6).fill('read'),
      'flag',
      'notify',
    ]);
  });

  // Two flows held the same old copy, and the other one renewed from the
  // stored refresh token first.
  it('uses what a flow renewing from the same copy stored, when it won', async () => {
    const won = () => ({
      ...staleRow(),
      token: 'access-3',
      refreshToken: 'refresh-3',
      tokenExpiration: new Date(Date.now() + 2 * 60 * 60 * 1000),
    });
    const { result, asked, log } = await heldTooLong(
      async () => {
        throw new Error('invalid_grant');
      },
      [staleRow, staleRow, staleRow, won]
    );
    assert.deepEqual(asked, ['refresh-1', 'refresh-2']);
    assert.equal((result as any).accessToken, 'access-3');
    assert.deepEqual(log, ['read', 'read', 'read', 'read']);
  });

  // The frozen workflows keep only the access token of a renewal: the copy
  // a later step holds pairs the row's access token with the refresh token
  // that renewal spent (a media post renewed, then a delayed thread reply).
  it('renews from the row when the copy holds its access token with an older refresh token', async () => {
    const { result, asked, log } = await heldTooLong(
      async () => ({
        accessToken: 'access-3',
        refreshToken: 'refresh-3',
        expiresIn: 7200,
      }),
      [staleRow],
      // the row's access-2, with the refresh-1 its renewal spent
      { ...held, token: 'access-2', refreshToken: 'refresh-1' }
    );
    assert.deepEqual(asked, ['refresh-1', 'refresh-2']);
    assert.equal((result as any).accessToken, 'access-3');
    assert.deepEqual(log, ['read', 'read', 'read', 'store access-3 refresh-3']);
  });

  it('does not wait on a channel already flagged or removed', async () => {
    for (const stored of [
      { ...held, refreshNeeded: true },
      { ...held, deletedAt: new Date() },
      null,
    ]) {
      const { log } = await race([stored]);
      assert.deepEqual(log.slice(0, 2), ['read', 'flag']);
    }
  });

  it('needs decrypted rows: one token encrypts to a different string on every write', async () => {
    process.env.JWT_SECRET ||= 'refresh-race-spec-secret';
    const { AuthService } = await import('@gitroom/helpers/auth/auth.service');
    const first = AuthService.encryptToken('refresh-1');
    const second = AuthService.encryptToken('refresh-1');
    // Comparing what the database holds would always read "changed", and
    // hand back the very tokens that just failed.
    assert.notEqual(first, second);
    assert.equal(AuthService.decryptToken(first), AuthService.decryptToken(second));
  });
});

// A refresh that kept failing put the channel between steps again on every
// post in flight and told the whole team each time. Only the call that puts
// it there tells them now.
describe('RefreshIntegrationService.setBetweenSteps', { skip: !canLoad }, () => {
  it('tells the team once, when the channel is put between steps', async () => {
    const { RefreshIntegrationService } =
      await import('./refresh.integration.service.ts');
    const puts = [true, false, false];
    const told: string[] = [];
    const steps = new RefreshIntegrationService(
      {} as any,
      {
        setBetweenRefreshSteps: async () => puts.shift() ?? false,
        informAboutRefreshError: async (
          org: string,
          channel: { id: string },
          cause: string,
        ) => {
          told.push(`${org}:${channel.id}:${cause}`);
        },
      } as any,
      {} as any,
    );
    const channel = { id: 'ch1', organizationId: 'org-a' } as any;
    for (let i = 0; i < 3; i++) {
      await steps.setBetweenSteps(channel, 'refresh failed');
    }
    assert.deepEqual(told, ['org-a:ch1:refresh failed']);
  });
});

// A provider with refreshCron keeps one renewal workflow per channel, under
// refresh_<id>. A connect or reconnect replaces the running one; the sweep
// starts one only where none runs, so a running v1 or v2 goes on as it is.
describe('RefreshIntegrationService renewal workflows', { skip: !canLoad }, () => {
  const renewals = async (
    channels: Record<string, Array<{ id: string; organizationId: string }>>,
    failFor: string[] = [],
  ) => {
    const { RefreshIntegrationService } =
      await import('./refresh.integration.service.ts');
    const listed: string[] = [];
    const started: Array<{ name: string; options: any }> = [];
    const service = new RefreshIntegrationService(
      {
        getAllowedSocialsIntegrations: () => ['renewing', 'plain', 'other'],
        getSocialIntegration: (id: string) =>
          id === 'renewing'
            ? { refreshCron: true }
            : id === 'other'
              ? { refreshCron: false }
              : {},
      } as any,
      {
        listRefreshWorkflowChannels: async (identifier: string) => {
          listed.push(identifier);
          return channels[identifier] || [];
        },
      } as any,
      {
        client: {
          getRawClient: () => ({
            workflow: {
              start: async (name: string, options: any) => {
                if (failFor.includes(options.workflowId)) {
                  throw new Error('Temporal is unavailable');
                }
                started.push({ name, options });
                return {};
              },
            },
          }),
        },
      } as any,
    );
    return { service, listed, started };
  };

  it('replaces the running renewal with v2 on a connect', async () => {
    const { service, started } = await renewals({});
    await service.startRefreshWorkflow('org-a', 'ch1', { refreshCron: true } as any);
    assert.deepEqual(started, [
      {
        name: 'refreshTokenWorkflowV2',
        options: {
          workflowId: 'refresh_ch1',
          args: [{ integrationId: 'ch1', organizationId: 'org-a' }],
          taskQueue: 'main',
          workflowIdConflictPolicy: 'TERMINATE_EXISTING',
        },
      },
    ]);

    assert.equal(
      await service.startRefreshWorkflow('org-a', 'ch2', {} as any),
      false,
    );
    assert.equal(started.length, 1);
  });

  it('sweeps only the providers with refreshCron, starting v2 only where none runs', async () => {
    const { service, listed, started } = await renewals(
      {
        renewing: [
          { id: 'ch1', organizationId: 'org-a' },
          { id: 'ch2', organizationId: 'org-b' },
          { id: 'ch3', organizationId: 'org-b' },
        ],
        other: [{ id: 'ch9', organizationId: 'org-a' }],
      },
      ['refresh_ch2'],
    );
    await service.resumeRefreshWorkflows();
    assert.deepEqual(listed, ['renewing']);
    // a start that fails leaves the others to go on
    assert.deepEqual(
      started.map(({ name, options }) => [
        name,
        options.workflowId,
        options.args[0].organizationId,
        options.workflowIdConflictPolicy,
      ]),
      [
        ['refreshTokenWorkflowV2', 'refresh_ch1', 'org-a', 'USE_EXISTING'],
        ['refreshTokenWorkflowV2', 'refresh_ch3', 'org-b', 'USE_EXISTING'],
      ],
    );
    for (const { options } of started) {
      assert.equal(options.taskQueue, 'main');
      assert.deepEqual(options.args, [
        {
          integrationId: options.workflowId.replace('refresh_', ''),
          organizationId: options.args[0].organizationId,
        },
      ]);
    }
  });
});
