import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import {
  BadRequestException,
  Body,
  Controller,
  ForbiddenException,
  INestApplication,
  Module,
  Post,
  UnprocessableEntityException,
} from '@nestjs/common';
import { APP_GUARD, NestFactory } from '@nestjs/core';
import { ThrottlerModule } from '@nestjs/throttler';
import {
  ThrottlerBehindProxyGuard,
  ThrottlerRealIpGuard,
} from './throttler.provider.ts';
import * as throttlerProvider from './throttler.provider.ts';
import { MemoryThrottlerStorage } from './throttler.storage.ts';

// The guard keys on `req.ip`; which address that is, and why a client cannot
// pick it, is Express `trust proxy`, covered in user/client.ip.spec.ts.
const tracker = (req: Record<string, any>) =>
  (
    new ThrottlerRealIpGuard({} as any, {} as any, {} as any) as any
  ).getTracker(req) as Promise<string>;

describe('ThrottlerRealIpGuard', () => {
  it('keys on the resolved client address', async () => {
    assert.equal(
      await tracker({
        headers: { 'x-forwarded-for': '6.6.6.6, 203.0.113.9, 172.19.0.1' },
        ip: '203.0.113.9',
      }),
      '203.0.113.9'
    );
  });

  it('does not read X-Forwarded-For itself', async () => {
    // Neither the first entry (the client's) nor the last (our Docker
    // gateway) may become the bucket.
    assert.equal(
      await tracker({
        headers: { 'x-forwarded-for': '6.6.6.6, 172.19.0.1' },
        ip: '198.51.100.4',
      }),
      '198.51.100.4'
    );
  });
});

// The guard in a real Nest app, in front of a handler that answers whatever
// the request asks for.
@Controller('/public/v1')
class PostsController {
  @Post('/posts')
  createPost(@Body() body: { answer: string }) {
    if (body.answer === 'invalid') {
      throw new BadRequestException('invalid');
    }
    if (body.answer === 'unprocessable') {
      throw new UnprocessableEntityException('unprocessable');
    }
    if (body.answer === 'forbidden') {
      throw new ForbiddenException();
    }
    return { ok: true };
  }
}

describe('the POST /public/v1/posts allowance', () => {
  let app: INestApplication;
  let url: string;

  beforeEach(async () => {
    @Module({
      imports: [
        ThrottlerModule.forRoot({
          throttlers: [{ ttl: 3600000, limit: 3 }],
          storage: new MemoryThrottlerStorage(),
        }),
      ],
      controllers: [PostsController],
      providers: [{ provide: APP_GUARD, useClass: ThrottlerBehindProxyGuard }],
    })
    class TestModule {}

    app = await NestFactory.create(TestModule, { logger: false });
    await app.listen(0, '127.0.0.1');
    url = `${await app.getUrl()}/public/v1/posts`;
  });

  afterEach(() => app.close());

  const post = async (answer: string) => {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ answer }),
    });
    return {
      status: res.status,
      remaining: res.headers.get('x-ratelimit-remaining'),
    };
  };

  it('is spent by a post that went through', async () => {
    assert.deepEqual(await post('ok'), { status: 201, remaining: '2' });
    assert.deepEqual(await post('ok'), { status: 201, remaining: '1' });
    assert.deepEqual(await post('ok'), { status: 201, remaining: '0' });
    assert.equal((await post('ok')).status, 429);
  });

  // As upstream counts it: someone sending invalid requests on purpose
  // cannot do it without limit (owner, 2026-12-09)
  it('is spent by a 400 and a 422 as well', async () => {
    assert.deepEqual(await post('invalid'), { status: 400, remaining: '2' });
    assert.deepEqual(await post('ok'), { status: 201, remaining: '1' });
    assert.equal((await post('unprocessable')).status, 422);
    assert.equal((await post('invalid')).status, 429);
    assert.equal((await post('ok')).status, 429);
  });

  it('is spent by any other refusal', async () => {
    assert.equal((await post('forbidden')).status, 403);
    assert.deepEqual(await post('ok'), { status: 201, remaining: '1' });
  });
});

// The public API routes, under their own names: the guard keys a counter by
// controller and handler, and an MCP upload from a URL counts in the one of
// POST /public/v1/upload-from-url
@Controller('/public/v1')
class PublicIntegrationsController {
  @Post('/posts')
  createPost() {
    return { ok: true };
  }

  @Post('/upload-from-url')
  uploadsFromUrl() {
    return { ok: true };
  }
}

describe('McpAllowance', () => {
  const KEYS = ['API_LIMIT', 'UPLOAD_LIMIT', 'MCP_POST_LIMIT'];
  const previous = Object.fromEntries(KEYS.map((key) => [key, process.env[key]]));
  let app: INestApplication;
  let url: string;
  let allowance: any;

  beforeEach(async () => {
    process.env.UPLOAD_LIMIT = '2';
    process.env.MCP_POST_LIMIT = '3';
    const { McpAllowance, THROTTLER_TTL } = throttlerProvider as any;
    assert.ok(McpAllowance, 'MCP tools have no hourly allowance');

    @Module({
      imports: [
        ThrottlerModule.forRoot({
          throttlers: [{ ttl: THROTTLER_TTL, limit: 3 }],
          storage: new MemoryThrottlerStorage(),
        }),
      ],
      controllers: [PublicIntegrationsController],
      providers: [
        { provide: APP_GUARD, useClass: ThrottlerBehindProxyGuard },
        McpAllowance,
      ],
    })
    class TestModule {}

    app = await NestFactory.create(TestModule, { logger: false });
    // What AuthMiddleware sets: the counters are the organization's
    app.use((req: any, _res: unknown, next: () => void) => {
      req.org = { id: 'org-1' };
      next();
    });
    await app.listen(0, '127.0.0.1');
    url = await app.getUrl();
    allowance = app.get(McpAllowance);
  });

  afterEach(async () => {
    await app.close();
    for (const key of KEYS) {
      if (previous[key] === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = previous[key];
      }
    }
  });

  const call = async (path: string) => {
    const res = await fetch(`${url}/public/v1/${path}`, { method: 'POST' });
    return {
      status: res.status,
      remaining: res.headers.get('x-ratelimit-remaining'),
    };
  };

  // An agent planning a month at once makes many posts in one go: MCP has an
  // hour of its own, which the REST API's does not share
  it('counts MCP posts in an hour of their own, apart from POST /public/v1/posts', async () => {
    assert.equal(await allowance.take('org-1', 'posts', 3), undefined);
    assert.deepEqual(await call('posts'), { status: 201, remaining: '2' });
    assert.match(
      await allowance.take('org-1', 'posts'),
      /^This workspace has used its 3 posts through MCP for this hour\. Nothing was created\. Please try again in \d+ minutes?\.$/
    );
    assert.deepEqual(await call('posts'), { status: 201, remaining: '1' });
  });

  // A call too big for what is left does nothing, so it spends nothing and
  // shuts nothing: the agent can send fewer
  it('refuses a call too big for what is left, and leaves the rest as it was', async () => {
    assert.equal(await allowance.take('org-1', 'posts', 2), undefined);
    assert.match(
      await allowance.take('org-1', 'posts', 2),
      /^This workspace has 1 of its 3 posts through MCP left this hour, and this call needs 2\. Nothing was created\. Send fewer at a time, or try again in \d+ minutes?\.$/
    );
    assert.equal(await allowance.take('org-1', 'posts', 1), undefined);
  });

  it('counts uploads from a URL with POST /public/v1/upload-from-url', async () => {
    assert.deepEqual(await call('upload-from-url'), {
      status: 201,
      remaining: '1',
    });
    assert.equal(await allowance.take('org-1', 'uploads'), undefined);
    assert.match(
      await allowance.take('org-1', 'uploads'),
      /^This workspace has used its 2 uploads through the PostQueen API and MCP for this hour\. Nothing was uploaded\./
    );
    assert.equal((await call('upload-from-url')).status, 429);
    assert.equal(await allowance.take('org-1', 'posts', 3), undefined);
  });

  it("keeps each organization's hour apart", async () => {
    assert.equal(await allowance.take('org-2', 'posts', 3), undefined);
    assert.equal(await allowance.take('org-1', 'posts', 3), undefined);
  });

  it('allows 300 MCP posts an hour unless MCP_POST_LIMIT says otherwise, and none is no cap', async () => {
    const { mcpPostLimit } = throttlerProvider as any;
    for (const [value, limit] of [
      [undefined, 300],
      ['', 300],
      ['  ', 300],
      ['abc', 300],
      ['-5', 300],
      ['1.5', 300],
      ['50', 50],
      [' 1000 ', 1000],
      ['0', Infinity],
    ] as [string | undefined, number][]) {
      if (value === undefined) {
        delete process.env.MCP_POST_LIMIT;
      } else {
        process.env.MCP_POST_LIMIT = value;
      }
      assert.equal(mcpPostLimit(), limit, String(value));
    }

    delete process.env.MCP_POST_LIMIT;
    assert.equal(await allowance.take('org-3', 'posts', 300), undefined);
    assert.match(await allowance.take('org-3', 'posts'), /used its 300 posts through MCP/);

    process.env.MCP_POST_LIMIT = '0';
    assert.equal(await allowance.take('org-4', 'posts', 5000), undefined);
    assert.equal(await allowance.take('org-4', 'posts', 5000), undefined);
  });
});

// The library's uploads to the bucket go through /media/:endpoint, one call
// to start each file and then one per part.
@Controller('/media')
class MediaUploadController {
  @Post('/:endpoint')
  step() {
    return { ok: true };
  }
}

describe('the upload allowance and uploads to the bucket', () => {
  let app: INestApplication;
  let base: string;
  const saved = process.env.UPLOAD_LIMIT;

  beforeEach(async () => {
    process.env.UPLOAD_LIMIT = '2';
    @Module({
      imports: [
        ThrottlerModule.forRoot({
          throttlers: [{ ttl: 3600000, limit: 100 }],
          storage: new MemoryThrottlerStorage(),
        }),
      ],
      controllers: [MediaUploadController],
      providers: [{ provide: APP_GUARD, useClass: ThrottlerBehindProxyGuard }],
    })
    class TestModule {}

    app = await NestFactory.create(TestModule, { logger: false });
    await app.listen(0, '127.0.0.1');
    base = `${await app.getUrl()}/media`;
  });

  afterEach(async () => {
    await app.close();
    if (saved === undefined) {
      delete process.env.UPLOAD_LIMIT;
    } else {
      process.env.UPLOAD_LIMIT = saved;
    }
  });

  const step = async (endpoint: string) =>
    (await fetch(`${base}/${endpoint}`, { method: 'POST' })).status;

  it('counts each file once, when its upload starts', async () => {
    assert.equal(await step('create-multipart-upload'), 201);
    assert.equal(await step('create-multipart-upload'), 201);
    assert.equal(await step('create-multipart-upload'), 429);
  });

  it('does not count the parts of a file, of which a video has hundreds', async () => {
    for (let i = 0; i < 5; i++) {
      for (const endpoint of [
        'sign-part',
        'prepare-upload-parts',
        'list-parts',
        'complete-multipart-upload',
        'abort-multipart-upload',
      ]) {
        assert.equal(await step(endpoint), 201, endpoint);
      }
    }
  });
});
