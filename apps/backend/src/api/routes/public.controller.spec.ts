import 'reflect-metadata';
import assert from 'node:assert/strict';
import * as nodeModule from 'node:module';
import { createHmac } from 'node:crypto';
import { tmpdir } from 'node:os';
import { after, before, beforeEach, describe, it } from 'node:test';

// As in no.auth.integrations.controller.spec.ts: tsx follows tsconfig's
// mapping of `file-type` and `mime` to their declarations, so the code the
// controller imports is pointed at the packages' own entries.
const entries: Record<string, string> = {
  'file-type': '../../../../../node_modules/file-type/source/index.js',
  mime: '../../../../../node_modules/mime/dist/src/index.js',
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

const KEYS = ['DATABASE_URL', 'STORAGE_PROVIDER', 'UPLOAD_DIRECTORY', 'FRONTEND_URL'];
const previous = Object.fromEntries(KEYS.map((key) => [key, process.env[key]]));
const realFetch = globalThis.fetch;

let PublicController: any;
let fetched: string[];
before(async () => {
  process.env.DATABASE_URL ||= 'postgresql://spec:spec@127.0.0.1:1/spec';
  // Local storage serves its files under FRONTEND_URL/uploads. An address
  // literal, so the SSRF check that follows answers without a DNS lookup
  process.env.STORAGE_PROVIDER = 'local';
  process.env.UPLOAD_DIRECTORY = tmpdir();
  process.env.FRONTEND_URL = 'https://127.0.0.1';
  if (canLoad) {
    ({ PublicController } = await import('./public.controller.ts'));
  }
  // Nothing in this spec may reach the network
  globalThis.fetch = (async (url: string) => {
    fetched.push(String(url));
    throw new Error('no network in this spec');
  }) as any;
});
beforeEach(() => {
  fetched = [];
});
after(() => {
  globalThis.fetch = realFetch;
  for (const key of KEYS) {
    if (previous[key] === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = previous[key];
    }
  }
});

// GET /public/stream?url=…, and what it answered
const stream = async (url: string) => {
  const answered: [number, string][] = [];
  const res = {
    status: (code: number) => ({
      send: (body: string) => answered.push([code, body]),
    }),
    on: () => undefined,
    setHeader: () => undefined,
  };
  const req = { on: () => undefined };
  await new PublicController({}, {}, {}, {}, {}, {}, {})
    .streamFile({ url }, res, req)
    .catch(() => undefined);
  return answered;
};

describe('/public/stream', { skip: !canLoad }, () => {
  it('refuses a video that is not a file of this storage, before fetching it', async () => {
    for (const url of [
      'https://1.1.1.1/video.mp4',
      'https://cdn.example.com/uploads/video.mp4',
      'https://127.0.0.1.example.com/uploads/video.mp4',
    ]) {
      assert.deepEqual(await stream(url), [[400, 'Invalid video URL']], url);
    }
    assert.deepEqual(fetched, []);
  });

  it('lets a file of this storage through to the address checks', async () => {
    // past the own-file check; 127.0.0.1 is then refused as a private address
    assert.deepEqual(await stream('https://127.0.0.1/uploads/2026/12/08/clip.mp4'), [
      [400, 'Blocked URL'],
    ]);
    assert.deepEqual(fetched, []);
  });
});

// /public/automations/:platform, Meta's comment automation webhook
describe('the comment automations webhook', { skip: !canLoad }, () => {
  const SWITCHES = [
    'AUTOMATIONS_VERIFY_TOKEN',
    'AUTOMATIONS_WEBHOOKS_ONLY',
    'FACEBOOK_APP_SECRET',
  ];
  const saved = Object.fromEntries(
    SWITCHES.map((key) => [key, process.env[key]])
  );
  let read: string[];
  beforeEach(() => {
    read = [];
    for (const key of SWITCHES) {
      delete process.env[key];
    }
  });
  after(() => {
    for (const key of SWITCHES) {
      if (saved[key] === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = saved[key];
      }
    }
  });

  const controller = async () => {
    const { AutomationService } = await import(
      '../../../../../libraries/nestjs-libraries/src/database/prisma/automations/automation.service.ts'
    );
    const { FacebookProvider } = await import(
      '../../../../../libraries/nestjs-libraries/src/integrations/social/facebook.provider.ts'
    );
    const facebook = new FacebookProvider();
    const automations = new AutomationService(
      {
        getIntegrationsByInternalId: async (_: string[], id: string) => {
          read.push(id);
          return [];
        },
      } as any,
      {
        getSocialIntegration: (name: string) =>
          name === 'facebook' ? facebook : undefined,
        getAllowedSocialsIntegrations: () => ['facebook'],
        isHiddenProvider: () => false,
      } as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any
    );
    return new PublicController({}, {}, {}, {}, {}, {}, {}, automations);
  };

  const answer = () => {
    const sent: { status?: number; body?: unknown } = {};
    const res: any = {
      status: (code: number) => {
        sent.status = code;
        return res;
      },
      type: () => res,
      send: (body?: unknown) => {
        sent.body = body;
        return res;
      },
      json: (body: unknown) => {
        sent.body = body;
        return res;
      },
    };
    return { res, sent };
  };

  const body = JSON.stringify({
    object: 'page',
    entry: [
      {
        id: '111',
        changes: [
          {
            field: 'feed',
            value: {
              item: 'comment',
              verb: 'add',
              post_id: '111_222',
              comment_id: '222_333',
              from: { id: '444' },
              message: 'LINK',
            },
          },
        ],
      },
    ],
  });
  const signed = (secret: string) => ({
    method: 'POST',
    query: {},
    headers: {
      'x-hub-signature-256':
        'sha256=' + createHmac('sha256', secret).update(body).digest('hex'),
    },
    rawBody: Buffer.from(body),
  });
  const handshake = {
    method: 'GET',
    query: {
      'hub.mode': 'subscribe',
      'hub.verify_token': 'verify',
      'hub.challenge': '1158',
    },
    headers: {},
  };

  it('refuses the handshake and every delivery while switched off', async () => {
    process.env.FACEBOOK_APP_SECRET = 'secret';
    const routes = await controller();
    let { res, sent } = answer();
    await routes.verifyAutomationWebhook('facebook', handshake, res);
    assert.equal(sent.status, 403);
    ({ res, sent } = answer());
    await routes.automationWebhook('facebook', signed('secret'), res);
    assert.equal(sent.status, 404);
    assert.deepEqual(read, []);
  });

  it('answers the handshake, refuses a bad signature and reads a signed delivery when on', async () => {
    process.env.AUTOMATIONS_VERIFY_TOKEN = 'verify';
    process.env.FACEBOOK_APP_SECRET = 'secret';
    const routes = await controller();
    let { res, sent } = answer();
    await routes.verifyAutomationWebhook('facebook', handshake, res);
    assert.deepEqual(sent, { status: 200, body: '1158' });
    ({ res, sent } = answer());
    await routes.automationWebhook('facebook', signed('another'), res);
    assert.equal(sent.status, 403);
    assert.deepEqual(read, []);
    ({ res, sent } = answer());
    await routes.automationWebhook('facebook', signed('secret'), res);
    assert.deepEqual(sent, { status: 200, body: { received: true } });
    assert.deepEqual(read, ['111']);
    ({ res, sent } = answer());
    await routes.automationWebhook('youtube', signed('secret'), res);
    assert.equal(sent.status, 404);
  });
});

describe('the /p/:id share page', { skip: !canLoad }, () => {
  it('answers how the post was made, for its badge, and still no settings or errors', async () => {
    const posts = {
      getPublicPreview: async () => [
        {
          id: 'p1',
          content: 'Hello',
          publishDate: '2026-12-09T10:00:00.000Z',
          releaseURL: '',
          state: 'QUEUE',
          image: '[]',
          creationMethod: 'MCP',
          settings: '{"board":"secret"}',
          error: 'raw error',
          organizationId: 'org-1',
        },
      ],
    };
    const [post] = await new PublicController({}, {}, posts, {}, {}, {}, {}, {}).getPreview('p1');
    assert.equal(post.creationMethod, 'MCP');
    for (const hidden of ['settings', 'error', 'organizationId']) {
      assert.equal(hidden in post, false, hidden);
    }
  });
});

describe('the internal agent route', { skip: !canLoad }, () => {
  const saved = process.env.AGENT_API_KEY;
  after(() => {
    if (saved === undefined) {
      delete process.env.AGENT_API_KEY;
    } else {
      process.env.AGENT_API_KEY = saved;
    }
  });

  // The texts that reached the agent
  const send = async (apiKey: unknown) => {
    const texts: string[] = [];
    await new PublicController(
      {},
      { newPost: async (text: string) => texts.push(text) }
    ).createAgent({ text: 'Write a post', apiKey });
    return texts;
  };

  it('takes only the configured key, and only as a string', async () => {
    process.env.AGENT_API_KEY = 'agent-key-1234';
    assert.deepEqual(await send('agent-key-1234'), ['Write a post']);
    for (const wrong of ['agent-key-1235', 'agent-key-123', '', undefined, 1234, ['agent-key-1234']]) {
      assert.deepEqual(await send(wrong), [], String(wrong));
    }
  });

  it('takes nothing while no key is configured', async () => {
    delete process.env.AGENT_API_KEY;
    assert.deepEqual(await send(''), []);
    assert.deepEqual(await send(undefined), []);
  });
});
