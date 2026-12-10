import 'reflect-metadata';
import assert from 'node:assert/strict';
import * as nodeModule from 'node:module';
import { before, describe, it } from 'node:test';

// As in integration.removed-provider.spec.ts: tsx follows tsconfig's mapping
// of `file-type` and `mime` to their declarations, so the code the providers
// import is pointed at the packages' own entries. On a Node without
// registerHooks the spec is skipped rather than failed.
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

let IntegrationManager: any;
let socialIntegrationList: { identifier: string }[];
before(async () => {
  if (canLoad) {
    ({ IntegrationManager, socialIntegrationList } = await import(
      './integration.manager.ts'
    ));
  }
});

// What POST /integrations/function may run on each network: the lookups the
// app's settings components call, and the provider's @Tool methods. Every
// provider inherits `mention` (the editor's @-lookup, /integrations/mentions).
const CALLABLE: Record<string, string[]> = {
  x: ['subscriptionInfo'],
  linkedin: ['company'],
  // The page's own list of companies, and the person's company lookup it
  // inherits: the editor offers it for both LinkedIn channels.
  'linkedin-page': ['companies', 'company'],
  instagram: ['pages', 'audioSearch'],
  facebook: ['pages'],
  youtube: ['pages'],
  gmb: ['pages'],
  tumblr: ['pages'],
  tiktok: ['creatorInfo'],
  'tiktok-business': ['creatorInfo', 'musicSearch', 'locationSearch'],
  pinterest: ['boards'],
  dribbble: ['teams'],
  discord: ['channels'],
  slack: ['channels'],
  lemmy: ['subreddits'],
  wrapcast: ['subreddits'],
  wordpress: ['postTypes', 'categoriesList', 'tagsList', 'publishStatuses'],
  listmonk: ['list', 'templates'],
  skool: ['groups', 'label'],
  whop: ['companies', 'experiences'],
  mewe: ['groups'],
  devto: ['tags', 'organizations'],
  hashnode: ['tags', 'tagsList', 'publications'],
};

// Every method a provider has, its own and inherited, but the constructor.
const methodsOf = (provider: object) => {
  const names = new Set<string>();
  for (
    let proto = Object.getPrototypeOf(provider);
    proto && proto !== Object.prototype;
    proto = Object.getPrototypeOf(proto)
  ) {
    for (const name of Object.getOwnPropertyNames(proto)) {
      if (
        name !== 'constructor' &&
        typeof (provider as Record<string, unknown>)[name] === 'function'
      ) {
        names.add(name);
      }
    }
  }
  return [...names];
};

describe(
  'Provider methods the dashboard may run by name',
  { skip: !canLoad },
  () => {
    it('are exactly the marked lookups and @Tool methods, on every network', () => {
      const manager = new IntegrationManager();
      for (const provider of socialIntegrationList) {
        const callable = methodsOf(provider)
          .filter((name) =>
            manager.isDashboardCallable(provider.identifier, name)
          )
          .sort();
        assert.deepEqual(
          callable,
          ['mention', ...(CALLABLE[provider.identifier] || [])].sort(),
          provider.identifier
        );
      }
    });

    it('refuses what publishes, reads analytics, handles tokens or answers automations', () => {
      const manager = new IntegrationManager();
      for (const name of [
        'post',
        'comment',
        'analytics',
        'refreshToken',
        'authenticate',
        'exchangeToken',
        'automationDm',
        'automationReply',
        'subscribeToAutomations',
        'autoRepostPost',
        'revokeAccess',
        'constructor',
      ]) {
        for (const provider of socialIntegrationList) {
          assert.equal(
            manager.isDashboardCallable(provider.identifier, name),
            false,
            `${provider.identifier}.${name}`
          );
        }
      }
    });

    it('matches a name only on the network whose method is marked', () => {
      const manager = new IntegrationManager();
      assert.equal(manager.isDashboardCallable('pinterest', 'boards'), true);
      assert.equal(manager.isDashboardCallable('x', 'boards'), false);
      assert.equal(manager.isDashboardCallable('facebook', 'pages'), true);
      assert.equal(
        manager.isDashboardCallable('instagram-standalone', 'pages'),
        false
      );
      // An override stays callable: X answers mentions with its own method.
      assert.equal(manager.isDashboardCallable('x', 'mention'), true);
      assert.equal(manager.isDashboardCallable('gone', 'mention'), false);
    });
  }
);

// A read the platform refuses (analytics, a post's statistics or link) is
// not followed by a refresh for a provider that says cannotRefreshToken, so
// the read never flags its channel. A provider whose token never expires has
// nothing to renew it with either, and has to say so too.
describe(
  'providers whose token never expires',
  { skip: !canLoad && 'needs Node 22.15+ for registerHooks' },
  () => {
    it('say they cannot renew a token, and answer none when asked', async () => {
      const lasting = socialIntegrationList.filter(
        (provider: any) => provider.tokenNeverExpires
      ) as any[];
      assert.deepEqual(
        lasting.map((provider) => provider.identifier).sort(),
        ['facebook', 'instagram']
      );
      for (const provider of lasting) {
        assert.equal(provider.cannotRefreshToken, true, provider.identifier);
        assert.equal(
          (await provider.refreshToken('refresh')).accessToken,
          '',
          provider.identifier
        );
      }
    });
  }
);
