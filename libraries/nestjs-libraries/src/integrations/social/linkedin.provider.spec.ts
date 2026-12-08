import 'reflect-metadata';
import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  LINKEDIN_API_VERSION,
  LINKEDIN_COMMENT_REFUSED,
  LinkedinProvider,
} from './linkedin.provider.ts';
import {
  LinkedinPageProvider,
  shareStatsUrl,
} from './linkedin.page.provider.ts';
import { BadBody } from '../social.abstract.ts';

const images = (count: number) =>
  Array.from({ length: count }, (_, i) => ({ path: `https://cdn.test/${i}.jpg` }));

for (const [name, provider] of [
  ['LinkedIn', new LinkedinProvider()],
  ['LinkedIn Page', new LinkedinPageProvider()],
] as const) {
  describe(`${name} multi-image posts`, () => {
    it('take up to 20 images', async () => {
      assert.equal(await provider.checkValidity([images(20)], {}), true);
      assert.equal(
        await provider.checkValidity([images(21)], {}),
        'LinkedIn multi-image posts can have up to 20 images.'
      );
    });

    it('do not cap the PDF carousel, which is one document', async () => {
      assert.equal(
        await provider.checkValidity([images(21)], {
          post_as_images_carousel: true,
        }),
        true
      );
    });
  });
}

const source = (file: string) =>
  readFileSync(fileURLToPath(new URL(file, import.meta.url)), 'utf8');

describe('LinkedIn API version', () => {
  it('is one constant, sent on every versioned call of both tiles and the pixel', () => {
    // 202306 was sunset on 2024-12-16, which broke the first comment
    assert.equal(LINKEDIN_API_VERSION, '202610');
    for (const file of [
      './linkedin.provider.ts',
      './linkedin.page.provider.ts',
      '../../track/providers/linkedin.pixel.provider.ts',
    ]) {
      const text = source(file);
      assert.doesNotMatch(text, /Linked[Ii]n-Version['"]\s*:\s*'\d{6}'/, file);
      assert.match(text, /'LinkedIn-Version': LINKEDIN_API_VERSION/, file);
    }
  });

  it('calls only the versioned API, apart from sign-in and the member profile', () => {
    for (const file of ['./linkedin.provider.ts', './linkedin.page.provider.ts']) {
      const unversioned = [
        ...source(file).matchAll(/api\.linkedin\.com\/v2\/([A-Za-z]+)/g),
      ].map((match) => match[1]);
      assert.deepEqual([...new Set(unversioned)].sort(), ['me', 'userinfo'], file);
    }
  });
});

// Answers the company lookup the way LinkedIn does.
class MentionLinkedinProvider extends LinkedinProvider {
  override async fetch() {
    return new Response(
      JSON.stringify({
        elements: [
          {
            id: 1234,
            localizedName: 'PostQueen',
            vanityName: 'postqueen',
            logoV2: { original: 'urn:li:digitalmediaAsset:C4D0' },
          },
        ],
      })
    );
  }
}

describe('LinkedIn storage rules', () => {
  it('looks company Pages up fresh instead of keeping them in the mention cache', async () => {
    const found = await new MentionLinkedinProvider().mention('token', {
      query: 'postqueen',
    });
    assert.deepEqual(found, [
      {
        id: '1234',
        label: 'PostQueen',
        // the versioned API gives a logo's address to the Page's admins only
        image: '',
        doNotCache: true,
      },
    ]);
  });

  it('keeps post statistics for at most a year on both tiles', () => {
    assert.equal(new LinkedinProvider().analyticsRetentionDays, 365);
    assert.equal(new LinkedinPageProvider().analyticsRetentionDays, 365);
  });

  it("reads a Page's name and logo again every eight weeks, and sets no limit for a member's own profile", () => {
    assert.equal(new LinkedinPageProvider().profileRetentionDays, 56);
    assert.equal(new LinkedinProvider().profileRetentionDays, undefined);
  });
});

for (const [name, provider] of [
  ['LinkedIn', new LinkedinProvider()],
  ['LinkedIn Page', new LinkedinPageProvider()],
] as const) {
  describe(`${name} errors`, () => {
    const answer = (body: object) => provider.handleErrors(JSON.stringify(body));

    it('tells an outage from a refused media file, and still retries both', () => {
      const outage = answer({ message: 'Service Unavailable', status: 503 });
      assert.equal(outage?.type, 'retry');
      assert.match(String(outage?.value), /temporarily unavailable/);
      assert.equal(answer({ code: 'SERVICE_UNAVAILABLE', status: 503 })?.type, 'retry');

      const forbidden = answer({ message: 'The resource is forbidden', status: 403 });
      assert.equal(forbidden?.type, 'retry');
      assert.match(String(forbidden?.value), /refused access to this post's media/);
    });

    it('retries a comment on a post LinkedIn has not finished', () => {
      assert.deepEqual(answer({ message: 'Unable to obtain activity urn:li:activity:1' }), {
        type: 'retry',
        value: 'LinkedIn was not ready to accept a comment on this post yet.',
      });
    });

    it('explains access, duplicate and length refusals without retrying', () => {
      for (const [body, text] of [
        [{ status: 403, code: 'ACCESS_DENIED', message: 'Not enough permissions' }, /cannot post here/],
        [{ status: 422, message: 'Content is a duplicate of urn:li:share:7000' }, /same text was posted recently/],
        [{ status: 422, code: 'FIELD_LENGTH_TOO_LONG' }, /under 3,000 characters/],
      ] as const) {
        const result = answer(body);
        assert.equal(result?.type, 'bad-body');
        assert.match(String(result?.value), text);
      }
    });

    it('leaves an unknown answer to the default handling', () => {
      assert.equal(answer({ status: 400, message: 'Something else' }), undefined);
    });
  });
}

// A LinkedIn Page channel's id goes into the API path and, before a page is
// picked, its placeholder is the root its tokens are shared by.
describe('LinkedIn Page ids', () => {
  const realFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  // Answers every call in order, and records the URLs asked.
  const answers = (...bodies: unknown[]) => {
    const asked: string[] = [];
    globalThis.fetch = (async (url: string) => {
      asked.push(String(url));
      return new Response(JSON.stringify(bodies.shift() ?? {}));
    }) as typeof fetch;
    return asked;
  };

  it('are organization ids, which are numeric', () => {
    const provider = new LinkedinPageProvider();
    assert.equal(provider.isPageId('108012345'), true);
    assert.equal(provider.isPageId('linkedin-page_abc123'), false);
    assert.equal(provider.isPageId('abc123'), false);
    assert.equal(provider.isPageId('../me'), false);
    assert.equal(provider.isPageId(''), false);
  });

  it('refuses a page that is not an organization id, without asking LinkedIn', async () => {
    const asked = answers({ id: 'member-1', localizedName: 'Someone' });

    await assert.rejects(
      new LinkedinPageProvider().fetchPageInformation('token', {
        page: '../me',
      }),
      /Invalid LinkedIn page/
    );
    assert.deepEqual(asked, []);
  });

  it('stops a post to a channel that never picked its page, without asking LinkedIn', async () => {
    const asked = answers();
    const provider = new LinkedinPageProvider();
    const post = [{ id: 'p1', message: 'hello', settings: {}, media: [] }];

    for (const [id, inBetweenSteps] of [
      ['linkedin-page_member-1', false],
      ['108012345', true],
    ] as const) {
      for (const send of [provider.post, provider.postPending]) {
        await assert.rejects(
          send.call(provider, id, 'token', post as any, {
            inBetweenSteps,
          } as any),
          (err: unknown) =>
            err instanceof BadBody &&
            /not linked to a LinkedIn page/.test(err.message)
        );
      }
    }
    assert.deepEqual(asked, []);
  });

  it('refuses a login whose profile came back without a member id', async () => {
    answers(
      {
        access_token: 'token',
        expires_in: 3600,
        refresh_token: 'refresh',
        scope: new LinkedinPageProvider().scopes.join(' '),
      },
      { name: 'Someone' },
      { vanityName: 'someone' }
    );

    await assert.rejects(
      new LinkedinPageProvider().authenticate({
        code: 'code',
        codeVerifier: '',
      }),
      /Could not load the LinkedIn profile/
    );
  });
});

describe('LinkedIn Page on the versioned API', () => {
  const realFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  // Answers each call by its path, and records what was asked.
  const linkedin = (routes: Record<string, (url: string) => [number, unknown]>) => {
    const asked: { url: string; version?: string; method: string }[] = [];
    globalThis.fetch = (async (url: string, init: RequestInit = {}) => {
      asked.push({
        url: String(url),
        method: init.method || 'GET',
        version: new Headers(init.headers).get('linkedin-version') ?? undefined,
      });
      const path = new URL(String(url)).pathname;
      const route = Object.keys(routes).find((key) => path.startsWith(key));
      const [status, body] = route ? routes[route](String(url)) : [404, {}];
      return new Response(JSON.stringify(body), { status });
    }) as typeof fetch;
    return asked;
  };

  it("lists the Pages the member manages with their names and logos", async () => {
    const asked = linkedin({
      '/rest/organizationAcls': () => [
        200,
        {
          elements: [
            { role: 'ADMINISTRATOR', state: 'APPROVED', organization: 'urn:li:organization:111' },
            // LinkedIn's samples also name the field this way
            { role: 'CONTENT_ADMINISTRATOR', state: 'APPROVED', organizationTarget: 'urn:li:organization:222' },
            { role: 'ANALYST', state: 'APPROVED', organization: 'urn:li:organization:333' },
          ],
        },
      ],
      '/rest/organizationsLookup': () => [
        200,
        {
          results: {
            '111': { id: 111, localizedName: 'PostQueen', vanityName: 'postqueen', logoV2: { original: 'urn:li:digitalmediaAsset:AAA' } },
            '222': { id: 222, localizedName: 'Forcegames', vanityName: 'forcegames', logoV2: { original: 'urn:li:digitalmediaAsset:BBB' } },
          },
        },
      ],
      '/rest/images/': (url) =>
        decodeURIComponent(url).endsWith('urn:li:image:AAA')
          ? [200, { downloadUrl: 'https://media.licdn.test/aaa.png' }]
          : [403, { message: 'Accessing this image resource is forbidden' }],
    });

    assert.deepEqual(await new LinkedinPageProvider().companies('token'), [
      { id: '111', page: '111', username: 'postqueen', name: 'PostQueen', picture: 'https://media.licdn.test/aaa.png' },
      // a logo it cannot read leaves no picture, and the Page still connects
      { id: '222', page: '222', username: 'forcegames', name: 'Forcegames', picture: '' },
    ]);
    assert.match(asked[1].url, /organizationsLookup\?ids=List\(111,222\)$/);
    assert.ok(asked.every((call) => call.version === LINKEDIN_API_VERSION));
  });

  it("reads one Page's name and logo the same way", async () => {
    linkedin({
      '/rest/organizationsLookup': () => [
        200,
        { results: { '111': { id: 111, localizedName: 'PostQueen', vanityName: 'postqueen', logoV2: { original: 'urn:li:digitalmediaAsset:AAA' } } } },
      ],
      '/rest/images/': () => [200, { downloadUrl: 'https://media.licdn.test/aaa.png' }],
    });
    assert.deepEqual(
      await new LinkedinPageProvider().fetchPageInformation('token', { page: '111' }),
      {
        id: 111,
        name: 'PostQueen',
        access_token: 'token',
        picture: 'https://media.licdn.test/aaa.png',
        username: 'postqueen',
      }
    );
  });

  it('asks for statistics of a share as shares and of a ugcPost as ugcPosts', () => {
    assert.match(
      shareStatsUrl('111', 'urn:li:share:1'),
      /&shares=List\(urn%3Ali%3Ashare%3A1\)$/
    );
    assert.match(
      shareStatsUrl('111', 'urn:li:ugcPost:2'),
      /&ugcPosts=List\(urn%3Ali%3AugcPost%3A2\)$/
    );
    assert.match(shareStatsUrl('111', 'urn:li:share:1'), /^https:\/\/api\.linkedin\.com\/rest\//);
  });

  it("shows a post's engagement as a percentage averaged over the range", async () => {
    linkedin({
      '/rest/organizationalEntityShareStatistics': () => [
        200,
        { elements: [{ totalShareStatistics: { impressionCount: 200, engagement: 0.0345, likeCount: 5 } }] },
      ],
      '/rest/socialActions/': () => [200, {}],
    });
    const stats = await new LinkedinPageProvider().postAnalytics('111', 'token', 'urn:li:ugcPost:2', 7);
    const engagement = stats.find((row) => row.label === 'Engagement') as any;
    assert.equal(engagement.data[0].total, 3.45);
    assert.equal(engagement.average, true);
    assert.equal(engagement.unit, 'percent');
    assert.equal((stats.find((row) => row.label === 'Impressions') as any).average, undefined);
  });

  it('fails a statistics read LinkedIn refused, instead of keeping zeros', async () => {
    linkedin({
      '/rest/organizationalEntityShareStatistics': () => [403, { status: 403, message: 'Not enough permissions' }],
      '/rest/socialActions/': () => [403, { status: 403, message: 'Not enough permissions' }],
    });
    await assert.rejects(
      new LinkedinPageProvider().postAnalytics('111', 'token', 'urn:li:share:1', 7)
    );
  });

  it('counts likes and comments only from the summaries LinkedIn sent', async () => {
    linkedin({
      '/rest/organizationalEntityShareStatistics': () => [200, { elements: [] }],
      '/rest/socialActions/': () => [200, { likesSummary: { totalLikes: 4 } }],
    });
    const stats = await new LinkedinPageProvider().postAnalytics('111', 'token', 'urn:li:share:1', 7);
    assert.deepEqual(stats.map((row) => row.label), ['Likes']);
    assert.equal((stats[0] as any).data[0].total, 4);
  });

  it('says the comment was refused, not the post, when LinkedIn denies a comment', async () => {
    linkedin({
      '/rest/socialActions/': () => [403, { status: 403, serviceErrorCode: 100, code: 'ACCESS_DENIED', message: 'Not enough permissions to access: partnerApiSocialActions.CREATE' }],
    });
    await assert.rejects(
      new LinkedinPageProvider().comment(
        '111',
        'urn:li:share:1',
        undefined,
        'token',
        [{ id: 'c1', message: 'First comment', settings: {}, media: [] }] as any,
        {} as any
      ),
      (err: unknown) =>
        err instanceof BadBody && err.message === LINKEDIN_COMMENT_REFUSED
    );
  });
});

describe('LinkedIn writes resent after a 500', () => {
  it('resends the upload steps, never the post', () => {
    for (const provider of [new LinkedinProvider(), new LinkedinPageProvider()] as any[]) {
      assert.equal(provider.resendsServerError('https://api.linkedin.com/rest/images?action=initializeUpload', 'POST'), true);
      assert.equal(provider.resendsServerError('https://api.linkedin.com/rest/videos?action=finalizeUpload', 'POST'), true);
      assert.equal(provider.resendsServerError('https://www.linkedin.com/dms-uploads/abc', 'PUT'), true);
      assert.equal(provider.resendsServerError('https://api.linkedin.com/rest/posts', 'POST'), false);
      assert.equal(provider.resendsServerError('https://api.linkedin.com/rest/socialActions/x/comments', 'POST'), false);
    }
  });
});

describe('LinkedIn unavailable while creating a post', () => {
  const body = JSON.stringify({ status: 503, code: 'SERVICE_UNAVAILABLE', message: 'Service Unavailable' });

  it('fails for good on creating a post or a comment, and asks again on an upload step', () => {
    for (const provider of [new LinkedinProvider(), new LinkedinPageProvider()]) {
      for (const url of [
        'https://api.linkedin.com/rest/posts',
        'https://api.linkedin.com/rest/socialActions/urn%3Ali%3Ashare%3A1/comments',
      ]) {
        const handled = provider.handleErrors(body, 503, { url, method: 'POST' });
        assert.equal(handled?.type, 'bad-body', url);
        assert.match(handled!.value, /may be live anyway/);
      }
      assert.equal(
        provider.handleErrors(body, 503, {
          url: 'https://api.linkedin.com/rest/images?action=initializeUpload',
          method: 'POST',
        })?.type,
        'retry'
      );
    }
  });
});
