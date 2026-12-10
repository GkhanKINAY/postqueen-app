import 'reflect-metadata';
import assert from 'node:assert/strict';
import * as nodeModule from 'node:module';
import { tmpdir } from 'node:os';
import { afterEach, before, beforeEach, describe, it } from 'node:test';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { plugPostText } from '../../../../../helpers/src/utils/strip.html.validation.ts';
import {
  MAX_PLUG_FIELD_LENGTH,
  PlugDto,
} from '../../../dtos/plugs/plug.dto.ts';

// As in integration.credits.spec.ts: tsx follows tsconfig's mapping of
// `file-type` and `mime` to their declarations, so the code the service and
// the providers import is pointed at the packages' own entries.
const entries: Record<string, string> = {
  'file-type': '../../../../../../node_modules/file-type/source/index.js',
  mime: '../../../../../../node_modules/mime/dist/src/index.js',
};
const canLoadService = typeof nodeModule.registerHooks === 'function';
if (canLoadService) {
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

let IntegrationService: any;
before(async () => {
  if (canLoadService) {
    ({ IntegrationService } = await import('./integration.service.ts'));
  }
});

let priced: Record<string, string> | undefined;
let received: Record<string, string> | undefined;
let receivedToken: string | undefined;
let spent: number;

// Stands in for X: the price and the plug read the post the way X, Bluesky
// and Threads do, and nothing is posted.
const network = {
  creditCost: (op: any) => {
    if (op.type === 'plug-trigger') {
      priced = op.fields;
      plugPostText(op.fields.post || '');
    }
    return 0;
  },
  autoPlugPost: async (
    integration: { token?: string },
    _id: string,
    fields: Record<string, string>
  ) => {
    receivedToken = integration.token;
    received = fields;
    plugPostText(fields.post);
    return true;
  },
};

// The channel's token as stored is not past its expiry, unless a test says.
const notExpired = { isExpired: () => false };

// The channel as it is stored after a failed renewal
let afterRenewal: Record<string, unknown>;

const runPlug = (
  fields: { name: string; value: string }[],
  refreshService: any = notExpired
) =>
  new IntegrationService(
    {
      getIntegrationById: async () => afterRenewal,
      getPlug: async () => ({
        id: 'plug-1',
        organizationId: 'org-1',
        plugFunction: 'autoPlugPost',
        data: JSON.stringify(fields),
        integration: {
          id: 'ch-1',
          name: 'Brand on X',
          providerIdentifier: 'x',
          token: 'stored-token',
          refreshToken: 'stored-refresh',
        },
      }),
    },
    {},
    { getSocialIntegration: () => network },
    {},
    refreshService,
    {},
    {
      creditPricing: async () => 'v2',
      spend: async () => {
        spent++;
        return { charged: false };
      },
    }
  ).processPlugs({
    plugId: 'plug-1',
    postId: 'x-100',
    delay: 0,
    totalRuns: 3,
    currentRun: 1,
  });

const KEYS = ['STORAGE_PROVIDER', 'UPLOAD_DIRECTORY'];
const previous = Object.fromEntries(KEYS.map((key) => [key, process.env[key]]));

beforeEach(() => {
  // The service builds its storage when constructed: keep it the local one.
  process.env.STORAGE_PROVIDER = 'local';
  process.env.UPLOAD_DIRECTORY = tmpdir();
  priced = undefined;
  received = undefined;
  receivedToken = undefined;
  spent = 0;
  afterRenewal = { id: 'ch-1', refreshNeeded: true, deletedAt: null };
});

afterEach(() => {
  for (const key of KEYS) {
    if (previous[key] === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = previous[key];
    }
  }
});

describe('The post an auto plug publishes', { skip: !canLoadService }, () => {
  it('reaches the price and the network as it was written', async () => {
    // The plug form is a textarea: LinkedIn pages post this text as it is,
    // so it must arrive with every character.
    const fields = [
      { name: 'likesAmount', value: '10' },
      { name: 'post', value: 'Thanks all <3 & use <your code> at checkout' },
    ];
    assert.equal(await runPlug(fields), true);
    assert.deepEqual(received, {
      likesAmount: '10',
      post: 'Thanks all <3 & use <your code> at checkout',
    });
    assert.deepEqual(priced, received);
  });

  it('is cut to what a field may be saved with when it was saved before the cap', async () => {
    assert.equal(MAX_PLUG_FIELD_LENGTH, 30_000);
    await runPlug([
      { name: 'likesAmount', value: '10' },
      { name: 'post', value: 'a'.repeat(60_000) },
    ]);
    assert.equal(received?.post, 'a'.repeat(30_000));
  });

  it('is read in bounded time whatever markup it holds', async () => {
    // Markup no editor writes, over ten times the cap: the conversion's time
    // grows faster than its length, so it must only ever see a capped field.
    const post = `<p>${'<a>x</a>'.repeat(40_000)}</p>`;
    const started = performance.now();
    assert.equal(
      await runPlug([
        { name: 'likesAmount', value: '10' },
        { name: 'post', value: post },
      ]),
      true
    );
    const took = performance.now() - started;
    assert.ok(took < 1500, `took ${Math.round(took)} ms`);
  });
});

// An X token on OAuth 2.0 lasts two hours and a plug runs every six, so the
// plug renews it first, the way a channel's analytics does.
describe('A plug on a channel whose token ran out', { skip: !canLoadService }, () => {
  const fields = [
    { name: 'likesAmount', value: '10' },
    { name: 'post', value: 'Thanks all' },
  ];

  it('acts with the renewed token', async () => {
    const renewed: string[] = [];
    assert.equal(
      await runPlug(fields, {
        isExpired: () => true,
        refresh: async (channel: { id: string }) => {
          renewed.push(channel.id);
          return { accessToken: 'renewed-token', refreshToken: 'renewed-refresh' };
        },
      }),
      true
    );
    assert.deepEqual(renewed, ['ch-1']);
    assert.equal(receivedToken, 'renewed-token');
  });

  it('ends, unpaid and without acting, when the token cannot be renewed', async () => {
    assert.equal(
      await runPlug(fields, {
        isExpired: () => true,
        refresh: async () => false,
      }),
      true
    );
    assert.equal(received, undefined);
    assert.equal(spent, 0);
  });

  // The network did not answer the renewal: nothing flagged the channel, so
  // the next run tries again.
  it('waits for its next run, unpaid, when the renewal was not answered', async () => {
    afterRenewal = {
      id: 'ch-1',
      refreshNeeded: false,
      inBetweenSteps: false,
      deletedAt: null,
    };
    assert.equal(
      await runPlug(fields, {
        isExpired: () => true,
        refresh: async () => false,
      }),
      false
    );
    assert.equal(received, undefined);
    assert.equal(spent, 0);
  });

  it('acts with the stored token while it lasts', async () => {
    await runPlug(fields);
    assert.equal(receivedToken, 'stored-token');
  });
});

describe('A plug field on save', () => {
  const plug = (value: string) =>
    plainToInstance(PlugDto, {
      func: 'autoPlugPost',
      fields: [
        { name: 'likesAmount', value: '10' },
        { name: 'post', value },
      ],
    });

  it('may be as long as the cap', async () => {
    assert.deepEqual(
      await validate(plug('a'.repeat(MAX_PLUG_FIELD_LENGTH))),
      []
    );
  });

  it('is refused past it', async () => {
    const errors = await validate(plug('a'.repeat(MAX_PLUG_FIELD_LENGTH + 1)));
    assert.equal(errors.length, 1);
    assert.equal(errors[0].property, 'fields');
    assert.ok(errors[0].children?.[0]?.children?.[0]?.constraints?.maxLength);
  });
});

describe('Saving a plug', { skip: !canLoadService }, () => {
  // The workspace's own channels, as getIntegrationByIdNotDeleted finds
  // them: ch-1 is live, ch-removed was removed and ch-other belongs to
  // another workspace.
  const channels: Record<string, { organizationId: string; deletedAt: Date | null }> = {
    'ch-1': { organizationId: 'org-1', deletedAt: null },
    'ch-removed': { organizationId: 'org-1', deletedAt: new Date() },
    'ch-other': { organizationId: 'org-2', deletedAt: null },
  };
  let written: unknown[];
  const save = (integrationId: string) =>
    new IntegrationService(
      {
        getIntegrationByIdNotDeleted: async (org: string, id: string) => {
          const channel = channels[id];
          return channel &&
            channel.organizationId === org &&
            !channel.deletedAt
            ? { id, ...channel }
            : null;
        },
        createOrUpdatePlug: async (...args: unknown[]) => {
          written.push(args);
          return { activated: true };
        },
      },
      {},
      {},
      {},
      notExpired,
      {},
      {}
    ).createOrUpdatePlug('org-1', integrationId, {
      func: 'autoPlugPost',
      fields: [{ name: 'post', value: 'Thanks all' }],
    });

  beforeEach(() => {
    written = [];
  });

  it("writes it for one of the workspace's channels", async () => {
    assert.deepEqual(await save('ch-1'), { activated: true });
    assert.equal(written.length, 1);
  });

  for (const [what, id] of [
    ["another workspace's channel", 'ch-other'],
    ['a removed channel', 'ch-removed'],
    ['a channel that does not exist', 'ch-none'],
  ]) {
    it(`answers 404 for ${what}, and writes nothing`, async () => {
      await assert.rejects(save(id), (err: any) => err?.getStatus?.() === 404);
      assert.deepEqual(written, []);
    });
  }
});
