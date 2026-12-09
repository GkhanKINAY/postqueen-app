import 'reflect-metadata';
import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import { AuthService } from '@gitroom/helpers/auth/auth.service';
import { ListmonkProvider } from './listmonk.provider.ts';

const realFetch = globalThis.fetch;
let asked: { url: string; auth?: string; dispatcher: unknown }[] = [];

// One page of campaigns per request, in order
const pages = (...answers: unknown[][]) => {
  globalThis.fetch = (async (url: string, init: any = {}) => {
    asked.push({
      url: String(url),
      auth: init.headers?.Authorization,
      dispatcher: init.dispatcher,
    });
    return new Response(
      JSON.stringify({ data: { results: answers.shift() || [] } })
    );
  }) as typeof fetch;
};

const integration = () => {
  process.env.JWT_SECRET ||= 'test-secret';
  return {
    customInstanceDetails: AuthService.fixedEncryption(
      JSON.stringify({ url: 'https://list.example', username: 'api', password: 'secret' })
    ),
  } as any;
};

const filler = (count: number) =>
  Array.from({ length: count }, (_, i) => ({ uuid: `other-${i}` }));

afterEach(() => {
  globalThis.fetch = realFetch;
  asked = [];
});

describe('Listmonk post statistics', () => {
  it('finds the campaign by its uuid among the newest and reads its counts', async () => {
    pages(filler(50), [
      { uuid: 'mine', sent: 400, views: 120, clicks: 30, bounces: 2 },
      ...filler(3),
    ]);

    const series = await new ListmonkProvider().postAnalytics!(
      'list',
      'token',
      'mine',
      7,
      integration()
    );

    assert.deepEqual(
      asked.map((a) => a.url),
      [1, 2].map(
        (page) =>
          `https://list.example/api/campaigns?order_by=created_at&order=desc&no_body=true&per_page=50&page=${page}`
      )
    );
    assert.ok(
      asked.every(
        (a) =>
          a.auth === `Basic ${Buffer.from('api:secret').toString('base64')}` &&
          a.dispatcher
      )
    );
    assert.deepEqual(
      series.map((s) => [s.label, s.data[0].total]),
      [
        ['Sent', '400'],
        ['Views', '120'],
        ['Clicks', '30'],
        ['Bounces', '2'],
      ]
    );
  });

  it('stops at a short page, and after ten full ones', async () => {
    pages(filler(10));
    assert.deepEqual(
      await new ListmonkProvider().postAnalytics!('list', 't', 'mine', 7, integration()),
      []
    );
    assert.equal(asked.length, 1);

    asked = [];
    pages(...Array.from({ length: 12 }, () => filler(50)));
    assert.deepEqual(
      await new ListmonkProvider().postAnalytics!('list', 't', 'mine', 7, integration()),
      []
    );
    assert.equal(asked.length, 10);
  });

  it('answers nothing for a channel without its instance', async () => {
    pages([]);
    assert.deepEqual(await new ListmonkProvider().postAnalytics!('list', 't', 'mine', 7), []);
    assert.equal(asked.length, 0);
  });
});

// Answers each request with the next status and body, in order
const replies = (...answers: [number, unknown][]) => {
  const sent: { url: string; method?: string; body?: any }[] = [];
  globalThis.fetch = (async (url: string, init: any = {}) => {
    sent.push({
      url: String(url),
      method: init.method,
      body: init.body ? JSON.parse(init.body) : undefined,
    });
    const [status, body] = answers.shift() || [200, {}];
    return new Response(JSON.stringify(body), { status });
  }) as typeof fetch;
  return sent;
};

const code = Buffer.from(
  JSON.stringify({ url: 'https://list.example', username: 'api', password: 'secret' })
).toString('base64');

describe('Listmonk connect', () => {
  it('names the channel after the site', async () => {
    replies([200, { data: { 'app.site_name': 'News', 'app.logo_url': 'https://l.png' } }]);
    const auth: any = await new ListmonkProvider().authenticate({ code, codeVerifier: '' });
    assert.equal(auth.name, 'News');
    assert.equal(auth.picture, 'https://l.png');
  });

  it('connects an API user without settings:get, named after the address', async () => {
    replies([403, { message: 'permission denied: settings:get' }]);
    const auth: any = await new ListmonkProvider().authenticate({ code, codeVerifier: '' });
    assert.equal(auth.name, 'list.example');
    assert.equal(auth.accessToken, Buffer.from('api:secret').toString('base64'));
  });

  it('refuses credentials ListMonk does not know', async () => {
    replies([403, { message: 'invalid API credentials' }]);
    assert.equal(
      await new ListmonkProvider().authenticate({ code, codeVerifier: '' }),
      'Invalid credentials'
    );
  });
});

describe('Listmonk refusals', () => {
  const provider = new ListmonkProvider();

  it('asks for a reconnect when the API user is not known', () => {
    assert.equal(
      provider.handleErrors('{"message":"invalid API credentials"}', 403)?.type,
      'refresh-token'
    );
  });

  it('names the permission a role lacks', () => {
    const refused = provider.handleErrors(
      '{"message":"permission denied: campaigns:manage"}',
      403
    );
    assert.equal(refused?.type, 'bad-body');
    assert.match(refused!.value, /campaigns:manage permission/);
  });
});

describe('Listmonk lists', () => {
  it('reads every list in one request', async () => {
    const sent = replies([200, { data: { results: [{ id: 1, name: 'All' }] } }]);
    const lists = await new ListmonkProvider().list('t', {}, 'id', integration());
    assert.equal(sent[0].url, 'https://list.example/api/lists?per_page=all');
    assert.deepEqual(lists, [{ id: 1, name: 'All' }]);
  });
});

describe('Listmonk campaign', () => {
  const post = (subject: string) =>
    [
      {
        id: 'p1',
        message: '<p>Hello</p>',
        settings: { subject, list: '3', template: '0', preview: '' },
      },
    ] as any;

  it('names a campaign after its subject when the slug is empty', async () => {
    const sent = replies([200, { data: { uuid: 'u1', id: 9 } }], [200, {}]);
    await new ListmonkProvider().post('id', 't', post('你好世界'), integration());
    assert.equal(sent[0].body.name, '你好世界');

    const slugged = replies([200, { data: { uuid: 'u1', id: 9 } }], [200, {}]);
    await new ListmonkProvider().post('id', 't', post('Big News!'), integration());
    assert.equal(slugged[0].body.name, 'big-news');
  });

  it('links no preview that needs a login, only a public archive page', async () => {
    replies([200, { data: { uuid: 'u1', id: 9, archive: false } }], [200, {}]);
    const [draft] = await new ListmonkProvider().post('id', 't', post('Hi'), integration());
    assert.equal(draft.releaseURL, '');
    assert.equal(draft.postId, 'u1');

    replies(
      [200, { data: { uuid: 'u1', id: 9, archive: true, archive_slug: 'hi' } }],
      [200, {}]
    );
    const [archived] = await new ListmonkProvider().post('id', 't', post('Hi'), integration());
    assert.equal(archived.releaseURL, 'https://list.example/archive/hi');
  });
});
