import 'reflect-metadata';
import assert from 'node:assert/strict';
import { afterEach, describe, it, mock } from 'node:test';
import { ShortLinkService } from './short.link.service.ts';
import type { ShortLinking } from './short-linking.interface.ts';
import { Kutt } from './providers/kutt.ts';

const original = ShortLinkService.provider;
const service = new ShortLinkService();

const useProvider = (convert: (link: string) => Promise<string>) => {
  ShortLinkService.provider = {
    shortLinkDomain: 'sho.rt',
    convertLinkToShortLink: (_id: string, link: string) => convert(link),
  } as unknown as ShortLinking;
};

describe('convertTextToShortLinks', () => {
  afterEach(() => {
    ShortLinkService.provider = original;
    mock.restoreAll();
  });

  it('replaces a link with the provider answer', async () => {
    useProvider(async () => 'https://sho.rt/abc');
    assert.deepEqual(
      await service.convertTextToShortLinks('org', ['see https://site.test/page']),
      ['see https://sho.rt/abc']
    );
  });

  it('keeps the original link when the provider answers with nothing', async () => {
    useProvider(async () => undefined as unknown as string);
    assert.deepEqual(
      await service.convertTextToShortLinks('org', ['see https://site.test/page']),
      ['see https://site.test/page']
    );
  });

  it('keeps the original link when the provider throws', async () => {
    mock.method(console, 'error', () => undefined);
    useProvider(async () => {
      throw new Error('403');
    });
    assert.deepEqual(
      await service.convertTextToShortLinks('org', [
        'a https://site.test/one and https://site.test/two',
      ]),
      ['a https://site.test/one and https://site.test/two']
    );
  });
});

// Upstream cc0fa12b1 and b84d72c3a.
describe('which links are shortened', () => {
  afterEach(() => {
    ShortLinkService.provider = original;
  });

  it('leaves the pictures of an HTML body alone', async () => {
    const asked: string[] = [];
    useProvider(async (link) => {
      asked.push(link);
      return 'https://sho.rt/abc';
    });
    const body =
      '<p>Read https://site.test/page</p><img src="https://cdn.test/pic.png">';
    assert.deepEqual(await service.convertTextToShortLinks('org', [body]), [
      '<p>Read https://sho.rt/abc</p><img src="https://cdn.test/pic.png">',
    ]);
    assert.deepEqual(asked, ['https://site.test/page']);
    assert.equal(
      service.askShortLinkedin(['<img src="https://cdn.test/pic.png">']),
      false
    );
  });

  it('reads the picture sources of hostile text quickly', async () => {
    useProvider(async () => 'https://sho.rt/abc');
    const text = 'https://site.test/a ' + '<img '.repeat(20000);
    const started = performance.now();
    service.askShortLinkedin([text]);
    await service.convertTextToShortLinks('org', [text]);
    const took = performance.now() - started;
    assert.ok(took < 1500, `took ${Math.round(took)} ms`);
  });

  it('sends a link with non-Latin letters percent-encoded, and stops at the sentence', async () => {
    const asked: string[] = [];
    useProvider(async (link) => {
      asked.push(link);
      return 'https://sho.rt/abc';
    });
    assert.deepEqual(
      await service.convertTextToShortLinks('org', [
        'See https://he.wikipedia.org/wiki/שלום. Thanks',
      ]),
      ['See https://sho.rt/abc. Thanks']
    );
    assert.deepEqual(asked, [
      `https://he.wikipedia.org/wiki/${encodeURIComponent('שלום')}`,
    ]);
  });
});

describe('Kutt clicks', () => {
  const realFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  it("reads a link's visit_count, found by its address in the list", async () => {
    const asked: string[] = [];
    globalThis.fetch = (async (url: string) => {
      asked.push(String(url));
      return new Response(
        JSON.stringify({
          total: 2,
          data: [
            // a search matches addresses by substring: only the exact one counts
            { id: 'u-1', address: 'abc1', target: 'https://site.test/other', visit_count: 9 },
            { id: 'u-2', address: 'abc', target: 'https://site.test/page', visit_count: 42 },
          ],
        })
      );
    }) as typeof fetch;

    assert.deepEqual(await new Kutt().linksStatistics(['https://kutt.it/abc']), [
      { short: 'https://kutt.it/abc', original: 'https://site.test/page', clicks: '42' },
    ]);
    assert.equal(new URL(asked[0]).pathname.endsWith('/links'), true);
    assert.equal(new URL(asked[0]).searchParams.get('search'), 'abc');
  });

  it('answers 0 for a link Kutt does not list, or when Kutt cannot be read', async () => {
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ total: 0, data: [] }))) as typeof fetch;
    assert.deepEqual(await new Kutt().linksStatistics(['https://kutt.it/gone']), [
      { short: 'https://kutt.it/gone', original: '', clicks: '0' },
    ]);

    globalThis.fetch = (async () => new Response('{}', { status: 401 })) as typeof fetch;
    assert.deepEqual(await new Kutt().linksStatistics(['https://kutt.it/abc']), [
      { short: 'https://kutt.it/abc', original: '', clicks: '0' },
    ]);
  });
});
