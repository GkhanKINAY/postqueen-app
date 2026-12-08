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
