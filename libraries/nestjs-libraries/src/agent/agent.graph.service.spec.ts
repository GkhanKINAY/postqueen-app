import 'reflect-metadata';
import assert from 'node:assert/strict';
import * as nodeModule from 'node:module';
import { tmpdir } from 'node:os';
import { before, beforeEach, describe, it } from 'node:test';
import { HttpException } from '@nestjs/common';
import { insufficientCredits } from '../database/prisma/credits/credits.repository.ts';
import { AI_FIXED_CREDIT_COSTS_PROPOSAL } from '../database/prisma/subscriptions/pricing.ts';

// tsconfig maps these packages to their type declarations for tsc, and tsx
// follows that mapping at run time, so the service would load a .d.ts. Point
// them at the packages' own entries instead, as create.post.spec.ts does.
// registerHooks arrived in Node 22.15; on an older 22 the spec is skipped
// rather than failed.
const entries: Record<string, string> = {
  '@langchain/langgraph/prebuilt':
    '../../../../node_modules/@langchain/langgraph/dist/prebuilt/index.cjs',
  'file-type': '../../../../node_modules/file-type/source/index.js',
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

let AgentGraphService: any;
let generatorSchemas: any;
let insertSchemas: any;
let autopostSchemas: any;
let openaiSchemas: any;
before(async () => {
  // The service builds its storage when it is made; nothing is stored here.
  process.env.UPLOAD_DIRECTORY ||= tmpdir();
  if (canLoadService) {
    generatorSchemas = await import('./agent.graph.service.ts');
    ({ AgentGraphService } = generatorSchemas);
    insertSchemas = await import('./agent.graph.insert.service.ts');
    autopostSchemas = await import(
      '../database/prisma/autopost/autopost.service.ts'
    );
    openaiSchemas = await import('../openai/openai.service.ts');
  }
});

let balance: number;
let calls: unknown[][];

const credits = {
  // The list subscriptions sold before v2 keep.
  async creditPricing() {
    return 'legacy';
  },
  async assertAvailable(org: string, amount: number) {
    calls.push(['assert', org, amount]);
    if (amount > balance) {
      throw insufficientCredits(amount, balance);
    }
  },
  async spend(org: string, spend: { key: string; amount: number }) {
    if (spend.amount > balance) {
      throw insufficientCredits(spend.amount, balance);
    }
    calls.push(['spend', org, spend.key, spend.amount]);
    return { id: 'spend', charged: true };
  },
  async refund(org: string, key: string) {
    calls.push(['refund', org, key]);
    return true;
  },
  async withCredits(org: string, spend: { key: string; amount: number }) {
    if (spend.amount > balance) {
      throw insufficientCredits(spend.amount, balance);
    }
    calls.push(['spend', org, spend.key, spend.amount]);
    return [{ content: 'Post', image: 'data' }];
  },
};

// Outages are classified for the alerts channel; none is sent from a spec.
const alerts = { alertAiVendorOutage: () => undefined };
const service = () => new AgentGraphService({}, {}, credits, {}, alerts);
const body = (format: string, isPicture: boolean) => ({
  research: 'Our spring launch',
  format,
  tone: 'company',
  isPicture,
});

beforeEach(() => {
  balance = 1000;
  calls = [];
});

describe('The AI post generator and credits', { skip: !canLoadService }, () => {
  it('is refused up front for the text and the fewest pictures its format can have', async () => {
    const { generator, generatorPicture } = AI_FIXED_CREDIT_COSTS_PROPOSAL.legacy;
    await service().assertCredits('org-1', body('one_long', false));
    await service().assertCredits('org-1', body('one_short', true));
    await service().assertCredits('org-1', body('thread_long', true));
    assert.deepEqual(
      calls.map((c) => c[2]),
      [
        generator,
        generator + generatorPicture,
        generator + 2 * generatorPicture,
      ]
    );

    balance = generator;
    await assert.rejects(
      service().assertCredits('org-1', body('one_short', true)),
      (err) => err instanceof HttpException && err.getStatus() === 402
    );
  });

  it('charges the text before the run and hands the run back whole if it fails', async () => {
    const generator = service();
    // Pictures are charged part way through a run, so their key goes back
    // too; a key never charged hands back nothing.
    generator.run = async function* () {
      yield { name: 'agent' };
      throw new Error('model down');
    };
    const events: unknown[] = [];
    await assert.rejects(async () => {
      for await (const event of generator.start(
        'org-1',
        body('one_short', false)
      )) {
        events.push(event);
      }
    }, /model down/);
    assert.deepEqual(events, [{ name: 'agent' }]);
    const [spend, ...refunds] = calls;
    assert.equal(spend[0], 'spend');
    assert.match(spend[2] as string, /^generator:/);
    assert.equal(spend[3], AI_FIXED_CREDIT_COSTS_PROPOSAL.legacy.generator);
    assert.deepEqual(refunds, [
      ['refund', 'org-1', spend[2]],
      ['refund', 'org-1', `${spend[2]}:pictures`],
    ]);
  });

  it("answers with the run's own error when a refund cannot be written", async () => {
    const generator = new AgentGraphService(
      {},
      {},
      {
        ...credits,
        async refund() {
          throw new Error('database down');
        },
      },
      {},
      alerts
    );
    generator.run = async function* () {
      throw new Error('model down');
    };
    await assert.rejects(async () => {
      for await (const _ of generator.start(
        'org-1',
        body('one_short', false)
      )) {
        /** drain **/
      }
    }, /model down/);
  });

  it('keeps the charge of a run that finishes', async () => {
    const generator = service();
    generator.run = async function* () {
      yield { name: 'post-time' };
    };
    for await (const _ of generator.start('org-1', body('one_short', false))) {
      /** drain **/
    }
    assert.deepEqual(
      calls.map((c) => c[0]),
      ['spend']
    );
  });

  it('charges one picture per post, once their number is known, and hands them back if they are not saved', async () => {
    const generator = service();
    const state = {
      orgId: 'org-1',
      creditKey: 'generator:abc',
      isPicture: true,
      content: [
        { content: 'One', prompt: 'a' },
        { content: 'Two', prompt: 'b' },
        { content: 'Three', prompt: 'c' },
      ],
    };
    await generator.generatePictures(state);
    assert.deepEqual(calls, [
      [
        'spend',
        'org-1',
        'generator:abc:pictures',
        3 * AI_FIXED_CREDIT_COSTS_PROPOSAL.legacy.generatorPicture,
      ],
    ]);

    calls = [];
    generator.savePictures = async () => {
      throw new Error('storage down');
    };
    await assert.rejects(generator.uploadPictures(state), /storage down/);
    assert.deepEqual(calls, [['refund', 'org-1', 'generator:abc:pictures']]);
  });

  it('saves its pictures as made with AI', async () => {
    const saved: unknown[][] = [];
    const generator = new AgentGraphService(
      {},
      {
        async saveGeneratedFile(...args: unknown[]) {
          saved.push(args);
          return { id: 'media-1', path: args[2], aiGenerated: true };
        },
      },
      credits
    );
    const { content } = await generator.uploadPictures({
      orgId: 'org-1',
      creditKey: 'generator:abc',
      content: [
        { content: 'One', image: 'https://cdn.example/one.png', imageSize: 2048 },
      ],
    });
    assert.deepEqual(saved, [
      ['org-1', 'one.png', 'https://cdn.example/one.png', 2048],
    ]);
    assert.equal(content[0].image.aiGenerated, true);
  });

  // The library shows each file's size; a picture is stored as the model's
  // bytes, so their count is known before it is stored.
  it('carries the size of each picture it stores to its library row', async () => {
    const picture = Buffer.alloc(3000, 0x41);
    const generator = new AgentGraphService(
      {},
      {},
      { ...credits, withCredits: async (_org: string, _spend: unknown, work: () => unknown) => work() },
      { generateImage: async () => picture.toString('base64') },
      alerts
    );
    generator.storage = { uploadSimple: async () => 'https://cdn.example/one.png' };
    const { content } = await generator.generatePictures({
      orgId: 'org-1',
      creditKey: 'generator:abc',
      isPicture: true,
      content: [{ content: 'One', prompt: 'a' }],
    });
    assert.deepEqual(content, [
      {
        content: 'One',
        prompt: 'a',
        image: 'https://cdn.example/one.png',
        imageSize: picture.length,
      },
    ]);
  });

  it('finishes without pictures when the balance cannot pay for them all', async () => {
    // The text is written and paid for; a balance spent elsewhere meanwhile
    // costs the run its pictures, not the run.
    balance = 2 * AI_FIXED_CREDIT_COSTS_PROPOSAL.legacy.generatorPicture;
    const state = {
      orgId: 'org-1',
      creditKey: 'generator:abc',
      isPicture: true,
      content: [
        { content: 'One', prompt: 'a' },
        { content: 'Two', prompt: 'b' },
        { content: 'Three', prompt: 'c' },
      ],
    };
    assert.deepEqual(await service().generatePictures(state), {});
    assert.deepEqual(calls, []);
  });
});

// Categories, topics and hooks come from the popular posts table, which can
// be empty (a new install has no rows). The model is not asked to pick one
// of no categories then; the run goes on without them.
describe('The AI post generator without popular posts', { skip: !canLoadService }, () => {
  const emptyPosts = () => {
    const asked: string[] = [];
    return {
      asked,
      posts: {
        async findAllExistingCategories() {
          asked.push('categories');
          return [];
        },
        async findAllExistingTopicsOfCategory() {
          asked.push('topics');
          return [];
        },
        async findPopularPosts() {
          asked.push('popular');
          return [];
        },
      },
    };
  };

  it('skips the category, topic and popular posts steps', async () => {
    const { asked, posts } = emptyPosts();
    const generator = new AgentGraphService(posts, {}, credits);
    const state = { fresearch: 'research', orgId: 'org-1' };
    const { category } = await generator.findCategories(state);
    assert.equal(category, null);
    assert.deepEqual(await generator.findTopic({ ...state, category }), {
      topic: null,
    });
    assert.deepEqual(
      await generator.findPopularPosts({ ...state, category }),
      { popularPosts: [] }
    );
    assert.deepEqual(asked, ['categories']);
  });
});

// Strict structured outputs refuse a schema with a property left out of
// `required` or a length bound on a string, so a field the model may leave
// empty is nullable and a length is checked in code. Converted the way each
// client does it on the wire: LangChain's ChatOpenAI for the generator, the
// insert graph and autopost, the OpenAI SDK's zodResponseFormat for
// OpenaiService.
describe('Structured outputs sent to the model', { skip: !canLoadService }, () => {
  const assertStrict = (schema: any, path: string) => {
    if (!schema || typeof schema !== 'object') {
      return;
    }
    assert.ok(!('maxLength' in schema) && !('minLength' in schema), path);
    if (schema.properties) {
      assert.deepEqual(
        [...(schema.required || [])].sort(),
        Object.keys(schema.properties).sort(),
        path
      );
      assert.equal(schema.additionalProperties, false, path);
    }
    for (const [key, value] of Object.entries(schema)) {
      assertStrict(value, `${path}.${key}`);
    }
  };

  it('list every property as required, and bound no string length', async () => {
    const { ChatOpenAI } = await import('@langchain/openai');
    const { zodResponseFormat } = await import('openai/helpers/zod');
    const langchain: any = new ChatOpenAI({
      model: 'gpt-6.2-sol',
      apiKey: 'sk-spec',
    });
    const viaLangChain = (name: string, schema: any) => {
      const format = langchain._getResponseFormat({
        type: 'json_schema',
        json_schema: { name, schema },
      });
      assert.equal(format.json_schema.strict, true, name);
      assertStrict(format.json_schema.schema, name);
    };
    const viaOpenAI = (name: string, schema: any) => {
      const format = zodResponseFormat(schema, name);
      assert.equal(format.json_schema.strict, true, name);
      assertStrict(format.json_schema.schema, name);
    };

    viaLangChain('category', generatorSchemas.category);
    viaLangChain('topic', generatorSchemas.topic);
    viaLangChain('hook', generatorSchemas.hook);
    for (const format of ['one_short', 'one_long', 'thread_short', 'thread_long']) {
      for (const isPicture of [true, false]) {
        viaLangChain(
          `content ${format} ${isPicture}`,
          generatorSchemas.contentZod(isPicture, format)
        );
      }
    }
    viaLangChain('insert category', insertSchemas.category);
    viaLangChain('insert topic', insertSchemas.topic);
    viaLangChain('insert hook', insertSchemas.hook);
    viaLangChain('autopost content', autopostSchemas.generateContent);
    viaLangChain('autopost picture', autopostSchemas.dallePrompt);
    viaOpenAI('clipsPrompt', openaiSchemas.ClipsPrompt);
    viaOpenAI('picturePrompt', openaiSchemas.PicturePrompt);
    viaOpenAI('voice', openaiSchemas.VoicePrompt);
    viaOpenAI('separatePosts', openaiSchemas.SeparatePostsPrompt);
    viaOpenAI('separatePost', openaiSchemas.SeparatePostPrompt);
    viaOpenAI('slides', openaiSchemas.SlidesPrompt);
    viaOpenAI('wordProblemAnswer', openaiSchemas.WordProblemAnswer);
  });
});

// OpenAI asks every request to say which end user it is for, hashed. One
// LangChain model serves every organization's runs, so each call builds its
// own with the run's organization.
describe('The generator tells OpenAI who a run is for', { skip: !canLoadService }, () => {
  it('sends the hashed organization as safety_identifier', async () => {
    const { HumanMessage } = await import('@langchain/core/messages');
    const { createHash } = await import('node:crypto');
    const realFetch = globalThis.fetch;
    const sent: any[] = [];
    globalThis.fetch = (async (_url: unknown, init: any) => {
      sent.push(JSON.parse(init.body));
      return new Response(JSON.stringify({ error: { message: 'stop here' } }), {
        status: 400,
        headers: { 'content-type': 'application/json' },
      });
    }) as typeof fetch;
    try {
      await service()
        .startCall({ orgId: 'org-1', messages: [new HumanMessage('Spring')] })
        .catch(() => undefined);
    } finally {
      globalThis.fetch = realFetch;
    }
    assert.equal(sent.length, 1);
    assert.equal(
      sent[0].safety_identifier,
      createHash('sha256').update('org-1').digest('hex')
    );
    assert.deepEqual(sent[0].reasoning, { effort: 'low' });
  });
});
