import 'reflect-metadata';
import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import { FacebookProvider } from './facebook.provider.ts';
import { RefreshToken } from '../social.abstract.ts';

// The body a page post sends to /feed, with every Graph call answered here.
const feedBody = async (media: string[]) => {
  const provider = new FacebookProvider();
  let feed: any;
  (provider as any).fetch = async (url: string, init: RequestInit) => {
    if (url.includes('/feed?')) {
      feed = JSON.parse(String(init.body));
      return {
        json: async () => ({
          id: 'post',
          permalink_url: 'https://fb.test/post',
        }),
      };
    }
    return { json: async () => ({ id: 'photo' }) };
  };
  await provider.post(
    'page',
    'token',
    [
      {
        id: 'p',
        message: 'hello',
        settings: { url: 'https://postqueen.ai' },
        media: media.map((path) => ({ path })),
      },
    ] as any,
    {} as any
  );
  return feed;
};

describe('Facebook embedded URL', () => {
  it('goes out with a text post', async () => {
    const body = await feedBody([]);
    assert.equal(body.link, 'https://postqueen.ai');
    assert.equal(body.attached_media, undefined);
  });

  it('goes out with a post with photos too, as upstream sends it', async () => {
    const body = await feedBody(['https://cdn.test/a.jpg']);
    assert.equal(body.link, 'https://postqueen.ai');
    assert.deepEqual(body.attached_media, [{ media_fbid: 'photo' }]);
  });
});

// Every Graph call a page post makes, answered here; `failEdit` makes the
// AI label edit fail the way a refused call does.
const postCalls = async (
  settings: Record<string, unknown>,
  media: string[],
  failEdit = false
) => {
  const provider = new FacebookProvider();
  const calls: { url: string; body?: any }[] = [];
  (provider as any).fetch = async (url: string, init: RequestInit = {}) => {
    calls.push({ url, body: init.body ? JSON.parse(String(init.body)) : undefined });
    if (failEdit && /\/v27\.0\/post\?/.test(url)) {
      throw new Error('(#100) Invalid parameter');
    }
    return {
      json: async () =>
        url.includes('/feed?')
          ? { id: 'post', permalink_url: 'https://fb.test/post' }
          : url.includes('/videos?')
            ? { id: 'video', permalink_url: 'https://fb.test/video' }
            : { id: 'photo' },
    };
  };
  const result = await provider.post(
    'page',
    'token',
    [
      {
        id: 'p',
        message: 'hello',
        settings,
        media: media.map((path) => ({ path })),
      },
    ] as any,
    {} as any
  );
  return { calls, result };
};

describe('Facebook Made with AI', () => {
  const edits = (calls: { url: string }[]) =>
    calls.filter((c) => c.url.includes('/post?'));

  it('labels a text or photo post with an edit on v27.0, after it is live', async () => {
    for (const media of [[], ['https://cdn.test/a.jpg']]) {
      const { calls } = await postCalls({ made_with_ai: true }, media);
      const [edit] = edits(calls);
      assert.match(edit.url, /^https:\/\/graph\.facebook\.com\/v27\.0\/post\?/);
      assert.deepEqual(edit.body, { is_ai_generated: true });
      assert.equal(calls.at(-1), edit);
    }
  });

  it('makes no extra call without the setting', async () => {
    for (const media of [[], ['https://cdn.test/a.mp4']]) {
      for (const settings of [{}, { made_with_ai: false }]) {
        const { calls, result } = await postCalls(settings, media);
        assert.deepEqual(edits(calls), []);
        assert.ok(calls.every((c) => !c.url.includes('v27.0')));
        assert.equal(result[0].status, 'success');
      }
    }
  });

  it('makes no extra call for a story', async () => {
    const provider = new FacebookProvider();
    const urls: string[] = [];
    (provider as any).fetch = async (url: string) => {
      urls.push(url);
      return {
        json: async () => ({ id: 'photo', video_id: 'v', upload_url: 'u' }),
      };
    };
    await provider.postPending(
      'page',
      'token',
      [
        {
          id: 'p',
          message: 'hello',
          settings: { post_type: 'story', made_with_ai: true },
          media: [{ path: 'https://cdn.test/a.jpg' }],
        },
      ] as any,
      {} as any
    );
    assert.ok(urls.length > 0);
    assert.deepEqual(edits(urls.map((url) => ({ url }))), []);
    assert.ok(urls.every((url) => !url.includes('v27.0')));
  });

  // A video is labelled through its Page post, and Facebook refuses the edit
  // until the video finished processing: the post goes pending, the checks
  // wait for the video, and finalizePost sends the edit.
  const videoGraph = (
    answer: {
      status?: string | (() => never);
      postId?: string | (() => never);
      failEdit?: boolean;
    } = {}
  ) => {
    const provider = new FacebookProvider();
    const calls: { url: string; method: string; body?: any }[] = [];
    (provider as any).fetch = async (url: string, init: RequestInit = {}) => {
      calls.push({
        url,
        method: String(init.method || 'GET'),
        body: init.body ? JSON.parse(String(init.body)) : undefined,
      });
      if (url.includes('/videos?')) {
        return new Response(
          JSON.stringify({ id: 'video', permalink_url: 'https://fb.test/video' })
        );
      }
      if (url.includes('fields=status')) {
        if (typeof answer.status === 'function') {
          answer.status();
        }
        return new Response(
          JSON.stringify({ status: { video_status: answer.status ?? 'ready' } })
        );
      }
      if (url.includes('fields=post_id')) {
        if (typeof answer.postId === 'function') {
          answer.postId();
        }
        return new Response(JSON.stringify({ post_id: answer.postId ?? '123' }));
      }
      if (answer.failEdit && /\/v27\.0\/page_123\?/.test(url)) {
        throw new Error('(#100) Invalid parameter');
      }
      return new Response(JSON.stringify({ success: true }));
    };
    return { provider, calls };
  };
  const integration = { internalId: 'page' } as any;
  const videoPost = (settings: Record<string, unknown>) =>
    [
      {
        id: 'p',
        message: 'hello',
        settings,
        media: [{ path: 'https://cdn.test/a.mp4' }],
      },
    ] as any;

  it('labels a video post on its Page post, once Facebook has processed it', async () => {
    const { provider, calls } = videoGraph();
    const [pending] = await provider.postPending(
      'page',
      'token',
      videoPost({ made_with_ai: true }),
      integration
    );
    assert.equal(pending.status, 'pending');
    assert.equal(pending.pendingData.postType, 'video');
    assert.equal(pending.pendingData.videoId, 'video');
    // live already, and nothing labelled yet
    assert.equal(calls.length, 1);
    assert.match(calls[0].url, /\/page\/videos\?/);

    const check = await provider.checkPostStatus(
      'token',
      pending.pendingData,
      integration
    );
    assert.equal(check.status, 'ready');
    const done = await provider.finalizePost(
      'token',
      (check as any).pendingData,
      integration
    );
    assert.deepEqual(done, {
      status: 'completed',
      postId: 'video',
      releaseURL: 'https://www.facebook.com/reel/video',
    });
    const [read, edit] = calls.slice(2);
    assert.match(
      read.url,
      /^https:\/\/graph\.facebook\.com\/v27\.0\/video\?fields=post_id&/
    );
    assert.match(edit.url, /^https:\/\/graph\.facebook\.com\/v27\.0\/page_123\?/);
    assert.equal(edit.method, 'POST');
    assert.deepEqual(edit.body, { is_ai_generated: true });
  });

  it('waits while the video is still processing', async () => {
    const { provider } = videoGraph({ status: 'processing' });
    const pendingData = { postType: 'video', videoId: 'video', started: Date.now() };
    const check = await provider.checkPostStatus('token', pendingData as any, integration);
    assert.deepEqual(check, { status: 'pending', pendingData });
  });

  it('never fails or leaves unconfirmed a live video over its label', async () => {
    const completed = {
      status: 'completed',
      postId: 'video',
      releaseURL: 'https://www.facebook.com/reel/video',
    };
    const fresh = { postType: 'video', videoId: 'video', started: Date.now() };
    const late = { ...fresh, started: Date.now() - 8 * 60 * 1000 };
    const refused = () => {
      throw new RefreshToken('facebook', '{}', '{}', 'Error validating access token');
    };

    // processing failed: completes unlabelled
    assert.deepEqual(
      await videoGraph({ status: 'error' }).provider.checkPostStatus('token', fresh as any, integration),
      completed
    );
    // a failed check is tried again, until the wait is over
    assert.equal(
      (await videoGraph({ status: refused }).provider.checkPostStatus('token', fresh as any, integration)).status,
      'pending'
    );
    for (const status of [refused, 'processing']) {
      assert.deepEqual(
        await videoGraph({ status }).provider.checkPostStatus('token', late as any, integration),
        completed
      );
    }
    // no start time to wait from
    assert.deepEqual(
      await videoGraph({ status: 'processing' }).provider.checkPostStatus(
        'token',
        { postType: 'video', videoId: 'video' } as any,
        integration
      ),
      completed
    );
    // the post id cannot be read, or the edit is refused
    for (const answer of [{ postId: refused }, { failEdit: true }]) {
      assert.deepEqual(
        await videoGraph(answer).provider.finalizePost('token', fresh as any, integration),
        completed
      );
    }
    // no Page post once the wait is over
    assert.deepEqual(
      await videoGraph({ postId: '' }).provider.finalizePost('token', late as any, integration),
      completed
    );
  });

  // The Page post can appear a little after the video is ready: the workflow
  // checks again while the wait lasts, then labels it.
  it('asks again when the Page post is not there yet', async () => {
    const fresh = { postType: 'video', videoId: 'video', started: Date.now() };
    const { provider, calls } = videoGraph({ postId: '' });
    assert.deepEqual(
      await provider.finalizePost('token', fresh as any, integration),
      { status: 'pending', pendingData: fresh }
    );
    assert.ok(calls.every((c) => !/\/page_/.test(c.url)));
  });

  // The old workflows retry an activity that outlasts 10 minutes, which would
  // publish the video again: there it goes out at once, unlabelled, as before.
  it('publishes a video at once and unlabelled on the blocking path of the old workflows', async () => {
    const { provider, calls } = videoGraph({ status: 'processing' });
    const [result] = await provider.post(
      'page',
      'token',
      videoPost({ made_with_ai: true }),
      integration
    );
    assert.deepEqual(result, {
      id: 'p',
      postId: 'video',
      releaseURL: 'https://www.facebook.com/reel/video',
      status: 'success',
    });
    assert.equal(calls.length, 1);
    assert.ok(calls.every((c) => !c.url.includes('v27.0')));
  });

  it('never fails a live post over the label', async () => {
    const { result } = await postCalls({ made_with_ai: true }, [], true);
    assert.equal(result[0].status, 'success');
    assert.equal(result[0].postId, 'post');
  });

  // The video story finish call takes is_ai_generated; photo_stories takes
  // only the photo (https://developers.facebook.com/docs/page-stories-api).
  const storyPublishes = async (settings: Record<string, unknown>) => {
    const provider = new FacebookProvider();
    const urls: string[] = [];
    (provider as any).fetch = async (url: string) => {
      urls.push(url);
      return new Response(
        JSON.stringify(
          url.includes('fields=status')
            ? { status: { video_status: 'ready' } }
            : { id: 'photo', video_id: 'video', upload_url: 'https://upload.test', post_id: 'story' }
        )
      );
    };
    const [pending] = await provider.postPending(
      'page',
      'token',
      [
        {
          id: 'p',
          message: 'hello',
          settings: { post_type: 'story', ...settings },
          media: [{ path: 'https://cdn.test/a.mp4' }, { path: 'https://cdn.test/b.jpg' }],
        },
      ] as any,
      { internalId: 'page' } as any
    );
    let pendingData = pending.pendingData;
    const integration = { internalId: 'page' } as any;
    for (let step = 0; step < 10; step++) {
      const check = await provider.checkPostStatus('token', pendingData as any, integration);
      const result = await provider.finalizePost('token', (check as any).pendingData, integration);
      if (result.status === 'completed') {
        break;
      }
      pendingData = (result as any).pendingData;
    }
    return urls.filter((url) => /video_stories\?upload_phase=finish|photo_stories/.test(url));
  };

  it('labels the videos of a story on the finish call, never its photos', async () => {
    const [video, photo] = await storyPublishes({ made_with_ai: true });
    assert.match(video, /upload_phase=finish&video_id=video&is_ai_generated=true&/);
    assert.match(photo, /photo_stories\?photo_id=photo&/);
    assert.doesNotMatch(photo, /is_ai_generated/);
  });

  it('leaves a story without the setting as it was', async () => {
    for (const settings of [{}, { made_with_ai: false }]) {
      for (const url of await storyPublishes(settings)) {
        assert.doesNotMatch(url, /is_ai_generated/);
      }
    }
  });

  // Media PostQueen's generators made is labeled unless unticked; the label
  // never fails a post (an edit after publishing, or the finish call).
  it('labels media PostQueen made unless the person unticks it', () => {
    assert.equal(new FacebookProvider().aiLabelAutoApply, true);
  });
});

// "A video story can not exceed 60 seconds"; the composer measured it.
describe('Facebook story video length', () => {
  const video = [{ path: 'https://cdn.test/clip.mp4' }];

  it('refuses a story video over 60 seconds before scheduling', async () => {
    assert.equal(
      await new FacebookProvider().checkValidity([video], {
        post_type: 'story',
        pq_story_video_seconds: { 'https://cdn.test/clip.mp4': 75 },
      }),
      'Story video 1 is 75 seconds long. Facebook stories take videos of up to 60 seconds. Trim it, or post it as a video post.'
    );
  });

  it('leaves a story that fits, or was never measured, to Facebook', async () => {
    for (const seconds of [{ 'https://cdn.test/clip.mp4': 59.5 }, undefined]) {
      assert.equal(
        await new FacebookProvider().checkValidity([video], {
          post_type: 'story',
          pq_story_video_seconds: seconds,
        }),
        true
      );
    }
  });
});

describe('Facebook post metrics availability', () => {
  const provider = new FacebookProvider();
  const hoursAgo = (h: number) => new Date(Date.now() - h * 60 * 60 * 1000);

  it('never asks for a Page story, which has no insights live or expired', () => {
    for (const age of [1, 25]) {
      assert.equal(
        provider.postMetricsAvailable({ settings: { post_type: 'story' }, publishDate: hoursAgo(age) }),
        false
      );
    }
  });

  it('keeps asking for posts and reels', () => {
    for (const settings of [{ post_type: 'post' }, { post_type: 'reel' }, {}]) {
      assert.equal(provider.postMetricsAvailable({ settings, publishDate: hoursAgo(24 * 60) }), true);
    }
  });
});

// Metrics Meta removed on 2026-06-15. One of them fails a whole insights
// request with "(#100) The value must be a valid insights metric"; the last
// three were measured doing so on v25.0 on 2026-10-20.
const REMOVED_META_METRICS = [
  /^total_video_impressions/,
  /^page_impressions/,
  /^page_posts_impressions/,
  /^page_video_views/,
  /^post_impressions/,
  /^total_video_views_unique$/,
];

describe('Facebook post metrics', () => {
  // Graph's answer per id, edge and metric list, with every request kept.
  const graph = (answer: (id: string, edge: string, metrics: string) => [number, object]) => {
    const provider = new FacebookProvider();
    const original = globalThis.fetch;
    const asked: string[] = [];
    const respond = async (url: string) => {
      const [path, query] = String(url).split('?');
      const [id, edge] = path.split('/').slice(-2);
      const metrics = new URLSearchParams(query).get('metric') || '';
      asked.push(`${id}/${edge}:${metrics}`);
      const [status, body] = answer(id, edge, metrics);
      return new Response(JSON.stringify(body), { status });
    };
    globalThis.fetch = respond as typeof fetch;
    (provider as any).fetch = respond;
    return {
      provider,
      asked,
      restore: () => {
        globalThis.fetch = original;
      },
    };
  };
  const removed = (asked: string[]) =>
    asked.flatMap((a) =>
      a
        .split(':')[1]
        .split(',')
        .filter((m) => REMOVED_META_METRICS.some((r) => r.test(m)))
    );
  // A feed post's answer as measured: the views come back once per period,
  // and nobody reacting is an empty object.
  const feedData = {
    data: [
      { name: 'post_total_media_view_unique', period: 'lifetime', values: [{ value: 40 }] },
      { name: 'post_reactions_by_type_total', period: 'lifetime', values: [{ value: {} }] },
      { name: 'post_clicks', period: 'lifetime', values: [{ value: 2 }] },
      { name: 'post_clicks_by_type', period: 'lifetime', values: [{ value: {} }] },
      { name: 'post_total_media_view_unique', period: 'day', values: [{ value: 0 }] },
    ],
  };
  // A reel's answer as measured: the total_video_* metrics are left out.
  const reelData = {
    data: [
      { name: 'fb_reels_total_plays', period: 'lifetime', values: [{ value: 12 }] },
      { name: 'post_video_likes_by_reaction_type', period: 'lifetime', values: [{ value: {} }] },
      { name: 'post_video_social_actions', period: 'lifetime', values: [{ value: { COMMENT: 1 } }] },
    ],
  };
  const answer = (id: string): [number, object] => [200, id.includes('_') ? feedData : reelData];

  it('never asks for a metric Meta removed, on any statistics request', async () => {
    const g = graph((id) => (id === 'page' ? [200, { data: [] }] : answer(id)));
    try {
      await g.provider.analytics('page', 'token', 7);
      await g.provider.postAnalytics('fb', 'token', 'page_post', 7);
      await g.provider.postAnalytics('fb', 'token', '987', 7);
      await g.provider.postsAnalytics('fb', 'token', ['page_post', '987']);
      assert.equal(g.asked.length, 5);
      assert.deepEqual(removed(g.asked), []);
    } finally {
      g.restore();
    }
  });

  it('asks a reel or video once, and maps the reel plays and empty reactions', async () => {
    const g = graph(answer);
    try {
      const [row] = await g.provider.postsAnalytics('fb', 'token', ['987']);
      assert.deepEqual(g.asked, [
        '987/video_insights:total_video_views,total_video_reactions_by_type_total,fb_reels_total_plays,post_video_likes_by_reaction_type,post_video_social_actions',
      ]);
      assert.deepEqual(
        [row.impressions, row.reactions, row.comments, row.shares],
        [12, 0, 1, null]
      );
    } finally {
      g.restore();
    }
  });

  it("keeps a feed post's lifetime views and counts no reactions as 0", async () => {
    const g = graph(answer);
    try {
      const [row] = await g.provider.postsAnalytics('fb', 'token', ['page_post']);
      assert.deepEqual([row.impressions, row.reactions], [40, 0]);
      const series = await g.provider.postAnalytics('fb', 'token', 'page_post', 7);
      assert.deepEqual(
        series.map((s) => [s.label, s.data[0].total]),
        [
          ['Impressions', '40'],
          ['Reactions', '0'],
          ['Clicks', '2'],
          ['Clicks by Type', '0'],
        ]
      );
    } finally {
      g.restore();
    }
  });

  it('shows a reel in the Statistics modal from the same metrics', async () => {
    const g = graph(answer);
    try {
      const series = await g.provider.postAnalytics('fb', 'token', '987', 7);
      assert.deepEqual(
        series.map((s) => s.label),
        ['Plays', 'Reactions', 'Engagement']
      );
    } finally {
      g.restore();
    }
  });

  it('stays quiet for a story, and still flags a dead token', async () => {
    const story = graph(() => [
      400,
      { error: { message: '(#100) Tried accessing nonexisting field (video_insights)', code: 100 } },
    ]);
    try {
      assert.deepEqual(await story.provider.postsAnalytics('fb', 'token', ['555']), []);
      assert.equal(story.asked.length, 1);
    } finally {
      story.restore();
    }
    const dead = graph(() => [
      400,
      { error: { message: 'Error validating access token: Session has expired', code: 190 } },
    ]);
    try {
      await assert.rejects(
        dead.provider.postsAnalytics('fb', 'token', ['987']),
        RefreshToken
      );
    } finally {
      dead.restore();
    }
  });
});

// The page list goes to the browser for the picker; the picked page's token is
// read again on the server when it is saved.
describe('Facebook page picker', () => {
  const realFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  const page = {
    id: '1001',
    name: 'Brand',
    username: 'brand',
    access_token: 'page-token',
    picture: { data: { url: 'https://fb.test/brand.png' } },
  };
  const graph = () => {
    globalThis.fetch = (async (url: string) =>
      new Response(
        JSON.stringify(
          String(url).includes('/me/accounts')
            ? { data: [page] }
            : { data: [] }
        )
      )) as typeof fetch;
  };

  it('lists the pages without their page tokens', async () => {
    graph();

    const pages = await new FacebookProvider().pages('user-token');

    assert.deepEqual(pages, [
      {
        id: '1001',
        name: 'Brand',
        username: 'brand',
        picture: { data: { url: 'https://fb.test/brand.png' } },
        disabledReason: undefined,
      },
    ]);
    assert.equal(JSON.stringify(pages).includes('page-token'), false);
  });

  // A page found through a business portfolio but left unticked in the
  // Facebook dialog comes without a token: it cannot be saved, so the picker
  // shows it as not selectable.
  const business = (listings: Record<string, unknown[]>) => {
    globalThis.fetch = (async (url: string) => {
      const href = String(url);
      const key = Object.keys(listings).find((part) => href.includes(part));
      return new Response(
        JSON.stringify(
          href.includes('/me/businesses')
            ? { data: [{ id: 'biz' }] }
            : { data: key ? listings[key] : [] }
        )
      );
    }) as typeof fetch;
  };
  const untokened = { ...page, id: '2002', access_token: undefined };

  it('marks a page that was not granted, and sends no token either way', async () => {
    business({ '/me/accounts': [page], '/owned_pages': [untokened] });

    const pages = await new FacebookProvider().pages('user-token');

    assert.deepEqual(
      pages.map((p: any) => [p.id, p.disabledReason]),
      [
        ['1001', undefined],
        ['2002', 'not_granted'],
      ]
    );
    assert.equal(JSON.stringify(pages).includes('page-token'), false);
  });

  it('takes a listing with the token over an earlier one without', async () => {
    business({
      '/owned_pages': [{ ...page, access_token: undefined }],
      '/client_pages': [page],
    });

    const pages = await new FacebookProvider().pages('user-token');

    assert.deepEqual(
      pages.map((p: any) => [p.id, p.disabledReason]),
      [['1001', undefined]]
    );
  });

  it('still saves the picked page with its token', async () => {
    graph();

    const saved = await new FacebookProvider().fetchPageInformation(
      'user-token',
      { page: '1001' }
    );

    assert.equal(saved.id, '1001');
    assert.equal(saved.access_token, 'page-token');
  });
});

describe('Facebook Login dialog', () => {
  // Meta only asks again for a permission someone unticked once when the
  // dialog says so, or every reconnect fails the scope check.
  it('asks again for permissions declined before, for both Facebook Login tiles', async () => {
    const { InstagramProvider } = await import('./instagram.provider.ts');
    for (const provider of [new FacebookProvider(), new InstagramProvider()]) {
      const { url } = await provider.generateAuthUrl();
      const query = new URL(url).searchParams;
      assert.equal(query.get('auth_type'), 'rerequest', provider.identifier);
      // The scopes and the rest of the dialog are what they were.
      assert.equal(query.get('scope'), provider.scopes.join(','), provider.identifier);
      assert.ok(query.get('state'), provider.identifier);
    }
  });
});

describe('Facebook errors on the calls that publish', () => {
  const graph = 'https://graph.facebook.com/v25.0/123';
  const sorry = JSON.stringify({ error: { message: 'Sorry, something went wrong.', code: 1 } });

  it('fails for good on a publish, which may be live, and asks again on an upload step or a read', () => {
    const provider = new FacebookProvider();
    for (const url of [
      `${graph}/feed?access_token=t&fields=id,permalink_url`,
      `${graph}/videos?access_token=t&fields=id,permalink_url`,
      `${graph}/comments?access_token=t&fields=id,permalink_url`,
      `${graph}/photo_stories?photo_id=1&access_token=t`,
      `${graph}/video_stories?upload_phase=finish&video_id=1&access_token=t`,
    ]) {
      const handled = provider.handleErrors(sorry, 500, { url, method: 'POST' });
      assert.equal(handled?.type, 'bad-body', url);
      assert.match(handled!.value, /may be live anyway/);
    }
    for (const request of [
      { url: `${graph}/video_stories?upload_phase=start&access_token=t`, method: 'POST' },
      {
        url: `${graph}/photos?access_token=t`,
        method: 'POST',
        body: JSON.stringify({ url: 'https://cdn.test/a.jpg', published: false }),
      },
      { url: `${graph}/feed?access_token=t`, method: 'GET' },
    ]) {
      assert.equal(provider.handleErrors(sorry, 500, request)?.type, 'retry', request.url);
    }
    // a photo uploaded published is a publish
    assert.equal(
      provider.handleErrors(sorry, 500, {
        url: `${graph}/photos?access_token=t`,
        method: 'POST',
        body: JSON.stringify({ url: 'https://cdn.test/a.jpg', published: true }),
      })?.type,
      'bad-body'
    );
  });

  it('resends only the upload steps after an unmapped 500', () => {
    const provider = new FacebookProvider() as any;
    assert.equal(provider.resendsServerError(`${graph}/video_stories?upload_phase=start&access_token=t`, 'POST'), true);
    assert.equal(
      provider.resendsServerError(`${graph}/photos?access_token=t`, 'POST', JSON.stringify({ published: false })),
      true
    );
    assert.equal(
      provider.resendsServerError(`${graph}/photos?access_token=t`, 'POST', JSON.stringify({ published: true })),
      false
    );
    assert.equal(provider.resendsServerError(`${graph}/feed?access_token=t`, 'POST'), false);
  });
});

// The permissions of a channel connected before they were saved, read with
// debug_token (upstream 3349231e4 + 6b1c05cf6)
describe('Facebook granted permissions', () => {
  const realFetch = globalThis.fetch;
  const env = {
    id: process.env.FACEBOOK_APP_ID,
    secret: process.env.FACEBOOK_APP_SECRET,
  };
  afterEach(() => {
    globalThis.fetch = realFetch;
    process.env.FACEBOOK_APP_ID = env.id;
    process.env.FACEBOOK_APP_SECRET = env.secret;
    if (env.id === undefined) delete process.env.FACEBOOK_APP_ID;
    if (env.secret === undefined) delete process.env.FACEBOOK_APP_SECRET;
  });

  const answer = (data: unknown) => {
    const urls: string[] = [];
    globalThis.fetch = (async (url: string) => {
      urls.push(url);
      return { json: async () => ({ data }) };
    }) as typeof fetch;
    return urls;
  };

  it('reads the scopes of a valid token of our own app', async () => {
    process.env.FACEBOOK_APP_ID = '123';
    process.env.FACEBOOK_APP_SECRET = 'secret';
    const urls = answer({
      is_valid: true,
      app_id: '123',
      scopes: ['pages_manage_engagement', 'pages_manage_metadata'],
    });
    assert.deepEqual(
      await new FacebookProvider().grantedScopes({ token: 'page token' } as any),
      ['pages_manage_engagement', 'pages_manage_metadata']
    );
    assert.match(urls[0], /\/debug_token\?input_token=page%20token&access_token=123%7Csecret$/);
  });

  it('trusts no token of another app, an invalid one, or a missing app secret', async () => {
    process.env.FACEBOOK_APP_ID = '123';
    process.env.FACEBOOK_APP_SECRET = 'secret';
    answer({ is_valid: true, app_id: '999', scopes: ['pages_messaging'] });
    assert.equal(await FacebookProvider.metaGrantedScopes('t'), undefined);
    answer({ is_valid: false, app_id: '123', scopes: ['pages_messaging'] });
    assert.equal(await FacebookProvider.metaGrantedScopes('t'), undefined);

    delete process.env.FACEBOOK_APP_SECRET;
    const urls = answer({ is_valid: true, app_id: '123', scopes: ['x'] });
    assert.equal(await FacebookProvider.metaGrantedScopes('t'), undefined);
    assert.deepEqual(urls, []);
  });
});
