import 'reflect-metadata';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { beforeEach, describe, it } from 'node:test';
import { HttpException } from '@nestjs/common';
import { Agent } from '@mastra/core/agent';
import { RequestContext } from '@mastra/core/di';
import { createTool } from '@mastra/core/tools';
import { z } from 'zod';
import { Memory } from '@mastra/memory';
import { InMemoryStore } from '@mastra/core/storage';
import { CopilotCreditsService } from './copilot.credits.service.ts';
import {
  COPILOT_MESSAGE_MAX_CHARS,
  COPILOT_MESSAGE_WIRE_MAX_CHARS,
} from '../../../helpers/src/utils/copilot.context.ts';
import { runWithContext } from './async.storage.ts';
import { insufficientCredits } from '../database/prisma/credits/credits.repository.ts';
import {
  LLM_CONTINUATION_FLOOR,
  LLM_TURN_MINIMUM,
  llmCreditCost,
} from '../database/prisma/subscriptions/pricing.ts';

const usage = (input: number, output: number, cached = 0) => ({
  inputTokens: {
    total: input,
    noCache: input - cached,
    cacheRead: cached,
    cacheWrite: 0,
  },
  outputTokens: { total: output, text: output, reasoning: 0 },
});

// Two model calls, the way a Copilot turn goes: a tool call, then the reply.
const turn = (first = 'resp_1', second = 'resp_2') => [
  [
    { type: 'stream-start', warnings: [] },
    {
      type: 'response-metadata',
      id: first,
      modelId: 'gpt-5.2-2025-12-11',
      timestamp: new Date(),
    },
    {
      type: 'tool-call',
      toolCallId: 'call_1',
      toolName: 'lookup',
      input: '{}',
    },
    {
      type: 'finish',
      usage: usage(1000, 200),
      finishReason: { unified: 'tool-calls', raw: 'tool_calls' },
    },
  ],
  [
    { type: 'stream-start', warnings: [] },
    {
      type: 'response-metadata',
      id: second,
      modelId: 'gpt-5.2-2025-12-11',
      timestamp: new Date(),
    },
    { type: 'text-start', id: 't1' },
    { type: 'text-delta', id: 't1', delta: 'Scheduled.' },
    { type: 'text-end', id: 't1' },
    {
      type: 'finish',
      usage: usage(1500, 100),
      finishReason: { unified: 'stop', raw: 'stop' },
    },
  ],
];

// A model that answers each call with the next step, streamed (`stream`) or
// whole (`generate`).
const fakeModel = (steps: any[][]) => {
  let call = 0;
  return {
    specificationVersion: 'v3',
    provider: 'openai.responses',
    modelId: 'gpt-5.2',
    supportedUrls: {},
    async doGenerate(options: any) {
      modelOptions.push(options);
      const parts = steps[call++];
      const meta = parts.find((p) => p.type === 'response-metadata');
      const finish = parts.find((p) => p.type === 'finish');
      return {
        content: parts
          .filter((p) => p.type === 'tool-call' || p.type === 'text-delta')
          .map((p) =>
            p.type === 'text-delta' ? { type: 'text', text: p.delta } : p
          ),
        finishReason: finish.finishReason,
        usage: finish.usage,
        response: {
          id: meta.id,
          modelId: meta.modelId,
          timestamp: meta.timestamp,
        },
        warnings: [],
      };
    },
    async doStream(options: any) {
      modelOptions.push(options);
      const parts = steps[call++];
      return {
        stream: new ReadableStream({
          start(controller) {
            parts.forEach((part) => controller.enqueue(part));
            // A step with no finish is still streaming when it is stopped.
            if (parts.some((part) => part.type === 'finish')) {
              controller.close();
            }
          },
        }),
      };
    },
  } as any;
};

let charges: {
  org: string;
  key: string;
  model?: string | null;
  inputTokens: number;
  outputTokens: number;
  action: string;
}[];
let calls: string[];
let checks: string[];
let balance: number;
let failCharges: boolean;
let modelOptions: any[];

// The credits service with its ledger faked: a key is charged once, the way
// the real one's unique (organizationId, idempotencyKey) makes it.
const credits = () => ({
  async creditPricing() {
    return 'legacy';
  },
  async assertLlmTurn(org: string, continuation = false, pending?: number) {
    // Before a run; the checks between its steps pass what is owed.
    if (pending === undefined) {
      checks.push(org);
    }
    const left = balance - (pending || 0);
    if (left < (continuation ? LLM_CONTINUATION_FLOOR : LLM_TURN_MINIMUM)) {
      throw insufficientCredits(LLM_TURN_MINIMUM, left);
    }
  },
  async chargeLlm(org: string, usage: any) {
    if (failCharges) {
      throw new Error('database down');
    }
    calls.push(usage.key);
    if (!charges.some((c) => c.org === org && c.key === usage.key)) {
      charges.push({ org, ...usage });
      balance -= llmCreditCost(
        'legacy',
        usage.model,
        usage.inputTokens,
        usage.outputTokens,
        usage.cachedInputTokens
      );
    }
    return { id: 'spend', charged: true };
  },
});

// The agent as load.tools.service builds it, with the model faked.
const agentFor = (steps: unknown[][]) =>
  new Agent({
    id: 'postqueen',
    name: 'postqueen',
    instructions: 'spec',
    model: fakeModel(steps),
    defaultOptions: ({ requestContext }) =>
      new CopilotCreditsService(credits() as any).runOptions(requestContext),
    tools: {
      lookup: createTool({
        id: 'lookup',
        description: 'spec',
        inputSchema: z.object({}),
        execute: async () => ({ ok: true }),
      }),
    },
  });

const appContext = (organization: object | null) => {
  const context = new RequestContext();
  if (organization) {
    context.set('organization', JSON.stringify(organization));
  }
  context.set('ui', 'true');
  return context;
};

beforeEach(() => {
  charges = [];
  calls = [];
  checks = [];
  balance = 500;
  failCharges = false;
  modelOptions = [];
});

describe('Copilot runs are charged by the tokens of each model call', () => {
  it('charges every call of a run once, by its own usage and response id', async () => {
    await agentFor(turn()).generate('Schedule it', {
      requestContext: appContext({ id: 'org-1' }),
    });
    assert.deepEqual(
      charges.map(({ org, key, model, inputTokens, outputTokens, action }) => ({
        org,
        key,
        model,
        inputTokens,
        outputTokens,
        action,
      })),
      [
        {
          org: 'org-1',
          key: 'llm:resp_1',
          model: 'gpt-5.2',
          inputTokens: 1000,
          outputTokens: 200,
          action: 'copilot',
        },
        {
          org: 'org-1',
          key: 'llm:resp_2',
          model: 'gpt-5.2',
          inputTokens: 1500,
          outputTokens: 100,
          action: 'copilot',
        },
      ]
    );
  });

  it('charges a streamed run the same way', async () => {
    const output = await agentFor(turn()).stream('Schedule it', {
      requestContext: appContext({ id: 'org-1' }),
    });
    await output.consumeStream();
    assert.deepEqual(
      charges.map((c) => [c.key, c.inputTokens, c.outputTokens]),
      [
        ['llm:resp_1', 1000, 200],
        ['llm:resp_2', 1500, 100],
      ]
    );
  });

  it('charges the calls a run stopped by the person already made', async () => {
    // Stopped while the reply streams: Mastra ends such a run with no usage
    // at all, so a charge taken at the end would make the whole turn free.
    const steps = turn();
    steps[1] = steps[1].filter((part: any) => part.type !== 'finish');
    const stop = new AbortController();
    const output = await agentFor(steps).stream('Schedule it', {
      requestContext: appContext({ id: 'org-1' }),
      abortSignal: stop.signal,
    });
    const reader = output.fullStream.getReader();
    while (!charges.length) {
      const { done } = await reader.read();
      assert.ok(!done, 'the first call should be charged before the run ends');
    }
    stop.abort();
    while (!(await reader.read()).done) {
      /** drain **/
    }
    assert.deepEqual(
      charges.map((c) => [c.key, c.inputTokens, c.outputTokens]),
      [['llm:resp_1', 1000, 200]]
    );
  });

  it('still answers when a charge cannot be written', async () => {
    failCharges = true;
    const result = await agentFor(turn()).generate('Schedule it', {
      requestContext: appContext({ id: 'org-1' }),
    });
    assert.equal(result.text, 'Scheduled.');
  });

  it('keys every model call by its response id, so the ledger charges a repeated one once', async () => {
    // The same response ids again: a callback that fires twice, or a retry
    // that replays them. Each is charged under the key it had the first
    // time, which the ledger's unique (organization, key) turns away.
    await agentFor(turn()).generate('One', {
      requestContext: appContext({ id: 'org-1' }),
    });
    await agentFor(turn()).generate('Two', {
      requestContext: appContext({ id: 'org-1' }),
    });
    assert.deepEqual(calls, [
      'llm:resp_1',
      'llm:resp_2',
      'llm:resp_1',
      'llm:resp_2',
    ]);
    assert.deepEqual(
      charges.map((c) => c.key),
      ['llm:resp_1', 'llm:resp_2']
    );
  });

  it('asks every model call for low reasoning effort and no summary, streamed or not, for the hashed organization', async () => {
    await agentFor(turn()).generate('Schedule it', {
      requestContext: appContext({ id: 'org-1' }),
    });
    const output = await agentFor(turn('resp_3', 'resp_4')).stream(
      'Schedule it',
      { requestContext: appContext({ id: 'org-1' }) }
    );
    await output.consumeStream();
    assert.equal(modelOptions.length, 4);
    for (const options of modelOptions) {
      assert.deepEqual(options.providerOptions?.openai, {
        reasoningEffort: 'low',
        reasoningSummary: null,
        safetyIdentifier: createHash('sha256').update('org-1').digest('hex'),
      });
    }
  });

  it('passes on the part of each prompt the provider served from its cache', async () => {
    const steps = turn();
    const finish = steps[0].find((p: any) => p.type === 'finish') as any;
    finish.usage = usage(1000, 200, 800);
    await agentFor(steps).generate('Schedule it', {
      requestContext: appContext({ id: 'org-1' }),
    });
    assert.deepEqual(
      charges.map((c: any) => c.cachedInputTokens),
      [800, 0]
    );
  });

  it('stops a run whose calls took the balance past the floor', async () => {
    // Started just above the floor, the way a continuation or one of several
    // runs started together may: the first call crosses it, and the model's
    // wish to go on is not granted.
    balance = LLM_CONTINUATION_FLOOR + 1;
    await agentFor(turn()).generate('Go', {
      requestContext: appContext({ id: 'org-1' }),
    });
    assert.deepEqual(
      charges.map((c) => c.key),
      ['llm:resp_1']
    );
    assert.ok(balance < LLM_CONTINUATION_FLOOR);
  });

  it("leaves the app's refusal to its controller, so a started turn is never stopped here", async () => {
    balance = -250;
    await agentFor(turn()).generate('Go', {
      requestContext: appContext({ id: 'org-1' }),
    });
    assert.deepEqual(checks, []);
    assert.equal(charges.length, 2);
  });

  it('charges MCP to the organization of the request, and refuses it at an empty balance', async () => {
    const mcp = new RequestContext();
    await runWithContext({ requestId: 'token', auth: { id: 'org-mcp' } }, () =>
      agentFor(turn()).generate('Over MCP', { requestContext: mcp })
    );
    assert.deepEqual(checks, ['org-mcp']);
    assert.deepEqual(
      charges.map((c) => [c.org, c.action]),
      [
        ['org-mcp', 'copilot_mcp'],
        ['org-mcp', 'copilot_mcp'],
      ]
    );

    charges = [];
    balance = 0;
    await assert.rejects(
      runWithContext({ requestId: 'token', auth: { id: 'org-mcp' } }, () =>
        agentFor(turn()).generate('Over MCP', {
          requestContext: new RequestContext(),
        })
      ),
      (err) => {
        assert.ok(err instanceof HttpException);
        assert.equal(err.getStatus(), 402);
        assert.equal((err.getResponse() as any).code, 'insufficient_credits');
        return true;
      }
    );
    assert.deepEqual(charges, []);
  });

  it('refuses a run with no organization to charge, unless billing is off', async () => {
    const KEYS = ['STRIPE_PUBLISHABLE_KEY', 'STRIPE_SECRET_KEY'];
    const saved = KEYS.map((k) => process.env[k]);
    try {
      KEYS.forEach((k) => (process.env[k] = 'spec'));
      await assert.rejects(
        agentFor(turn()).generate('Nobody', {
          requestContext: new RequestContext(),
        }),
        /no organization to be charged/
      );

      delete process.env.STRIPE_SECRET_KEY;
      const result = await agentFor(turn()).generate('Nobody', {
        requestContext: new RequestContext(),
      });
      assert.equal(result.text, 'Scheduled.');
      assert.deepEqual(checks, []);
      assert.deepEqual(charges, []);
    } finally {
      KEYS.forEach((k, i) =>
        saved[i] === undefined
          ? delete process.env[k]
          : (process.env[k] = saved[i])
      );
    }
  });
});

// A turn is charged by its tokens once the model has answered, so a message
// of any size would be read in full, and paid for past the balance, before
// anything refused it.
describe('Copilot messages have a length limit', () => {
  const run = (...messages: unknown[]) => ({
    method: 'agent/run',
    body: { messages },
  });
  const assertRun = (body: unknown) =>
    new CopilotCreditsService(credits() as any).assertRun('org-1', body);
  const over = 'x'.repeat(COPILOT_MESSAGE_WIRE_MAX_CHARS + 1);

  it('refuses a message over the limit before the balance is read', async () => {
    await assert.rejects(
      assertRun(run({ role: 'user', content: over })),
      (err: any) =>
        err instanceof HttpException &&
        err.getStatus() === 413 &&
        /under 20,000 characters/.test(err.message)
    );
    assert.deepEqual(checks, []);
  });

  it("counts a message's text parts, and every new message of the turn", async () => {
    const half = 'x'.repeat(COPILOT_MESSAGE_WIRE_MAX_CHARS / 2 + 1);
    await assert.rejects(
      assertRun(
        run({
          role: 'user',
          content: [
            { type: 'text', text: half },
            { type: 'text', text: half },
          ],
        })
      ),
      (err: any) => err.getStatus() === 413
    );
    await assert.rejects(
      assertRun(
        run(
          { role: 'assistant', content: 'Sure.' },
          { role: 'user', content: over },
          { role: 'user', content: 'Shorter.' }
        )
      ),
      (err: any) => err.getStatus() === 413
    );
  });

  it('runs a message at the limit with its media lines, and leaves answers, tools and earlier turns alone', async () => {
    await assertRun(
      run(
        // a thread from before the limit, read on an earlier turn
        { role: 'user', content: over },
        { role: 'assistant', content: 'y'.repeat(COPILOT_MESSAGE_MAX_CHARS * 3) },
        { role: 'tool', content: 'z'.repeat(COPILOT_MESSAGE_MAX_CHARS * 3) },
        { role: 'assistant', content: 'Done.' },
        {
          role: 'user',
          content:
            'x'.repeat(COPILOT_MESSAGE_MAX_CHARS) +
            '\n[--Media--]Image: https://cdn.example/a.png [id:media-1]\n[--Media--]',
        }
      )
    );
    assert.deepEqual(checks, ['org-1']);
    // A thread's history replayed runs no model and is not read.
    await new CopilotCreditsService(credits() as any).assertRun('org-1', {
      method: 'agent/connect',
      body: { messages: [{ role: 'user', content: over }] },
    });
  });
});

// A thread's title is one more model call, after the first reply, that no
// charge covers. The Copilot page lists chats by title; nothing shows a
// composer thread's, so the composer makes none.
describe('Composer threads get no generated title', () => {
  const titled = (surface: 'composer' | 'agent') => {
    const context = appContext({ id: 'org-1' });
    context.set('surface', surface);
    return context;
  };
  const agentWithMemory = (steps: unknown[][]) =>
    new Agent({
      id: 'postqueen',
      name: 'postqueen',
      instructions: 'spec',
      model: fakeModel(steps),
      defaultOptions: ({ requestContext }) =>
        new CopilotCreditsService(credits() as any).runOptions(requestContext),
      memory: new Memory({
        storage: new InMemoryStore(),
        options: { generateTitle: true },
      }),
    });
  const reply = (id: string) => turn(id, id)[1];
  const title = (id: string) => [
    { type: 'stream-start', warnings: [] },
    {
      type: 'response-metadata',
      id,
      modelId: 'gpt-5.2-2025-12-11',
      timestamp: new Date(),
    },
    { type: 'text-start', id: 't1' },
    { type: 'text-delta', id: 't1', delta: 'A title' },
    { type: 'text-end', id: 't1' },
    {
      type: 'finish',
      usage: usage(50, 5),
      finishReason: { unified: 'stop', raw: 'stop' },
    },
  ];

  it('asks the model for no title in the composer', async () => {
    const options = await new CopilotCreditsService(credits() as any).runOptions(
      titled('composer')
    );
    assert.deepEqual(options.memory, { options: { generateTitle: false } });
    const agentOptions = await new CopilotCreditsService(
      credits() as any
    ).runOptions(titled('agent'));
    assert.equal('memory' in agentOptions, false);
  });

  for (const surface of ['composer', 'agent'] as const) {
    it(`${surface === 'composer' ? 'makes no' : 'still makes the'} title call on the ${surface} surface`, async () => {
      const agent = agentWithMemory([reply('resp_1'), title('resp_t')]);
      const output = await agent.stream('Write a post', {
        requestContext: titled(surface),
        memory: { thread: `thread-${surface}`, resource: 'org-1' },
      });
      await output.consumeStream();
      await new Promise((resolve) => setTimeout(resolve, 50));
      assert.equal(modelOptions.length, surface === 'composer' ? 1 : 2);
    });
  }
});
