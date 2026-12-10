import 'reflect-metadata';
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { FacebookProvider } from './facebook.provider.ts';
import { InstagramProvider } from './instagram.provider.ts';
import { InstagramStandaloneProvider } from './instagram.standalone.provider.ts';
import { ThreadsProvider } from './threads.provider.ts';
import { BadBody } from '../social.abstract.ts';

// A Graph error body, as Meta sends it.
const graph = (error: Record<string, unknown>, extra = {}) =>
  JSON.stringify({
    error: { type: 'OAuthException', fbtrace_id: 'AbC123xYz', ...error },
    ...extra,
  });

const images = (count: number, ext = 'jpg') =>
  Array.from({ length: count }, (_, i) => ({ path: `https://cdn.test/${i}.${ext}` }));

// Both Instagram tiles measure feed photos through InstagramProvider, which
// reads the file with sharp. Every photo here measures as `size` says.
let size: { width: number; height: number; orientation?: number } | undefined =
  { width: 1080, height: 1080 };
let measured = 0;
(InstagramProvider.prototype as any).getImageDimensions = async () => {
  measured++;
  if (!size) {
    throw new Error('Input buffer contains unsupported image format');
  }
  return size;
};

const facebook = new FacebookProvider();
const instagram = new InstagramProvider();
const standalone = new InstagramStandaloneProvider();
const igTiles = [
  ['Facebook login', instagram],
  ['standalone', standalone],
] as const;

describe('Facebook error mapping', () => {
  it('asks for the security check, not a new token, on a checkpoint', () => {
    for (const subcode of [459, 464, 490]) {
      assert.deepEqual(
        facebook.handleErrors(
          graph({
            message:
              'Error validating access token: You cannot access the app till you log in to www.facebook.com and follow the instructions given.',
            code: 190,
            error_subcode: subcode,
          }),
          400
        ),
        {
          type: 'bad-body',
          value:
            'Facebook has put a security check on your account. Log in at facebook.com, complete it, then try again.',
        },
        String(subcode)
      );
    }
  });

  it('still asks for a new token when the session expired', () => {
    assert.equal(
      facebook.handleErrors(
        graph({
          message: 'Error validating access token: Session has expired',
          code: 190,
          error_subcode: 463,
        }),
        400
      )?.type,
      'refresh-token'
    );
  });

  it('no longer reads 490 inside an id or a trace id as an expired token', () => {
    const body = graph(
      { message: '(#100) Invalid parameter', code: 100, fbtrace_id: 'Ax490Bz' },
      { id: '104904901234' }
    );
    assert.equal(facebook.handleErrors(body, 400), undefined);
  });

  it('matches a subcode only as a whole number', () => {
    assert.equal(
      facebook.handleErrors(graph({ message: 'x', code: 100 }, { id: '913660461' }), 400),
      undefined
    );
    assert.equal(
      facebook.handleErrors(graph({ message: 'x', code: 1, error_subcode: 1366046 }), 400)?.value,
      'Photos should be smaller than 4 MB and saved as JPG, PNG'
    );
  });

  // (#324) "Missing or invalid image file": Meta marks it is_transient when
  // the fetch failed on its side, and the request created nothing, so it is
  // sent again; without the mark it stays a refusal of the file.
  it('sends an image Facebook could not fetch again when Meta calls it transient', () => {
    const answer = (is_transient: boolean) =>
      facebook.handleErrors(
        graph({
          message: '(#324) Missing or invalid image file',
          code: 324,
          error_subcode: 2069019,
          is_transient,
        }),
        400
      );
    assert.deepEqual(answer(true), {
      type: 'retry',
      value:
        'Facebook could not fetch the image from PostQueen. Please try again in a few minutes.',
    });
    assert.deepEqual(answer(false), { type: 'bad-body', value: 'Invalid file' });
  });

  it('warns that the post may be live after a temporary failure', () => {
    for (const subcode of [1363047, 1609010]) {
      assert.deepEqual(
        facebook.handleErrors(graph({ message: 'x', code: 1, error_subcode: subcode }), 500),
        {
          type: 'bad-body',
          value:
            'Facebook had a temporary problem while publishing, and the post may be live anyway. PostQueen did not send it again, so it does not appear twice. Check the Page before posting again.',
        }
      );
    }
  });
});

describe('Facebook media mix', () => {
  const check = (paths: string[], post_type = 'post') =>
    facebook.checkValidity([paths.map((path) => ({ path }))], { post_type });

  it('takes several photos, or one video', async () => {
    assert.equal(await check(['a.jpg', 'b.png', 'c.jpg']), true);
    assert.equal(await check(['a.mp4']), true);
  });

  it('refuses photos and a video together, or two videos', async () => {
    const message = 'Facebook posts can have several photos or one video, not both.';
    assert.equal(await check(['a.mp4', 'b.jpg']), message);
    assert.equal(await check(['a.jpg', 'b.mp4']), message);
    assert.equal(await check(['a.mp4', 'b.mp4']), message);
  });

  it('lets a story mix them, since each item is its own story', async () => {
    assert.equal(await check(['a.mp4', 'b.jpg'], 'story'), true);
  });
});

describe('Instagram error mapping', () => {
  const handle = (body: string, status = 400) => instagram.handleErrors(body, status);

  it('asks for a reconnect on code 190', () => {
    assert.deepEqual(
      handle(
        graph({
          message: 'Error validating access token: Session has expired',
          code: 190,
          error_subcode: 463,
        })
      ),
      {
        type: 'refresh-token',
        value: "Instagram ended this channel's session. Please reconnect the channel.",
      }
    );
  });

  it('names the usual causes when the session was invalidated', () => {
    assert.deepEqual(
      handle(
        graph({
          message:
            'Error validating access token: The session has been invalidated because the user changed their password or Facebook has changed the session for security reasons.',
          code: 190,
          error_subcode: 460,
        })
      ),
      {
        type: 'refresh-token',
        value:
          'Your Instagram session ended, usually after a password change or a security check. Please reconnect the channel.',
      }
    );
  });

  it('does not read 190 inside an id as a token error', () => {
    assert.equal(
      handle(graph({ message: 'x', code: 100 }, { ids: [17841400190, 17841400191] })),
      undefined
    );
  });

  it('does not read a subcode inside a longer id', () => {
    assert.equal(
      handle(graph({ message: 'x', code: 100 }, { id: '17922070011234' })),
      undefined
    );
  });

  it('retries the errors Meta documents as temporary', () => {
    for (const subcode of [2207001, 2207003, 2207008, 2207027, 2207032]) {
      assert.equal(
        handle(graph({ message: 'x', code: -2, error_subcode: subcode }))?.type,
        'retry',
        String(subcode)
      );
    }
    assert.equal(
      handle(graph({ message: 'x', code: -2, error_subcode: 2207001 }))?.value,
      'Instagram had a temporary server problem. Please try again in a few minutes.'
    );
    assert.equal(
      handle(graph({ message: 'x', code: 9007, error_subcode: 2207027 }))?.value,
      'Instagram is still processing the media. Please try again in a minute.'
    );
  });

  // Instagram could not fetch the file from PostQueen's storage: the line
  // shown once the retries run out does not ask for the file again.
  it('retries a failed media download (2207052), without blaming the file', () => {
    assert.deepEqual(handle(graph({ message: 'x', code: -1, error_subcode: 2207052 })), {
      type: 'retry',
      value:
        'Instagram could not fetch the media file from PostQueen. Please try again in a few minutes.',
    });
  });

  // Meta's own "media not found": the container on media_publish, the file
  // it was asked to fetch elsewhere. Neither is the person's file.
  it('does not ask for the file again on 2207006', () => {
    const body = graph({ message: 'x', code: -1, error_subcode: 2207006 });
    assert.deepEqual(handle(body), {
      type: 'bad-body',
      value: 'Instagram could not fetch the media file from PostQueen. Please try again.',
    });
    assert.deepEqual(
      instagram.handleErrors(body, 400, {
        url: 'https://graph.facebook.com/v25.0/ig-1/media_publish?creation_id=c-1&access_token=t',
        method: 'POST',
      }),
      {
        type: 'bad-body',
        value:
          'Instagram could not find the media it had prepared for this post, so it was not published. Please try again.',
      }
    );
    for (const answer of [handle(body), instagram.handleErrors(body, 400, { url: 'https://graph.facebook.com/v25.0/ig-1/media_publish?creation_id=c-1', method: 'POST' })]) {
      assert.doesNotMatch(answer!.value, /upload/i);
    }
  });

  // media_publish makes the post live: fetch resent the same container up to
  // three times on these, which could publish it twice. igMediaPublish reads
  // the container instead. Creating a container is still resent: a spare
  // one is never published.
  it('never resends media_publish on a passing server error, and still resends the rest', () => {
    const publish = {
      url: 'https://graph.facebook.com/v25.0/ig-1/media_publish?creation_id=c-1&access_token=t',
      method: 'POST',
    };
    const create = {
      url: 'https://graph.facebook.com/v25.0/ig-1/media?image_url=x&access_token=t',
      method: 'POST',
    };
    for (const body of [
      graph({ message: 'x', code: -2, error_subcode: 2207001 }),
      graph({ message: 'x', code: -2, error_subcode: 2207082 }),
      graph({ message: 'An unknown error occurred', code: 1 }),
    ]) {
      assert.equal(instagram.handleErrors(body, 500, publish)?.type, 'bad-body', body);
      assert.equal(instagram.handleErrors(body, 500, create)?.type, 'retry', body);
      assert.equal(instagram.handleErrors(body, 500)?.type, 'retry', body);
      assert.equal(
        instagram.handleErrors(body, 500, publish)?.value,
        instagram.handleErrors(body, 500, create)?.value
      );
    }
  });

  // "Create media fail, please try to re-create media": creating a container
  // is sent again, media_publish never, on both tiles
  it('never resends media_publish on 2207032, and still resends creating a container', () => {
    const body = graph({
      message: 'Create media fail, please try to re-create media',
      code: -1,
      error_subcode: 2207032,
    });
    for (const [name, provider] of igTiles) {
      const publish = provider.handleErrors(body, 400, {
        url: 'https://graph.facebook.com/v25.0/ig-1/media_publish?creation_id=c-1&access_token=t',
        method: 'POST',
      });
      const create = provider.handleErrors(body, 400, {
        url: 'https://graph.facebook.com/v25.0/ig-1/media?image_url=x&access_token=t',
        method: 'POST',
      });
      assert.deepEqual(
        publish,
        { type: 'bad-body', value: 'Failed to create media, please try again' },
        name
      );
      assert.deepEqual(
        create,
        { type: 'retry', value: 'Failed to create media, please try again' },
        name
      );
      // a container's status text comes with no request
      assert.equal(provider.handleErrors(body, 400)?.type, 'retry', name);
    }
  });

  // Whatever code maps to a resend, media_publish gets a bad body with the
  // same text, so igMediaPublish reads the container. 2207027 (not finished)
  // is still sent again. Creating a container and a status text keep theirs.
  it('never resends media_publish on any mapped resend except 2207027', () => {
    const publish = {
      url: 'https://graph.facebook.com/v25.0/ig-1/media_publish?creation_id=c-1&access_token=t',
      method: 'POST',
    };
    const create = {
      url: 'https://graph.facebook.com/v25.0/ig-1/media?video_url=x&media_type=REELS&access_token=t',
      method: 'POST',
    };
    // every answer the mapping resends
    const resent = [
      ...[2207001, 2207003, 2207008, 2207032, 2207052, 2207082].map((subcode) =>
        graph({ message: 'x', code: -1, error_subcode: subcode })
      ),
      graph({ message: 'An unknown error occurred', code: 1 }),
    ];
    for (const [name, provider] of igTiles) {
      for (const body of resent) {
        const created = provider.handleErrors(body, 400, create);
        assert.equal(created?.type, 'retry', `${name} ${body}`);
        assert.deepEqual(
          provider.handleErrors(body, 400, publish),
          { type: 'bad-body', value: created!.value },
          `${name} ${body}`
        );
        assert.deepEqual(provider.handleErrors(body, 400), created, `${name} ${body}`);
      }
      const notFinished = graph({
        message: 'Media ID is not available',
        code: 9007,
        error_subcode: 2207027,
      });
      for (const request of [publish, create, undefined]) {
        assert.deepEqual(
          provider.handleErrors(notFinished, 400, request),
          {
            type: 'retry',
            value: 'Instagram is still processing the media. Please try again in a minute.',
          },
          name
        );
      }
    }
  });

  it('says a refused comment left the post itself published', () => {
    assert.deepEqual(handle(graph({ message: 'x', code: 100, error_subcode: 1772107 })), {
      type: 'bad-body',
      value:
        'Instagram did not add the comment, the post itself was published. Please try again with different comment text',
    });
    assert.equal(handle(graph({ message: 'x', code: 100 }, { id: '17721070' })), undefined);
  });

  it('names a collaborator Instagram refuses to tag (2207018)', () => {
    assert.deepEqual(handle(graph({ message: 'x', code: 100, error_subcode: 2207018 })), {
      type: 'bad-body',
      value:
        'One of the collaborators could not be tagged, please check the username is correct, the account is public, and that it allows collaborator invites',
    });
  });

  // Meta documents 2207053 as an unknown upload error, to be tried again
  it('does not call an unknown upload error a file that is too large (2207053)', () => {
    assert.deepEqual(handle(graph({ message: 'unknown upload error', code: -1, error_subcode: 2207053 })), {
      type: 'bad-body',
      value:
        "Instagram reported an unknown error while uploading the video. Please try again. If it keeps failing, export the video again within Instagram's limits (300 MB, 1920 px wide, 25 Mbps bitrate).",
    });
  });

  // 2207085 is read by the call it answered: only media_publish comes after
  // Instagram took the video
  it('reads 2207085 on media_publish apart from one on creating a container', () => {
    const body = graph({ message: 'Fatal', code: -1, error_subcode: 2207085 });
    const answer = (url: string, provider: InstagramProvider | InstagramStandaloneProvider) =>
      provider.handleErrors(body, 400, { url, method: 'POST' });
    for (const [name, provider] of igTiles) {
      assert.deepEqual(
        answer('https://graph.facebook.com/v25.0/ig-1/media_publish?creation_id=c-1&access_token=t', provider),
        {
          type: 'bad-body',
          value:
            'Instagram accepted the post but refused to publish it, reporting an internal error. Please try again later.',
        },
        name
      );
      assert.deepEqual(
        answer('https://graph.facebook.com/v25.0/ig-1/media?video_url=x&media_type=REELS&access_token=t', provider),
        {
          type: 'bad-body',
          value: 'Instagram could not process the video. Please try again later.',
        },
        name
      );
    }
  });

  it('reads a subcode from a failed container status too', () => {
    assert.equal(
      handle('Error: Media upload has failed with error code 2207026', 200)?.value,
      'Unsupported video format'
    );
  });

  it('keeps subcode 33 as a reconnect, and only for 33', () => {
    const body = graph({
      message: "Unsupported post request. Object with ID '1784' does not exist",
      type: 'GraphMethodException',
      code: 100,
      error_subcode: 33,
    });
    assert.equal(handle(body)?.type, 'refresh-token');
    assert.equal(handle(graph({ message: 'x', code: 100, error_subcode: 330 })), undefined);
  });

  it('explains the photo ratio for 2207009 and code 36003', () => {
    const value =
      'Instagram feed photos must be between 4:5 and 1.91:1. Crop the photo or post it as a story.';
    assert.equal(handle(graph({ message: 'x', code: 36003, error_subcode: 2207009 }))?.value, value);
    assert.equal(handle(graph({ message: 'x', code: 36003 }))?.value, value);
  });

  it('says what each limit is', () => {
    const value = (subcode: number) =>
      handle(graph({ message: 'x', code: 100, error_subcode: subcode }))?.value;
    assert.equal(value(2207004), 'Instagram images must be 8 MB or smaller.');
    assert.equal(
      value(2207010),
      'Instagram captions allow 2,200 characters, 30 hashtags and 20 @ tags.'
    );
    assert.equal(value(2207040), 'Instagram allows up to 20 @ tags per post.');
    assert.equal(
      value(2207050),
      'Instagram has restricted this account. Open the Instagram app, complete any steps it shows, then try again.'
    );
    assert.equal(
      handle(
        graph({
          message: 'The carousel has too little or too many attachments',
          code: 100,
        })
      )?.value,
      'An Instagram carousel needs 2 to 20 photos or videos.'
    );
  });

  it('answers a known subcode before the generic unknown error', () => {
    assert.equal(
      handle(graph({ message: 'An unknown error occurred', code: 1, error_subcode: 2207050 }))
        ?.type,
      'bad-body'
    );
    assert.equal(
      handle(graph({ message: 'An unknown error occurred', code: 1 }))?.type,
      'retry'
    );
  });

  // The first comment is a write that may have landed: resent, it shows twice
  it("fails a post's first comment for good on an unknown error, on both tiles", () => {
    const unknown = graph({ message: 'An unknown error occurred', code: 1 });
    for (const [name, provider] of igTiles) {
      const handled = provider.handleErrors(unknown, 500, {
        url: 'https://graph.facebook.com/v25.0/181/comments?message=First&access_token=t',
        method: 'POST',
      });
      assert.equal(handled?.type, 'bad-body', name);
      assert.match(handled!.value, /the comment may have gone out anyway/, name);
      // reading the comments is asked again
      assert.equal(
        provider.handleErrors(unknown, 500, {
          url: 'https://graph.facebook.com/v25.0/181/comments?fields=id&access_token=t',
          method: 'GET',
        })?.type,
        'retry',
        name
      );
    }
  });

  it('names the rate limit, and only for the rate limit codes', () => {
    for (const code of [4, 17, 341, 613, 80002]) {
      assert.deepEqual(
        handle(graph({ message: 'Application request limit reached', code })),
        {
          type: 'bad-body',
          value:
            'Meta is limiting requests for this channel right now. Wait an hour, then try again.',
        },
        String(code)
      );
    }
    assert.equal(handle(graph({ message: 'x', code: 40 })), undefined);
  });

  it('words a missing permission for both tiles', () => {
    // The Instagram-login tile posts through InstagramProvider, so both read
    // this one answer.
    const body = graph({ message: '(#200) Permissions error', code: 200 });
    for (const [name, provider] of igTiles) {
      assert.deepEqual(
        provider.handleErrors(body, 403),
        {
          type: 'bad-body',
          value:
            'A permission is missing for this account. If it is connected through a Facebook Page, make sure your Facebook account has full content access to that Page. Then reconnect the channel and allow all permissions.',
        },
        name
      );
    }
  });

  it('marks the channel for a reconnect when it loses the publish permission', () => {
    // Measured 2026-10-31 on a channel whose account left its Page; the
    // Instagram-login tile's permission is instagram_business_content_publish.
    for (const permission of [
      'instagram_content_publish',
      'instagram_business_content_publish',
    ]) {
      assert.deepEqual(
        handle(
          graph({
            message: `(#10) Requires ${permission} permission to manage the object`,
            code: 10,
          }),
          403
        ),
        {
          type: 'disconnect',
          value:
            'Instagram no longer lets this channel publish to the account. If it is connected through a Facebook Page, check in Meta Business Suite that the Instagram account is still linked to that Page. Then reconnect the channel and allow all permissions.',
        },
        permission
      );
    }
  });

  it('leaves other code 10 refusals as they were', () => {
    const body = graph({
      message: '(#10) Requires instagram_manage_comments permission to manage the object',
      code: 10,
    });
    assert.equal(handle(body, 403), undefined);
  });
});

describe('Instagram reconnect', () => {
  // Graph as the reconnect reads it: the person's Pages, no businesses, the
  // Page's token, and the account's profile.
  const withPages = async <T,>(pages: unknown[], run: () => Promise<T>) => {
    const original = globalThis.fetch;
    globalThis.fetch = (async (url: string | URL) => {
      const u = String(url);
      if (u.includes('/me/accounts')) return Response.json({ data: pages });
      if (u.includes('/me/businesses')) return Response.json({ data: [] });
      if (u.includes('/page1?')) return Response.json({ access_token: 'PAGE', name: 'Page' });
      return Response.json({ id: 'ig1', name: 'Account', username: 'account', profile_picture_url: 'p' });
    }) as typeof fetch;
    try {
      return await run();
    } finally {
      globalThis.fetch = original;
    }
  };

  it('refuses when the account is no longer linked to a Page', async () => {
    await withPages([{ id: 'page1', name: 'Page' }], () =>
      assert.rejects(
        instagram.reConnect('user1', 'ig1', 'USER'),
        /^Error: PostQueen could not find this Instagram account through the Facebook Pages you allowed\./
      )
    );
  });

  it('stores the Page token when the link is there', async () => {
    const result = await withPages(
      [{ id: 'page1', name: 'Page', instagram_business_account: { id: 'ig1' } }],
      () => instagram.reConnect('user1', 'ig1', 'USER')
    );
    assert.equal(result.id, 'ig1');
    assert.equal(result.accessToken, 'PAGE___USER');
  });
});

describe('Instagram carousel and photo shape, on both tiles', () => {
  for (const [name, provider] of igTiles) {
    it(`${name}: takes a carousel of up to 20 items`, async () => {
      size = { width: 1080, height: 1080 };
      assert.equal(await provider.checkValidity([images(20)], { post_type: 'post' }, []), true);
      assert.equal(
        await provider.checkValidity([images(21)], { post_type: 'post' }, []),
        'Instagram carousels can have up to 20 photos or videos'
      );
    });

    it(`${name}: takes feed photos from 4:5 to 1.91:1`, async () => {
      for (const s of [
        { width: 1080, height: 1350 },
        { width: 1080, height: 1080 },
        { width: 1200, height: 628 },
      ]) {
        size = s;
        assert.equal(
          await provider.checkValidity([images(1)], { post_type: 'post' }, []),
          true,
          `${s.width}x${s.height}`
        );
      }
    });

    it(`${name}: refuses a feed photo outside 4:5 to 1.91:1`, async () => {
      size = { width: 1080, height: 1920 };
      assert.equal(
        await provider.checkValidity([images(1)], { post_type: 'post' }, []),
        'Image 1 is 1080x1920. Instagram feed photos must be between 4:5 and 1.91:1. Crop the photo or post it as a story.'
      );
    });

    it(`${name}: measures a photo the way its EXIF orientation shows it`, async () => {
      // stored 1920x1080, shown 1080x1920
      size = { width: 1920, height: 1080, orientation: 6 };
      assert.equal(
        await provider.checkValidity([images(1)], { post_type: 'post' }, []),
        'Image 1 is 1080x1920. Instagram feed photos must be between 4:5 and 1.91:1. Crop the photo or post it as a story.'
      );
      // stored 1080x1920, shown 1920x1080 (1.78:1)
      size = { width: 1080, height: 1920, orientation: 8 };
      assert.equal(
        await provider.checkValidity([images(1)], { post_type: 'post' }, []),
        true
      );
      // mirrored only, not turned
      size = { width: 1080, height: 1350, orientation: 2 };
      assert.equal(
        await provider.checkValidity([images(1)], { post_type: 'post' }, []),
        true
      );
    });

    it(`${name}: leaves a photo it cannot read for Instagram to judge`, async () => {
      size = undefined;
      assert.equal(
        await provider.checkValidity([images(1)], { post_type: 'post' }, []),
        true
      );
    });

    it(`${name}: does not measure stories, reels or videos`, async () => {
      size = { width: 1080, height: 1920 };
      measured = 0;
      assert.equal(await provider.checkValidity([images(2)], { post_type: 'story' }, []), true);
      assert.equal(await provider.checkValidity([images(1, 'mp4')], { post_type: 'reel' }, []), true);
      assert.equal(await provider.checkValidity([images(1, 'mp4')], { post_type: 'post' }, []), true);
      assert.equal(measured, 0);
    });
  }
});

describe('Threads container errors', () => {
  const failWith = async (error_message?: string) => {
    const original = globalThis.fetch;
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ status: 'ERROR', error_message }), {
        status: 200,
      })) as typeof fetch;
    try {
      await new ThreadsProvider().checkPostStatus(
        'token',
        { step: 'container', containerId: 'c1' },
        {} as any
      );
      return '';
    } catch (err) {
      assert.ok(err instanceof BadBody);
      return (err as Error).message;
    } finally {
      globalThis.fetch = original;
    }
  };

  it('explains the documented values', async () => {
    assert.equal(await failWith('INVALID_DURATION'), 'Threads videos can be up to 5 minutes long.');
    assert.equal(await failWith('INVALID_FRAME_RATE'), 'Threads videos need 23 to 60 FPS.');
    assert.match(await failWith('INVALID_BIT_RATE'), /above 100 Mbps/);
    assert.match(await failWith('INVALID_AUDIO_CHANNELS'), /Use AAC audio, mono or stereo/);
    assert.match(await failWith('FAILED_PROCESSING_VIDEO'), /Please try again/);
  });

  it('keeps an unknown value inside a sentence', async () => {
    assert.equal(
      await failWith('SOMETHING_NEW'),
      'Threads could not process the media (SOMETHING_NEW). Please check the media format and try again.'
    );
    assert.equal(
      await failWith('UNKNOWN'),
      'Threads could not process the media, please check the media format and try again'
    );
  });
});
