import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { after, before, beforeEach, describe, it } from 'node:test';
import { HttpException } from '@nestjs/common';
import { CreditsService } from '../../../../../libraries/nestjs-libraries/src/database/prisma/credits/credits.service.ts';
import { LLM_CONTINUATION_FLOOR } from '../../../../../libraries/nestjs-libraries/src/database/prisma/subscriptions/pricing.ts';
import { CopilotCreditsService } from '../../../../../libraries/nestjs-libraries/src/chat/copilot.credits.service.ts';
import { fileURLToPath } from 'node:url';
import type { Server } from 'node:http';
import express from 'express';

const controller = readFileSync(
  fileURLToPath(new URL('./copilot.controller.ts', import.meta.url)),
  'utf8'
);

const route = (decorator: string) =>
  controller.slice(controller.indexOf(decorator), controller.indexOf(decorator) + 700);

describe('Copilot chat actions', () => {
  it('lists chats through the service, with their dates', () => {
    assert.match(route("@Get('/list')"), /this\._mastraService\.listThreads\(organization\.id\)/);
  });

  it('renames with a validated body and 404s a chat that is not this workspace\'s', () => {
    const rename = route("@Put('/:thread')");
    assert.match(rename, /@Body\(\) body: ThreadTitleDto/);
    assert.match(rename, /HttpStatus\.NOT_FOUND/);
  });

  it('refuses to delete a chat that is still answering', () => {
    const del = route("@Delete('/:thread')");
    assert.match(del, /result === 'running'/);
    assert.match(del, /HttpStatus\.CONFLICT/);
  });

  it('lets only admins clear every chat', () => {
    const clear = route("@Delete('/')");
    assert.match(clear, /\[AuthorizationActions\.Create, Sections\.AI\]/);
    assert.match(clear, /\[AuthorizationActions\.Create, Sections\.ADMIN\]/);
  });
});

describe('Copilot and credits', () => {
  const KEYS = [
    'OPENAI_API_KEY',
    'STRIPE_PUBLISHABLE_KEY',
    'STRIPE_SECRET_KEY',
  ];
  const saved = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));
  let CopilotController: any;
  let checks: string[];
  let balance: number;

  before(async () => {
    process.env.DATABASE_URL ||= 'postgresql://spec:spec@127.0.0.1:1/spec';
    ({ CopilotController } = await import('./copilot.controller.ts'));
  });
  beforeEach(() => {
    for (const k of KEYS) {
      process.env[k] = 'spec';
    }
    checks = [];
    balance = 0;
  });
  after(() => {
    for (const k of KEYS) {
      if (saved[k] === undefined) {
        delete process.env[k];
      } else {
        process.env[k] = saved[k];
      }
    }
  });

  // The real balance check, over a ledger that only answers the balance.
  const copilotCredits = () =>
    new CopilotCreditsService(
      new CreditsService({
        async balance(org: string) {
          checks.push(org);
          return { balance, expiring: null };
        },
      } as any)
    );
  const make = () => new CopilotController({}, copilotCredits());
  const response = () => {
    const written: unknown[] = [];
    return {
      written,
      setHeader: (...args: unknown[]) => written.push(['header', ...args]),
      status: (code: number) => ({
        json: (body: unknown) => written.push([code, body]),
      }),
    };
  };
  const org = { id: 'org-1' };
  const run = { body: { method: 'agent/run', body: { messages: [] } } };

  it('refuses a run at an empty balance with a 402, before anything streams', async () => {
    const res = response();
    await assert.rejects(make().agent(run, res, org), (err) => {
      assert.ok(err instanceof HttpException);
      assert.equal(err.getStatus(), 402);
      assert.deepEqual(err.getResponse(), {
        statusCode: 402,
        message: 'Not enough credits: this costs 0.01 and the balance is 0.',
        code: 'insufficient_credits',
        required: 0.01,
        balance: 0,
      });
      return true;
    });
    assert.deepEqual(res.written, []);
    assert.deepEqual(checks, ['org-1']);
  });

  it('checks only the methods that run a model', async () => {
    for (const method of ['info', 'agent/connect', 'agent/stop', undefined]) {
      await copilotCredits().assertRun(org.id, { method });
    }
    assert.deepEqual(checks, []);
    for (const method of ['agent/run', 'agent/suggest', 'transcribe']) {
      await assert.rejects(copilotCredits().assertRun(org.id, { method }));
    }
    assert.equal(checks.length, 3);
  });

  it('lets any positive balance start a turn, however small', async () => {
    balance = 1;
    await copilotCredits().assertRun(org.id, run.body);
    assert.deepEqual(checks, ['org-1']);
  });

  it('lets a turn finish after a frontend tool, below zero down to the floor', async () => {
    const continuation = {
      body: {
        method: 'agent/run',
        body: {
          messages: [{ role: 'user' }, { role: 'assistant' }, { role: 'tool' }],
        },
      },
    };
    for (balance of [0, -250, LLM_CONTINUATION_FLOOR]) {
      await copilotCredits().assertRun(org.id, continuation.body);
      await assert.rejects(copilotCredits().assertRun(org.id, run.body));
    }
    balance = LLM_CONTINUATION_FLOOR - 1;
    await assert.rejects(
      copilotCredits().assertRun(org.id, continuation.body),
      (err) => {
        assert.equal((err as HttpException).getStatus(), 402);
        return true;
      }
    );
  });

  it('refuses nothing with billing off', async () => {
    delete process.env.STRIPE_SECRET_KEY;
    balance = -100000;
    await copilotCredits().assertRun(org.id, run.body);
    assert.deepEqual(checks, []);
  });

  // The CopilotKit textarea that was its only caller sends nothing since
  // 1.72, and the routes nothing calls are gone with it.
  it('serves no /chat, /credits or /:thread/list route', () => {
    assert.doesNotMatch(controller, /@Post\('\/chat'\)/);
    assert.doesNotMatch(controller, /@Get\('\/credits'\)/);
    assert.doesNotMatch(controller, /@Get\('\/:thread\/list'\)/);
  });
});

describe('Copilot takes JSON only', () => {
  let copilotJsonOnly: any;
  let server: Server | undefined;
  let base = '';
  // What the credits check reads for each request that reaches the route
  let seen: string[] = [];

  before(async () => {
    ({ copilotJsonOnly } = await import(
      '../../services/auth/copilot.json.middleware.ts'
    ));
    // The order main.ts mounts them in: the content type is checked before
    // the JSON parser, and the route reads the parsed body
    const app = express();
    if (copilotJsonOnly) {
      app.use('/copilot/{*splat}', copilotJsonOnly);
    }
    app.use('/copilot/{*splat}', express.json());
    const credits = new CopilotCreditsService({} as any);
    app.all('/copilot/agent', (req, res) => {
      seen.push(credits.runKind(req.body));
      res.json({ ok: true });
    });
    server = app.listen(0, '127.0.0.1');
    await new Promise((resolve) => server!.once('listening', resolve));
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  });
  beforeEach(() => {
    seen = [];
  });
  after(async () => {
    if (server) {
      server.closeAllConnections();
      await new Promise((resolve) => server!.close(resolve));
    }
  });

  const post = (contentType: string) =>
    fetch(`${base}/copilot/agent`, {
      method: 'POST',
      headers: { 'content-type': contentType },
      body: JSON.stringify({
        method: 'agent/run',
        body: { threadId: 'thread-1', messages: [{ role: 'user' }] },
      }),
    });

  it('refuses a body a cross-site form could send, before the agent sees it', async () => {
    for (const type of [
      'text/plain;application/json',
      'text/plain',
      'application/x-www-form-urlencoded',
    ]) {
      const res = await post(type);
      assert.equal(res.status, 415, type);
      assert.deepEqual(await res.json(), {
        message: 'Expected application/json',
      });
    }
    assert.deepEqual(seen, []);
  });

  it('lets JSON through, so the credits and thread checks read the parsed run', async () => {
    for (const type of ['application/json', 'application/json; charset=utf-8']) {
      assert.equal((await post(type)).status, 200, type);
    }
    assert.deepEqual(seen, ['turn', 'turn']);
  });

  it('leaves reads alone', async () => {
    assert.equal((await fetch(`${base}/copilot/agent`)).status, 200);
  });

  it('is mounted before the JSON parser in main.ts', () => {
    const main = readFileSync(
      fileURLToPath(new URL('../../main.ts', import.meta.url)),
      'utf8'
    );
    const gate = main.indexOf("app.use('/copilot/{*splat}', copilotJsonOnly);");
    assert.ok(gate > -1);
    assert.ok(gate < main.indexOf("json({ limit: '50mb' })"));
  });
});

// A thread id is client-made, and the runtime stops runs in one store every
// workspace shares. Each id a request names is checked before the runtime
// sees it: a run's and a connect's in their body, a stop's in its params.
describe('Copilot thread ids', () => {
  const KEYS = ['OPENAI_API_KEY', 'STRIPE_SECRET_KEY'];
  const saved = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));
  let CopilotController: any;

  before(async () => {
    process.env.DATABASE_URL ||= 'postgresql://spec:spec@127.0.0.1:1/spec';
    ({ CopilotController } = await import('./copilot.controller.ts'));
  });
  beforeEach(() => {
    process.env.OPENAI_API_KEY = 'spec';
    // billing off: no balance to read
    delete process.env.STRIPE_SECRET_KEY;
  });
  after(() => {
    for (const k of KEYS) {
      if (saved[k] === undefined) {
        delete process.env[k];
      } else {
        process.env[k] = saved[k];
      }
    }
  });

  // org-1 owns thread-own; thread-other is another workspace's. The runtime
  // is never built in these: reaching it is recorded and stops there.
  const send = async (body: Record<string, unknown>) => {
    const asked: string[] = [];
    const written: unknown[] = [];
    let reachedRuntime = false;
    const controller = new CopilotController(
      {
        isForeignThread: async (org: string, threadId: string) => {
          asked.push(threadId);
          return org === 'org-1' && threadId === 'thread-other';
        },
        mastra: async () => {
          reachedRuntime = true;
          throw new Error('runtime reached');
        },
      },
      new CopilotCreditsService({} as any)
    );
    const res = {
      setHeader: () => undefined,
      status: (code: number) => ({
        json: (value: unknown) => written.push([code, value]),
      }),
    };
    await controller
      .agent({ body }, res, { id: 'org-1' })
      .catch((err: Error) => {
        if (err.message !== 'runtime reached') {
          throw err;
        }
      });
    return { asked, written, reachedRuntime };
  };

  it("refuses to stop another workspace's run", async () => {
    const { asked, written, reachedRuntime } = await send({
      method: 'agent/stop',
      params: { agentId: 'postqueen', threadId: 'thread-other' },
    });
    assert.deepEqual(asked, ['thread-other']);
    assert.deepEqual(written, [[403, { msg: 'Not your thread.' }]]);
    assert.equal(reachedRuntime, false);
  });

  it('stops a run of its own', async () => {
    const { written, reachedRuntime } = await send({
      method: 'agent/stop',
      params: { agentId: 'postqueen', threadId: 'thread-own' },
    });
    assert.deepEqual(written, []);
    assert.equal(reachedRuntime, true);
  });

  it('refuses a request naming its own thread in one place and another in the other', async () => {
    const { written, reachedRuntime } = await send({
      method: 'agent/stop',
      params: { agentId: 'postqueen', threadId: 'thread-other' },
      body: { threadId: 'thread-own' },
    });
    assert.deepEqual(written, [[403, { msg: 'Not your thread.' }]]);
    assert.equal(reachedRuntime, false);
  });

  it("still refuses a connect to another workspace's thread", async () => {
    const { written, reachedRuntime } = await send({
      method: 'agent/connect',
      params: { agentId: 'postqueen' },
      body: { threadId: 'thread-other' },
    });
    assert.deepEqual(written, [[403, { msg: 'Not your thread.' }]]);
    assert.equal(reachedRuntime, false);
  });
});
