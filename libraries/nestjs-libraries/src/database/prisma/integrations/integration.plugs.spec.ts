import 'reflect-metadata';
import assert from 'node:assert/strict';
import * as nodeModule from 'node:module';
import { tmpdir } from 'node:os';
import { afterEach, before, beforeEach, describe, it } from 'node:test';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { stripHtmlValidation } from '../../../../../helpers/src/utils/strip.html.validation.ts';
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

// Stands in for X: the price and the plug read the post the way X, Bluesky
// and Threads do, and nothing is posted.
const network = {
  creditCost: (op: any) => {
    if (op.type === 'plug-trigger') {
      priced = op.fields;
      stripHtmlValidation('normal', op.fields.post || '', true);
    }
    return 0;
  },
  autoPlugPost: async (
    _integration: unknown,
    _id: string,
    fields: Record<string, string>
  ) => {
    received = fields;
    stripHtmlValidation('normal', fields.post, true);
    return true;
  },
};

const runPlug = (fields: { name: string; value: string }[]) =>
  new IntegrationService(
    {
      getPlug: async () => ({
        id: 'plug-1',
        organizationId: 'org-1',
        plugFunction: 'autoPlugPost',
        data: JSON.stringify(fields),
        integration: {
          id: 'ch-1',
          name: 'Brand on X',
          providerIdentifier: 'x',
        },
      }),
    },
    {},
    { getSocialIntegration: () => network },
    {},
    {},
    {},
    {
      creditPricing: async () => 'v2',
      spend: async () => ({ charged: false }),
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
