import 'reflect-metadata';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { PinterestProvider } from './pinterest.provider.ts';
import { BadBody, RefreshToken } from '../social.abstract.ts';

describe('Pinterest description', () => {
  it('takes the 800 characters Create Pin allows, on the server', () => {
    assert.equal(new PinterestProvider().maxLength(), 800);
  });

  it('and in the editor', () => {
    const component = readFileSync(
      fileURLToPath(
        new URL(
          '../../../../../apps/frontend/src/components/new-launch/providers/pinterest/pinterest.provider.tsx',
          import.meta.url
        )
      ),
      'utf8'
    );
    assert.match(component, /maximumCharacters: 800,/);
  });
});

describe('Pinterest API host', () => {
  const realFetch = globalThis.fetch;
  const realHost = process.env.PINTEREST_API_URL;
  let calls: string[];

  beforeEach(() => {
    calls = [];
    globalThis.fetch = (async (url: string) => {
      calls.push(String(url));
      const body = String(url).includes('/oauth/token')
        ? {
            access_token: 'token',
            refresh_token: 'refresh',
            expires_in: 3600,
            scope: new PinterestProvider().scopes.join(','),
          }
        : String(url).includes('/boards')
        ? { items: [{ id: 'b1', name: 'Travel in Japan' }] }
        : { id: 'u1', username: 'forcegamesco', profile_image: '' };
      return new Response(JSON.stringify(body), { status: 200 });
    }) as typeof fetch;
  });

  afterEach(() => {
    globalThis.fetch = realFetch;
    if (realHost === undefined) delete process.env.PINTEREST_API_URL;
    else process.env.PINTEREST_API_URL = realHost;
  });

  it('calls production when PINTEREST_API_URL is not set', async () => {
    delete process.env.PINTEREST_API_URL;
    await new PinterestProvider().boards('token');
    assert.deepEqual(calls, [
      'https://api.pinterest.com/v5/boards?page_size=250',
    ]);
  });

  it('calls production when compose passes it empty', async () => {
    process.env.PINTEREST_API_URL = '';
    await new PinterestProvider().boards('token');
    assert.deepEqual(calls, [
      'https://api.pinterest.com/v5/boards?page_size=250',
    ]);
  });

  it('sends the token exchange and every later call to the sandbox when it is set', async () => {
    process.env.PINTEREST_API_URL = 'https://api-sandbox.pinterest.com/';
    const provider = new PinterestProvider();
    await provider.authenticate({
      code: 'code',
      codeVerifier: '',
      refresh: '',
    });
    await provider.boards('token');
    assert.deepEqual(calls, [
      'https://api-sandbox.pinterest.com/v5/oauth/token',
      'https://api-sandbox.pinterest.com/v5/user_account',
      'https://api-sandbox.pinterest.com/v5/boards?page_size=250',
    ]);
  });

  it('keeps the refresh token Pinterest renews on a refresh', async () => {
    delete process.env.PINTEREST_API_URL;
    const refreshed = await new PinterestProvider().refreshToken('old');
    assert.equal(refreshed.refreshToken, 'refresh');
    assert.equal(refreshed.accessToken, 'token');
  });

  it('keeps the one it has when a refresh sends none back', async () => {
    delete process.env.PINTEREST_API_URL;
    globalThis.fetch = (async (url: string) =>
      new Response(
        JSON.stringify(
          String(url).includes('/oauth/token')
            ? { access_token: 'token', expires_in: 3600 }
            : { id: 'u1', username: 'forcegamesco', profile_image: '' }
        ),
        { status: 200 }
      )) as typeof fetch;
    const refreshed = await new PinterestProvider().refreshToken('old');
    assert.equal(refreshed.refreshToken, 'old');
  });

  it('has no API address written out anywhere else in the provider', () => {
    const source = readFileSync(
      fileURLToPath(new URL('./pinterest.provider.ts', import.meta.url)),
      'utf8'
    );
    assert.equal(source.match(/api\.pinterest\.com/g)?.length, 1);
  });
});

describe('Pinterest errors', () => {
  const provider = new PinterestProvider();

  it("retries Pinterest's temporary error 2787", () => {
    assert.equal(
      provider.handleErrors(
        JSON.stringify({ code: 2787, message: 'Sorry! Something went wrong on our end.' })
      )?.type,
      'retry'
    );
  });

  it('talks about the board, not its ID', () => {
    for (const body of [
      `{"message":"'abc' does not match '^\\\\d+$'"}`,
      '{"code":2,"message":"Board not found."}',
      '{"code":29,"message":"You are not permitted to access that resource."}',
    ]) {
      const answer = provider.handleErrors(body);
      assert.equal(answer?.type, 'bad-body', body);
      assert.doesNotMatch(String(answer?.value), /board ID/, body);
    }
  });
});

describe('Pinterest video pins', () => {
  const provider = new PinterestProvider();
  const video = { path: 'https://cdn.test/a.mp4' };
  const cover = { path: 'https://cdn.test/a.jpg' };
  const message = 'A Pinterest video pin needs one video and one cover image';

  it('need one video and one cover image', async () => {
    assert.equal(await provider.checkValidity([[video, cover]] as any), true);
    assert.equal(await provider.checkValidity([[video]] as any), message);
    assert.equal(await provider.checkValidity([[video, video]] as any), message);
    assert.equal(await provider.checkValidity([[video, cover, cover]] as any), message);
  });
});

describe('Pinterest pin create handshake', () => {
  const pending = { settings: { board: 'b1' }, message: 'Hello' } as any;
  const realFetch = globalThis.fetch;
  let calls: string[];

  // The probe's answer; `null` is a request that never got one.
  const probeAnswers = (status: number | null) => {
    calls = [];
    globalThis.fetch = (async (url: string) => {
      calls.push(String(url));
      if (status === null) {
        throw new TypeError('fetch failed');
      }
      return new Response('{"code":2,"message":"Authentication failed."}', {
        status,
      });
    }) as typeof fetch;
  };

  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  it('reads the account before arming, so an expired token is refreshed first', async () => {
    probeAnswers(200);
    const answer = await new PinterestProvider().finalizePost('token', pending, {} as any);
    assert.match(calls.join(), /^https:\/\/api[a-z-]*\.pinterest\.com\/v5\/user_account$/);
    assert.equal(answer.status, 'pending');
    assert.equal((answer as any).pendingData.attempting, true);
  });

  it('stops before arming on a refused token', async () => {
    probeAnswers(401);
    await assert.rejects(
      new PinterestProvider().finalizePost('token', pending, {} as any),
      RefreshToken
    );
    probeAnswers(403);
    await assert.rejects(
      new PinterestProvider().finalizePost('token', pending, {} as any),
      BadBody
    );
  });

  it('arms the create as before when the probe itself fails', async () => {
    for (const status of [500, 503, 429, null]) {
      probeAnswers(status);
      const answer = await new PinterestProvider().finalizePost('token', pending, {} as any);
      assert.equal((answer as any).pendingData.attempting, true, String(status));
    }
  });
});

describe('Pinterest alt text', () => {
  const realFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  // The Create Pin body for these attachments, through the whole
  // pending -> arm -> confirm -> create flow of an image pin.
  const createBody = async (
    media: { path: string; alt?: string }[],
    settings: Record<string, unknown> = {}
  ) => {
    const provider = new PinterestProvider();
    let body: any;
    globalThis.fetch = (async (url: string, init?: RequestInit) => {
      if (String(url).endsWith('/pins')) {
        body = JSON.parse(String(init?.body));
        return new Response('{"id":"pin-1"}', { status: 200 });
      }
      return new Response('{}', { status: 200 });
    }) as typeof fetch;
    const [pending] = await provider.postPending('id', 'token', [
      { id: 'p', message: 'Hello', settings: { board: 'b1', ...settings }, media },
    ] as any);
    const armed: any = await provider.finalizePost(
      'token',
      (pending as any).pendingData,
      {} as any
    );
    const witnessed: any = await provider.checkPostStatus(
      'token',
      armed.pendingData,
      {} as any
    );
    const created = await provider.finalizePost(
      'token',
      witnessed.pendingData,
      {} as any
    );
    assert.equal(created.status, 'completed');
    return body;
  };

  it("sends the first image's alt text as the pin's, cut at 500 characters", async () => {
    const body = await createBody([
      { path: 'https://cdn.test/a.jpg', alt: 'x'.repeat(600) },
      { path: 'https://cdn.test/b.jpg', alt: 'second' },
    ]);
    assert.equal(body.alt_text, 'x'.repeat(500));
  });

  it('sends no alt_text when the image has none', async () => {
    const body = await createBody([{ path: 'https://cdn.test/a.jpg' }]);
    assert.equal('alt_text' in body, false);
    assert.equal(body.board_id, 'b1');
  });

  it('declares the Pin AI modified when Made with AI is ticked, and only then', async () => {
    const image = [{ path: 'https://cdn.test/a.jpg' }];
    assert.deepEqual((await createBody(image, { made_with_ai: true })).ai_disclosures, {
      values: ['AI_MODIFIED'],
    });
    for (const settings of [{}, { made_with_ai: false }]) {
      assert.equal('ai_disclosures' in (await createBody(image, settings)), false);
    }
  });
});

// Pinterest's AI label is the composer's tick for media our generators made;
// the field is new, so the server does not set it on its own.
describe('Pinterest Made with AI', () => {
  it('is the label the composer ticks, and is not set on the server', () => {
    const provider = new PinterestProvider() as any;
    assert.equal(provider.aiLabelSetting, 'made_with_ai');
    assert.equal(provider.aiLabelAutoApply, undefined);
    const component = readFileSync(
      fileURLToPath(
        new URL(
          '../../../../../apps/frontend/src/components/new-launch/providers/pinterest/pinterest.provider.tsx',
          import.meta.url
        )
      ),
      'utf8'
    );
    assert.match(component, /register\('made_with_ai'\)/);
  });
});

describe('Pinterest boards', () => {
  const realFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  it('follows the bookmark to the next page until Pinterest names none', async () => {
    const asked: string[] = [];
    const pages: Record<string, unknown> = {
      '': { items: [{ id: '1', name: 'One' }], bookmark: 'b2' },
      b2: { items: [{ id: '2', name: 'Two' }], bookmark: 'b3==' },
      'b3==': { items: [{ id: '3', name: 'Three' }], bookmark: null },
    };
    globalThis.fetch = (async (url: string) => {
      asked.push(String(url));
      const bookmark = new URL(String(url)).searchParams.get('bookmark') || '';
      return new Response(JSON.stringify(pages[bookmark]), { status: 200 });
    }) as typeof fetch;
    assert.deepEqual(await new PinterestProvider().boards('token'), [
      { id: '1', name: 'One' },
      { id: '2', name: 'Two' },
      { id: '3', name: 'Three' },
    ]);
    assert.deepEqual(asked, [
      'https://api.pinterest.com/v5/boards?page_size=250',
      'https://api.pinterest.com/v5/boards?page_size=250&bookmark=b2',
      'https://api.pinterest.com/v5/boards?page_size=250&bookmark=b3%3D%3D',
    ]);
  });

  it('stops at the 2,000 boards an account can hold', async () => {
    let calls = 0;
    globalThis.fetch = (async () => {
      calls++;
      return new Response(
        JSON.stringify({ items: [{ id: String(calls), name: 'B' }], bookmark: 'more' }),
        { status: 200 }
      );
    }) as typeof fetch;
    await new PinterestProvider().boards('token');
    assert.equal(calls, 8);
  });

  it("tells a personal account why its boards cannot be read, once", async () => {
    let calls = 0;
    globalThis.fetch = (async () => {
      calls++;
      return new Response(
        JSON.stringify({
          code: 403,
          message: 'PINNER_DATA_ACCESS_DENIED',
          detail: 'Your application does not have access to read pinner data.',
        }),
        { status: 403 }
      );
    }) as typeof fetch;
    await assert.rejects(
      new PinterestProvider().boards('token'),
      (err: unknown) =>
        err instanceof BadBody && /free business account/.test(err.message)
    );
    assert.equal(calls, 1);
  });
});

describe('Pinterest errors on the call that creates the Pin', () => {
  const pins = { url: 'https://api.pinterest.com/v5/pins', method: 'POST' };
  const body = JSON.stringify({ code: 1, message: 'Something went wrong on our end. Sorry about that.' });

  it('fails for good there, since the Pin may be live, and asks again elsewhere', () => {
    const provider = new PinterestProvider();
    const onPin = provider.handleErrors(body, 500, pins);
    assert.equal(onPin?.type, 'bad-body');
    assert.match(onPin!.value, /may be live anyway/);
    assert.equal(
      provider.handleErrors(body, 500, { url: 'https://api.pinterest.com/v5/media/1', method: 'GET' })?.type,
      'retry'
    );
  });

  it('sends the Pin once', async (t) => {
    const realFetch = globalThis.fetch;
    t.after(() => {
      globalThis.fetch = realFetch;
    });
    let calls = 0;
    globalThis.fetch = (async () => {
      calls++;
      return new Response(body, { status: 500 });
    }) as typeof fetch;
    await assert.rejects(
      new PinterestProvider().fetch('https://api.pinterest.com/v5/pins', { method: 'POST', body: '{}' }),
      (err: unknown) => err instanceof BadBody
    );
    assert.equal(calls, 1);
  });

  it('resends registering a media upload, never the Pin', () => {
    const provider = new PinterestProvider() as any;
    assert.equal(provider.resendsServerError('https://api.pinterest.com/v5/media', 'POST'), true);
    assert.equal(provider.resendsServerError('https://api.pinterest.com/v5/pins', 'POST'), false);
  });
});
