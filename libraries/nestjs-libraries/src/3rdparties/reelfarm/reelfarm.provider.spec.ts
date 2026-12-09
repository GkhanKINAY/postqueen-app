import 'reflect-metadata';
import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import { HttpException } from '@nestjs/common';
import { ReelFarmProvider } from './reelfarm.provider.ts';

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

// Answers GET /videos per video_type, and records what was asked.
const reelfarm = (
  answer: (type: string, offset: number) => [number, unknown, Record<string, string>?]
) => {
  const asked: URL[] = [];
  globalThis.fetch = (async (input: string) => {
    const url = new URL(String(input));
    asked.push(url);
    const [status, body, headers] = answer(
      url.searchParams.get('video_type') || '',
      Number(url.searchParams.get('offset'))
    );
    return new Response(JSON.stringify(body), { status, headers });
  }) as typeof fetch;
  return asked;
};

const videos = (type: string, count: number) =>
  Array.from({ length: count }, (_, i) => ({
    video_type: type,
    status: 'completed',
    video_url: `https://cdn.test/${type}-${i}.mp4`,
  }));

describe('Reel.Farm media library', () => {
  it('shows both kinds on one page, and counts pages from the totals Reel.Farm answers', async () => {
    const asked = reelfarm((type) =>
      type === 'ugc'
        ? [200, { videos: videos('ugc', 10), total: 45, limit: 10, offset: 10 }]
        : [200, { videos: videos('greenscreen', 3), total: 13, limit: 10, offset: 10 }]
    );

    const { results, pages } = await new ReelFarmProvider().listMedia('rf_key', {
      page: 2,
    });

    assert.equal(pages, 5);
    assert.equal(results.filter((r) => r.name === 'ugc').length, 10);
    assert.equal(results.filter((r) => r.name === 'greenscreen').length, 3);
    // The list documents no id: the file's address stands in for one
    assert.equal(results[0].id, 'https://cdn.test/ugc-0.mp4');
    assert.deepEqual(
      asked.map((url) => [
        url.searchParams.get('video_type'),
        url.searchParams.get('limit'),
        url.searchParams.get('offset'),
      ]),
      [
        ['ugc', '10', '10'],
        ['greenscreen', '10', '10'],
      ]
    );
  });

  it("says Reel.Farm's rate limit instead of an empty library", async () => {
    reelfarm(() => [
      429,
      { error: 'Rate limit exceeded. Try again in 45 seconds.', code: 'RATE_LIMITED' },
      { 'Retry-After': '45' },
    ]);
    await assert.rejects(
      new ReelFarmProvider().listMedia('rf_key', { page: 1 }),
      (err: unknown) =>
        err instanceof HttpException &&
        err.getStatus() === 429 &&
        /45 seconds/.test(err.message)
    );
  });

  it('imports each video as made with AI, without its signed query', async () => {
    assert.deepEqual(
      await new ReelFarmProvider().importMedia('rf_key', [
        { url: 'https://cdn.reel.test/a.mp4?sig=1', name: 'A' },
        { url: '', name: 'empty' },
      ]),
      [{ url: 'https://cdn.reel.test/a.mp4', name: 'A', aiGenerated: true }]
    );
  });
});
