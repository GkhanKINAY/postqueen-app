import 'reflect-metadata';
import assert from 'node:assert/strict';
import { beforeEach, describe, it } from 'node:test';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { GmbProvider } from './gmb.provider.ts';
import { GmbSettingsDto } from '../../dtos/posts/providers-settings/gmb.settings.dto.ts';

// Captures the localPosts body instead of calling Google. The location's
// language is read first; `language` is Google's answer to that read.
const publish = async (
  settings: Record<string, any>,
  language: () => Promise<unknown> = async () => ({ languageCode: 'en' })
) => {
  const provider = new GmbProvider();
  let body: any;
  (provider as any).fetch = async (url: string, init: { body: string }) => {
    if (url.startsWith('https://mybusinessbusinessinformation.googleapis.com/')) {
      assert.equal(
        url,
        'https://mybusinessbusinessinformation.googleapis.com/v1/locations/2?readMask=languageCode'
      );
      const answer = await language();
      return { json: async () => answer };
    }
    body = JSON.parse(init.body);
    return { json: async () => ({ name: 'accounts/1/locations/2/localPosts/3' }) };
  };
  await provider.post('accounts/1/locations/2', 'token', [
    { id: 'post', message: 'Hello', settings, media: [] },
  ] as any);
  return body;
};

describe('Google Business event and offer dates', () => {
  const provider = new GmbProvider();
  // The schedule checks compare with today: every test runs on 2026-09-15.
  beforeEach((t) => {
    (t as any).mock.timers.enable({ apis: ['Date'], now: new Date(2026, 8, 15, 12) });
  });

  it('takes an event without dates, and still asks for its title', async () => {
    for (const dates of [{}, { eventStartDate: '2026-10-01' }]) {
      assert.equal(
        await provider.checkValidity([[]], {
          topicType: 'EVENT',
          eventTitle: 'Launch',
          ...dates,
        }),
        true
      );
    }
    assert.equal(
      await provider.checkValidity([[]], { topicType: 'EVENT' }),
      'Event posts require an event title'
    );
  });

  it('ends an event sent with only a start date on that date', async () => {
    const body = await publish({
      topicType: 'EVENT',
      eventTitle: 'Launch',
      eventStartDate: '2026-12-20',
    });
    assert.deepEqual(body.event.schedule, {
      startDate: { year: 2026, month: 12, day: 20 },
      endDate: { year: 2026, month: 12, day: 20 },
    });
  });

  // Google refuses a schedule that ends before it starts, or has ended: it
  // is refused before scheduling instead of at publish.
  it('refuses an event or an offer that ends before it starts', async () => {
    const check = (settings: Record<string, string>) =>
      provider.checkValidity([[]], { eventTitle: 'Launch', ...settings });
    assert.equal(
      await check({
        topicType: 'EVENT',
        eventStartDate: '2026-10-05',
        eventEndDate: '2026-10-01',
      }),
      'This event ends before it starts. Set an end date on or after the start date.'
    );
    assert.equal(
      await check({
        topicType: 'OFFER',
        eventStartDate: '2026-10-05',
        eventEndDate: '2026-10-01',
      }),
      'This offer ends before it starts. Set an end date on or after the start date.'
    );
    // on one day, by its times: no dates, the end left to the start, or both
    for (const dates of [
      {},
      { eventStartDate: '2026-10-01' },
      { eventStartDate: '2026-10-01', eventEndDate: '2026-10-01' },
    ]) {
      assert.equal(
        await check({
          topicType: 'EVENT',
          ...dates,
          eventStartTime: '17:00',
          eventEndTime: '09:30',
        }),
        'This event ends before it starts. Set an end time after the start time, or a later end date.'
      );
    }
    // a later end date takes an earlier time
    assert.equal(
      await check({
        topicType: 'EVENT',
        eventStartDate: '2026-10-01',
        eventEndDate: '2026-10-02',
        eventStartTime: '17:00',
        eventEndTime: '09:30',
      }),
      true
    );
  });

  it('refuses an end date with no start date, which would start on the publish day', async () => {
    assert.equal(
      await provider.checkValidity([[]], {
        topicType: 'EVENT',
        eventTitle: 'Launch',
        eventEndDate: '2026-10-01',
      }),
      'Set a start date for this event. Without one it starts on the day it is published, which may be after its end date.'
    );
  });

  it('refuses a schedule that has ended, and takes one that ends today', async () => {
    const check = (eventEndDate: string) =>
      provider.checkValidity([[]], {
        topicType: 'EVENT',
        eventTitle: 'Launch',
        eventStartDate: '2026-09-01',
        eventEndDate,
      });
    assert.equal(
      await check('2026-09-10'),
      'This event ended on a day that has passed. Set an end date that is still ahead.'
    );
    // a day of slack for someone whose today is still yesterday in UTC
    assert.equal(await check('2026-09-14'), true);
    assert.equal(await check('2026-09-15'), true);
  });

  it('leaves a date or a time it cannot read to Google', async () => {
    assert.equal(
      await provider.checkValidity([[]], {
        topicType: 'EVENT',
        eventTitle: 'Launch',
        eventStartDate: 'soon',
        eventStartTime: 'noon',
        eventEndTime: '09:00',
      }),
      true
    );
  });

  it('dates an event sent without dates on the day it is published', async (t) => {
    t.mock.timers.reset();
    t.mock.timers.enable({ apis: ['Date'], now: new Date(2026, 11, 9, 12) });
    const body = await publish({ topicType: 'EVENT', eventTitle: 'Launch' });
    assert.deepEqual(body.event, {
      title: 'Launch',
      schedule: {
        startDate: { year: 2026, month: 12, day: 9 },
        endDate: { year: 2026, month: 12, day: 9 },
      },
    });
  });

  it('requires a title and both dates for an offer', async () => {
    assert.equal(
      await provider.checkValidity([[]], { topicType: 'OFFER' }),
      'Offer posts require an offer title'
    );
    assert.equal(
      await provider.checkValidity([[]], {
        topicType: 'OFFER',
        eventTitle: '20% off',
        eventEndDate: '2026-10-31',
      }),
      'Offer posts require a start and an end date'
    );
    assert.equal(
      await provider.checkValidity([[]], {
        topicType: 'OFFER',
        eventTitle: '20% off',
        eventStartDate: '2026-10-01',
        eventEndDate: '2026-10-31',
      }),
      true
    );
  });

  it('sends an offer its title and schedule', async () => {
    const body = await publish({
      topicType: 'OFFER',
      eventTitle: '20% off',
      eventStartDate: '2026-10-01',
      eventEndDate: '2026-10-31',
      offerCouponCode: 'SAVE20',
    });
    assert.deepEqual(body.event, {
      title: '20% off',
      schedule: {
        startDate: { year: 2026, month: 10, day: 1 },
        endDate: { year: 2026, month: 10, day: 31 },
      },
    });
    assert.equal(body.offer.couponCode, 'SAVE20');
  });

  it('publishes an offer stored without dates exactly as before', async () => {
    const body = await publish({ topicType: 'OFFER', offerCouponCode: 'X' });
    assert.equal(body.event, undefined);
    assert.deepEqual(body.offer, { couponCode: 'X' });
  });

  it('sends no event for an offer that kept an event\'s dates but has no title', async () => {
    const body = await publish({
      topicType: 'OFFER',
      eventStartDate: '2026-10-01',
      eventEndDate: '2026-10-31',
    });
    assert.equal(body.event, undefined);
  });

  it('keeps sending an event with its times', async () => {
    const body = await publish({
      topicType: 'EVENT',
      eventTitle: 'Launch',
      eventStartDate: '2026-10-01',
      eventEndDate: '2026-10-02',
      eventStartTime: '09:30',
      eventEndTime: '17:00',
    });
    assert.deepEqual(body.event.schedule.startTime, {
      hours: 9,
      minutes: 30,
      seconds: 0,
      nanos: 0,
    });
    assert.equal(body.event.title, 'Launch');
  });
});

describe('Google Business call to action', () => {
  it('sends CALL without a url, even when an old one is stored', async () => {
    const body = await publish({
      topicType: 'STANDARD',
      callToActionType: 'CALL',
      callToActionUrl: 'https://example.com',
    });
    assert.deepEqual(body.callToAction, { actionType: 'CALL' });
  });

  it('sends a stored GET_OFFER as LEARN_MORE with its link', async () => {
    const body = await publish({
      topicType: 'STANDARD',
      callToActionType: 'GET_OFFER',
      callToActionUrl: 'https://example.com/deal',
    });
    assert.deepEqual(body.callToAction, {
      actionType: 'LEARN_MORE',
      url: 'https://example.com/deal',
    });
  });

  it('keeps the other buttons as they were', async () => {
    const body = await publish({
      topicType: 'STANDARD',
      callToActionType: 'BOOK',
      callToActionUrl: 'https://example.com/book',
    });
    assert.deepEqual(body.callToAction, {
      actionType: 'BOOK',
      url: 'https://example.com/book',
    });
    const none = await publish({ topicType: 'STANDARD', callToActionType: 'NONE' });
    assert.equal(none.callToAction, undefined);
  });

  it('sends no button on an offer, whatever was chosen before', async () => {
    const body = await publish({
      topicType: 'OFFER',
      callToActionType: 'CALL',
    });
    assert.equal(body.callToAction, undefined);
    const errors = await validate(
      plainToInstance(GmbSettingsDto, {
        topicType: 'OFFER',
        callToActionType: 'BOOK',
        callToActionUrl: 'not a url',
      }) as object,
      { skipMissingProperties: false }
    );
    assert.equal(errors.length, 0);
  });

  it('still validates a post stored with GET_OFFER', async () => {
    const errors = await validate(
      plainToInstance(GmbSettingsDto, {
        topicType: 'STANDARD',
        callToActionType: 'GET_OFFER',
        callToActionUrl: 'https://example.com',
      }) as object,
      { skipMissingProperties: false }
    );
    assert.equal(errors.length, 0);
  });
});

describe('Google Business Profile errors', () => {
  const provider = new GmbProvider();
  const google = (error: object) => provider.handleErrors(JSON.stringify({ error }));

  it('asks for a reconnect when the grant lacks a scope, before the 403 status', () => {
    const answer = google({
      code: 403,
      message: 'Request had insufficient authentication scopes.',
      status: 'PERMISSION_DENIED',
      details: [{ reason: 'ACCESS_TOKEN_SCOPE_INSUFFICIENT', domain: 'googleapis.com' }],
    });
    assert.equal(answer?.type, 'disconnect');
    assert.match(String(answer?.value), /missing a Google permission/);
  });

  it('fails a refused profile once instead of refreshing the token in a loop', () => {
    const answer = google({
      code: 403,
      message: 'The caller does not have permission',
      status: 'PERMISSION_DENIED',
    });
    assert.equal(answer?.type, 'bad-body');
    assert.match(String(answer?.value), /verified and not suspended/);
  });

  it('reads the status, not the post text Google echoes back', () => {
    const answer = google({
      code: 400,
      status: 'INVALID_ARGUMENT',
      details: [
        {
          errorDetails: [
            { field: 'summary', value: 'UNAUTHENTICATED PERMISSION_DENIED NOT_FOUND' },
          ],
        },
      ],
    });
    assert.deepEqual(answer, {
      type: 'bad-body',
      value: 'Google refused the post because the summary field is not valid.',
    });
  });

  it('names an image Google could not download', () => {
    assert.match(
      String(
        google({
          status: 'INVALID_ARGUMENT',
          details: [{ errorDetails: [{ field: 'media.source_url' }] }],
        })?.value
      ),
      /could not download the image/
    );
    assert.equal(google({ status: 'INVALID_ARGUMENT' })?.type, 'bad-body');
  });

  it('keeps the other types as they were', () => {
    assert.equal(google({ code: 401, status: 'UNAUTHENTICATED' })?.type, 'refresh-token');
    assert.equal(google({ code: 404, status: 'NOT_FOUND' })?.type, 'bad-body');
    assert.equal(google({ code: 429, status: 'RESOURCE_EXHAUSTED' })?.type, 'bad-body');
    assert.equal(
      provider.handleErrors('{"error":"invalid_grant","error_description":"Bad Request"}')?.type,
      'refresh-token'
    );
    assert.equal(provider.handleErrors('Unauthorized')?.type, 'refresh-token');
    assert.equal(provider.handleErrors('{}'), undefined);
  });

  it('says Google Business Profile in its copy', () => {
    assert.equal(provider.name, 'Google Business Profile');
    assert.doesNotMatch(
      String(google({ status: 'UNAUTHENTICATED' })?.value),
      /My Business|account/
    );
  });
});

describe('Google Business location picture', () => {
  it("reads the location's profile photo from the v4 media list", async (t) => {
    const realFetch = globalThis.fetch;
    t.after(() => {
      globalThis.fetch = realFetch;
    });
    const asked: string[] = [];
    globalThis.fetch = (async (url: string) => {
      asked.push(String(url));
      return new Response(
        JSON.stringify(
          String(url).includes('/media')
            ? {
                mediaItems: [
                  { mediaFormat: 'PHOTO', googleUrl: 'https://lh3.test/cover', locationAssociation: { category: 'COVER' } },
                  { mediaFormat: 'PHOTO', googleUrl: 'https://lh3.test/profile', locationAssociation: { category: 'PROFILE' } },
                ],
              }
            : { title: 'PostQueen Cafe' }
        )
      );
    }) as typeof fetch;

    const info = await new GmbProvider().fetchPageInformation('token', {
      id: 'accounts/1/locations/2',
      accountName: 'accounts/1',
      locationName: 'locations/2',
    });
    assert.equal(info.picture, 'https://lh3.test/profile');
    assert.equal(info.name, 'PostQueen Cafe');
    assert.ok(
      asked.includes('https://mybusiness.googleapis.com/v4/accounts/1/locations/2/media?pageSize=100')
    );
  });

  it('leaves the picture empty when Google refuses the media list', async (t) => {
    const realFetch = globalThis.fetch;
    t.after(() => {
      globalThis.fetch = realFetch;
    });
    globalThis.fetch = (async (url: string) =>
      String(url).includes('/media')
        ? new Response(JSON.stringify({ error: { code: 403 } }), { status: 403 })
        : new Response(JSON.stringify({ title: 'PostQueen Cafe' }))) as typeof fetch;
    const info = await new GmbProvider().fetchPageInformation('token', {
      id: 'accounts/1/locations/2',
      accountName: 'accounts/1',
      locationName: 'locations/2',
    });
    assert.equal(info.picture, '');
  });
});

describe('Google Business post language', () => {
  it("is the language the profile was set up in", async () => {
    const body = await publish({}, async () => ({ languageCode: 'de' }));
    assert.equal(body.languageCode, 'de');
  });

  it("stays 'en' when Google does not say, or the read fails", async () => {
    assert.equal((await publish({}, async () => ({}))).languageCode, 'en');
    assert.equal(
      (
        await publish({}, async () => {
          throw new Error('403');
        })
      ).languageCode,
      'en'
    );
  });
});

// JPG or PNG, 10 KB to 5 MB, at least 250 px on each side.
describe('Google Business post photo', () => {
  const check = (
    path: string,
    size: number | (() => Promise<number>),
    dimensions: { width: number; height: number } | null = { width: 800, height: 600 }
  ) => {
    const provider = new GmbProvider() as any;
    provider.mediaSize = typeof size === 'number' ? async () => size : size;
    provider.getImageDimensions = async () => {
      if (!dimensions) {
        throw new Error('unreadable');
      }
      return dimensions;
    };
    return provider.checkValidity([[{ path }]], {});
  };

  it('takes a JPG or PNG of 10 KB to 5 MB, at least 250 px a side', async () => {
    assert.equal(await check('https://cdn.test/a.jpg', 200_000), true);
    assert.equal(await check('https://cdn.test/a.png', 5 * 1024 * 1024), true);
    assert.equal(await check('https://cdn.test/a.jpeg?v=1', 10 * 1024, { width: 250, height: 250 }), true);
  });

  it('refuses another format, a size out of range or a small photo', async () => {
    assert.match(String(await check('https://cdn.test/a.webp', 200_000)), /JPG or PNG/);
    assert.match(String(await check('https://cdn.test/a.gif', 200_000)), /JPG or PNG/);
    assert.match(String(await check('https://cdn.test/a.jpg', 9_000)), /at least 10 KB/);
    assert.match(String(await check('https://cdn.test/a.jpg', 6_000_000)), /up to 5 MB/);
    assert.match(
      String(await check('https://cdn.test/a.png', 200_000, { width: 1200, height: 240 })),
      /at least 250 px/
    );
  });

  it('leaves to Google what it cannot read', async () => {
    assert.equal(
      await check(
        'https://cdn.test/a.jpg',
        async () => {
          throw new Error('no HEAD');
        },
        null
      ),
      true
    );
  });
});

// After a renewal the channel's location is looked up again, and "Location
// not found" came both from a listing Google refused and from a location
// that left the account. Google's answer is logged, never the token
// (upstream f1d789285).
describe('Google Business location check', () => {
  const check = async (
    t: any,
    answers: { accounts: [number, object]; locations: [number, object] }
  ) => {
    const realFetch = globalThis.fetch;
    t.after(() => {
      globalThis.fetch = realFetch;
    });
    const logged = t.mock.method(console, 'error', () => undefined);
    globalThis.fetch = (async (url: string) => {
      const href = String(url);
      const [status, body] = href.startsWith(
        'https://mybusinessaccountmanagement.googleapis.com/v1/accounts'
      )
        ? answers.accounts
        : href.includes('/v1/accounts/1/locations?')
        ? answers.locations
        : href.includes('/media?')
        ? [200, { mediaItems: [] }]
        : [200, { title: 'PostQueen Cafe' }];
      return new Response(JSON.stringify(body), { status });
    }) as typeof fetch;
    const result = await new GmbProvider()
      .reConnect('person-1', 'accounts/1/locations/2', 'secret-token')
      .then(
        (answer) => answer,
        (e: Error) => e
      );
    const lines = logged.mock.calls.map((call: any) => call.arguments.join(' '));
    for (const line of lines) {
      assert.doesNotMatch(line, /secret-token/);
    }
    return { result, lines };
  };
  const refused = (code: number, status: string) => ({
    error: { code, message: 'The caller does not have permission', status },
  });

  it("logs Google's answer to a refused locations listing, then the location it could not find", async (t) => {
    const { result, lines } = await check(t, {
      accounts: [200, { accounts: [{ name: 'accounts/1' }] }],
      locations: [429, refused(429, 'RESOURCE_EXHAUSTED')],
    });
    assert.equal((result as Error).message, 'Location not found');
    assert.deepEqual(lines, [
      `Failed to fetch GMB locations for account accounts/1 (429): ${JSON.stringify(refused(429, 'RESOURCE_EXHAUSTED'))}`,
      'GMB location accounts/1/locations/2 not found among 0 listed locations',
    ]);
  });

  it("logs Google's answer to a refused accounts listing", async (t) => {
    const { result, lines } = await check(t, {
      accounts: [403, refused(403, 'PERMISSION_DENIED')],
      locations: [200, {}],
    });
    assert.equal((result as Error).message, 'Location not found');
    assert.deepEqual(lines, [
      `Failed to fetch GMB accounts (403): ${JSON.stringify(refused(403, 'PERMISSION_DENIED'))}`,
      'GMB location accounts/1/locations/2 not found among 0 listed locations',
    ]);
  });

  it('logs only the count when the listings worked and the location left the account', async (t) => {
    const { result, lines } = await check(t, {
      accounts: [200, { accounts: [{ name: 'accounts/1' }] }],
      locations: [200, { locations: [{ name: 'locations/9', title: 'Other' }] }],
    });
    assert.equal((result as Error).message, 'Location not found');
    assert.deepEqual(lines, [
      'GMB location accounts/1/locations/2 not found among 1 listed locations',
    ]);
  });

  it('logs nothing when the location is still there', async (t) => {
    const { result, lines } = await check(t, {
      accounts: [200, { accounts: [{ name: 'accounts/1' }] }],
      locations: [200, { locations: [{ name: 'locations/2', title: 'PostQueen Cafe' }] }],
    });
    assert.equal((result as any).id, 'accounts/1/locations/2');
    assert.deepEqual(lines, []);
  });
});
