import 'reflect-metadata';
import assert from 'node:assert/strict';
import * as nodeModule from 'node:module';
import { after, before, describe, it } from 'node:test';

// As in no.auth.integrations.controller.spec.ts: tsx follows tsconfig's
// mapping of `file-type`, `mime` and `@casl/ability` to their declarations,
// so the code the service imports is pointed at the packages' own entries. On
// a Node without registerHooks the spec is skipped rather than failed.
const entries: Record<string, string> = {
  'file-type': '../../../../../../node_modules/file-type/source/index.js',
  mime: '../../../../../../node_modules/mime/dist/src/index.js',
  '@casl/ability':
    '../../../../../../node_modules/@casl/ability/dist/cjs/index.cjs',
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

let PermissionsService: any;
let AuthorizationActions: any;
let Sections: any;
const KEYS = ['STRIPE_PUBLISHABLE_KEY', 'STRIPE_SECRET_KEY'];
const previous = Object.fromEntries(KEYS.map((key) => [key, process.env[key]]));
before(async () => {
  process.env.DATABASE_URL ||= 'postgresql://spec:spec@127.0.0.1:1/spec';
  if (!canLoad) {
    return;
  }
  ({ PermissionsService } = await import('./permissions.service.ts'));
  ({ AuthorizationActions, Sections } =
    await import('./permission.exception.class.ts'));
});
after(() => {
  for (const key of KEYS) {
    if (previous[key] === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = previous[key];
    }
  }
});

const billing = (on: boolean) => {
  for (const key of KEYS) {
    if (on) {
      process.env[key] = `${key}-spec`;
    } else {
      delete process.env[key];
    }
  }
};

type Channel = { id: string; internalId: string; refreshNeeded?: boolean };

// A workspace on a plan of `totalChannels` channels that has `channels`
const permissions = (channels: Channel[], totalChannels = 2) =>
  new PermissionsService(
    {
      getSubscriptionByOrganizationId: async () => ({
        subscriptionTier: 'STANDARD',
        totalChannels,
      }),
      isFoundingFeeOverdue: async () => false,
    },
    {},
    {
      getIntegrationsList: async () => channels,
      getIntegrationByInternalId: async (_org: string, internalId: string) =>
        channels.find((c) => c.internalId === internalId) ?? null,
      getIntegrationByIdNotDeleted: async (_org: string, id: string) =>
        channels.find((c) => c.id === id) ?? null,
    },
    {},
  );

const canAddChannel = async (
  service: any,
  refresh?: string,
): Promise<boolean> =>
  (
    await service.check(
      'org',
      new Date(),
      'USER',
      [[AuthorizationActions.Create, Sections.CHANNEL]],
      refresh,
    )
  ).can(AuthorizationActions.Create, Sections.CHANNEL);

const full = [
  { id: 'row-1', internalId: 'account-1' },
  { id: 'row-2', internalId: 'account-2' },
];

describe('PermissionsService and the channel limit', { skip: !canLoad }, () => {
  it('lets a reconnect at the limit through, named by its internal id (Channels page) or its row id (public API)', async () => {
    billing(true);
    for (const refresh of ['account-1', 'row-1']) {
      assert.equal(
        await canAddChannel(permissions(full), refresh),
        true,
        refresh,
      );
    }
  });

  it('counts a ?refresh= that names no channel of the workspace as a new channel', async () => {
    billing(true);
    assert.equal(await canAddChannel(permissions(full), 'account-9'), false);
    assert.equal(await canAddChannel(permissions(full)), false);
  });

  it('counts how many channels are left without the disconnected ones', async () => {
    billing(true);
    assert.equal(await permissions(full, 3).channelsLeft('org'), 1);
    assert.equal(
      await permissions(
        [
          ...full,
          { id: 'row-3', internalId: 'account-3', refreshNeeded: true },
        ],
        3,
      ).channelsLeft('org'),
      1,
    );
    assert.equal(await permissions(full, 1).channelsLeft('org'), -1);
  });

  it('has no limit when billing is off', async () => {
    billing(false);
    assert.equal(await permissions(full, 0).channelsLeft('org'), undefined);
    assert.equal(await canAddChannel(permissions(full, 0)), true);
  });
});

// Billing off lifts the plan's limits, not the roles.
const can = async (
  role: 'USER' | 'ADMIN' | 'SUPERADMIN',
  section: string,
): Promise<boolean> =>
  (
    await permissions(full).check('org', new Date(), role, [
      [AuthorizationActions.Create, section],
    ])
  ).can(AuthorizationActions.Create, section);

describe('PermissionsService and the admin role', { skip: !canLoad }, () => {
  for (const on of [true, false]) {
    const mode = on ? 'billing on' : 'billing off';

    it(`refuses a plain member what only an admin may do (${mode})`, async () => {
      billing(on);
      assert.equal(await can('USER', Sections.ADMIN), false);
    });

    it(`lets an admin and the owner act (${mode})`, async () => {
      billing(on);
      assert.equal(await can('ADMIN', Sections.ADMIN), true);
      assert.equal(await can('SUPERADMIN', Sections.ADMIN), true);
    });
  }

  it('still grants a member every plan section with billing off', async () => {
    billing(false);
    for (const section of [
      Sections.TEAM_MEMBERS,
      Sections.WEBHOOKS,
      Sections.AI,
      Sections.AUTOPOST,
    ]) {
      assert.equal(await can('USER', section), true, section);
    }
  });

  it('asks for every section a route names: a member is refused the route', async () => {
    billing(false);
    const ability = await permissions(full).check('org', new Date(), 'USER', [
      [AuthorizationActions.Create, Sections.TEAM_MEMBERS],
      [AuthorizationActions.Create, Sections.ADMIN],
    ]);
    assert.equal(
      ability.can(AuthorizationActions.Create, Sections.TEAM_MEMBERS),
      true,
    );
    assert.equal(ability.can(AuthorizationActions.Create, Sections.ADMIN), false);
  });
});
