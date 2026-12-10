import assert from 'node:assert/strict';
import { beforeEach, describe, it } from 'node:test';
import { PostActivity } from './post.activity.ts';
import { insufficientCredits } from '../../../../libraries/nestjs-libraries/src/database/prisma/credits/credits.repository.ts';
import {
  BadBody,
  SIGN_IN_NOT_ANSWERED,
} from '../../../../libraries/nestjs-libraries/src/integrations/social.abstract.ts';

/**
 * The publish activities keep their signatures; the credits an X post set
 * aside when it was scheduled are paid, settled and handed back inside them.
 */
let calls: unknown[][];
let short: boolean;
// what changeState wrote: the error for the Errors row, the line for the user
let stored: { err?: unknown; reason?: string };
let notified: number;
// the notices sent: subject and email preheader
let notices: string[];
// the same notices whole: in-app text and email
let sent: { message: string; content?: unknown }[];
// the post's channel as changeState reads it, when a test gives one
let channel: Record<string, unknown> | undefined;
// the refusals handed to the alerts channel check, by network
let alerted: [string, string][];

const commentingProvider = {
  editor: 'html',
  comment: async () => {
    calls.push(['comment']);
    return [];
  },
};

const activity = (provider: Record<string, unknown> = commentingProvider) =>
  new (PostActivity as any)(
    {
      getPostsRecursively: async () => [
        {
          id: 'p1',
          organizationId: 'org-1',
          state: 'QUEUE',
          ...(channel ? { integration: channel } : {}),
        },
      ],
      changeState: async (
        id: string,
        state: string,
        err?: unknown,
        body?: unknown,
        reason?: string
      ) => {
        stored = { err, reason };
        calls.push(['changeState', id, state]);
      },
      releasePublish: async (id: string, thread?: { id: string }[]) =>
        calls.push(['release', id, thread?.map((p) => p.id)]),
      updatePost: async (id: string) => calls.push(['updatePost', id]),
      settlePublish: async (id: string, releaseId: string) =>
        calls.push(['settle', id, releaseId]),
      payForPublish: async (provider: string, post: { id: string }) => {
        calls.push(['pay', provider, post.id]);
        if (short) {
          throw insufficientCredits(500, 20);
        }
      },
      updateTags: async (_org: string, posts: unknown[]) => posts,
      updateMedia: async () => [],
      shouldSkipPublishNotice: () => true,
    },
    {
      inAppNotification: async (
        _org: string,
        subject: string,
        message: string,
        _email: boolean,
        _digest: boolean,
        _type: string,
        _link: string,
        content?: { preheader?: string }
      ) => {
        notified++;
        notices.push(`${subject} | ${content?.preheader}`);
        sent.push({ message, content });
      },
    },
    {
      getSocialIntegration: () => provider,
      getSocialIntegrationName: () => 'X',
    },
    {
      countDailyPublish: async (identifier: string) =>
        calls.push(['count', identifier]),
      alertOwner: async (identifier: string, body: string) =>
        alerted.push([identifier, body]),
    },
    {},
    {},
    {
      client: {
        getRawClient: () => ({ workflow: { start: async () => undefined } }),
      },
    },
    { getSubscription: async () => ({}) }
  );

const thread = [{ id: 'p1' }, { id: 'p2' }, { id: 'p3' }];
const refused = { cause: { type: 'bad_body', message: 'Duplicate content' } };

beforeEach(() => {
  calls = [];
  short = false;
  stored = {};
  notified = 0;
  notices = [];
  sent = [];
  channel = undefined;
  alerted = [];
});

// What a failed activity looks like once the workflow hands it to
// changeState: the ApplicationFailure messages survive only on `failure`.
const failed = (activityType: string, type: string, message = '') => ({
  activityType,
  cause: { type, failure: { message } },
  failure: { message: 'Activity task failed' },
});

describe('Publish credits in the post activities', () => {
  it('hands back an item the network refused, with the rest of its thread', async () => {
    await activity().changeState('p2', 'ERROR', refused, thread);
    assert.deepEqual(calls, [
      ['changeState', 'p2', 'ERROR'],
      ['release', 'p2', ['p1', 'p2', 'p3']],
    ]);
  });

  it('hands back a post that failed before reaching the network', async () => {
    for (const reason of [
      'Refresh channel needed',
      'Channel disabled',
      'Channel setup not finished',
      'This channel cannot post comments',
    ]) {
      calls = [];
      await activity().changeState('p1', 'ERROR', reason, thread);
      assert.deepEqual(calls.at(-1), ['release', 'p1', ['p1', 'p2', 'p3']]);
    }
  });

  it('hands back all of a post that failed before its thread was read', async () => {
    await activity().changeState('p1', 'ERROR', 'No Post');
    assert.deepEqual(calls.at(-1), ['release', 'p1', undefined]);
  });

  it('hands back the parts a channel cannot post as comments', async () => {
    // the workflow passes only the root it will publish
    await activity().changeState(
      'p2',
      'ERROR',
      'This channel cannot post comments',
      [{ id: 'p1' }]
    );
    assert.deepEqual(calls.at(-1), ['release', 'p2', ['p1']]);
  });

  it('keeps the credits of an outcome nobody knows', async () => {
    for (const reason of [
      'A previous publish attempt was interrupted',
      'Could not confirm the post status',
      'Could not publish after several attempts',
    ]) {
      calls = [];
      await activity().changeState('p1', 'ERROR', reason, thread);
      assert.ok(
        !calls.some(([what]) => what === 'release'),
        `${reason} released credits`
      );
    }
  });

  it('hands back a post whose token could not be refreshed, without a second email', async () => {
    const err = failed('postSocialPending', 'refresh_token');
    await activity().changeState('p1', 'ERROR', err, thread);
    assert.deepEqual(stored, { err, reason: 'Refresh channel needed' });
    assert.deepEqual(calls.at(-1), ['release', 'p1', ['p1', 'p2', 'p3']]);
    assert.equal(notified, 0);
  });

  it('hands back a refused token that carried its own text, still without a second email', async () => {
    const err = failed(
      'postSocialPending',
      'refresh_token',
      'Access token invalid, please re-authenticate'
    );
    await activity().changeState('p1', 'ERROR', err, thread);
    assert.notEqual(stored.reason, 'Refresh channel needed');
    assert.deepEqual(calls.at(-1), ['release', 'p1', ['p1', 'p2', 'p3']]);
    assert.equal(notified, 0);
  });

  // A renewal the network did not answer (RefreshUnavailable) flagged
  // nothing and sent nothing: the post's own notice goes out, and it does not
  // ask for a reconnect the channel does not need.
  it("tells its person when the network did not answer the renewal, without asking for a reconnect", async () => {
    channel = {
      name: 'Brand',
      providerIdentifier: 'x',
      refreshNeeded: false,
      inBetweenSteps: false,
      deletedAt: null,
    };
    const err = failed(
      'postSocialPending',
      'refresh_token',
      'X rejected the connected account, please reconnect your account'
    );
    await activity().changeState('p1', 'ERROR', err, thread);
    assert.deepEqual(stored, { err, reason: SIGN_IN_NOT_ANSWERED });
    assert.doesNotMatch(stored.reason!, /reconnect/i);
    assert.deepEqual(calls.at(-1), ['release', 'p1', ['p1', 'p2', 'p3']]);
    assert.equal(notified, 1);
    // our own line, not something the network said
    assert.ok(notices[0].endsWith(`| ${SIGN_IN_NOT_ANSWERED}`), notices[0]);

    // flagged by the refresh, which told its person already
    notified = 0;
    channel = { ...channel, refreshNeeded: true };
    await activity().changeState('p1', 'ERROR', err, thread);
    assert.notEqual(stored.reason, SIGN_IN_NOT_ANSWERED);
    assert.equal(notified, 0);
  });

  // A reply is sent by postComment, which renews nothing itself: the
  // workflow renews, and one it could not ends the reply here.
  it('says the same of a reply whose renewal the network did not answer', async () => {
    channel = {
      name: 'Brand',
      providerIdentifier: 'x',
      refreshNeeded: false,
      inBetweenSteps: false,
      deletedAt: null,
    };
    const err = failed(
      'postComment',
      'refresh_token',
      'X rejected the connected account, please reconnect your account'
    );
    await activity().changeState('p2', 'ERROR', err, thread);
    assert.deepEqual(stored, { err, reason: SIGN_IN_NOT_ANSWERED });
    assert.deepEqual(calls.at(-1), ['release', 'p2', ['p1', 'p2', 'p3']]);
    assert.equal(notified, 1);
    assert.ok(notices[0].endsWith(`| ${SIGN_IN_NOT_ANSWERED}`), notices[0]);
    assert.doesNotMatch(JSON.stringify(sent), /reconnect|confirm|may have already/i);
  });

  // finalizePost fails a create whose renewal the network did not answer as
  // a refusal (finalize.refresh.spec.ts), and the frozen workflow's bad-body
  // branch runs these two: the post's state, then its one notice.
  it('fails a create whose renewal the network did not answer with one ordinary notice', async () => {
    channel = {
      id: 'i1',
      name: 'Brand',
      providerIdentifier: 'x',
      refreshNeeded: false,
      inBetweenSteps: false,
      deletedAt: null,
    };
    const err = failed('finalizePost', 'bad_body', SIGN_IN_NOT_ANSWERED);
    const a = activity();
    await a.changeState('p1', 'ERROR', err, thread);
    await a.publishingNotice('org-1', 'p1', 'bad_body', SIGN_IN_NOT_ANSWERED);

    assert.deepEqual(stored, { err, reason: SIGN_IN_NOT_ANSWERED });
    assert.deepEqual(calls.at(-1), ['release', 'p1', ['p1', 'p2', 'p3']]);
    assert.equal(notified, 1);
    // our own line, not something X said, and nothing that asks to look
    // for a post a refused token proves was never created
    assert.equal(
      notices[0],
      `Your post to X didn’t go out | ${SIGN_IN_NOT_ANSWERED}`
    );
    assert.doesNotMatch(JSON.stringify(sent), /reconnect|confirm|may have already|X said/i);
  });

  // A refused renewal flagged the channel, and finalizePost hands that to
  // the workflow (finalize.refresh.spec.ts), which ends the post as before.
  it('keeps the credits when the token failed while checking or finalizing, as before', async () => {
    for (const activityType of ['checkPostStatus', 'finalizePost']) {
      calls = [];
      await activity().changeState(
        'p1',
        'ERROR',
        failed(activityType, 'refresh_token'),
        thread
      );
      assert.equal(stored.reason, 'Activity task failed');
      assert.ok(!calls.some(([what]) => what === 'release'), activityType);
    }
  });

  it('shows our own line for a bug, and keeps the raw error for the Errors row', async () => {
    for (const type of ['TypeError', 'AxiosError']) {
      const err = failed(
        'postSocialPending',
        type,
        "Cannot read properties of undefined (reading 'id')"
      );
      await activity().changeState('p1', 'ERROR', err, thread);
      assert.deepEqual(stored, {
        err,
        reason:
          'Something went wrong while sending this post, so it was not published. Try again in a few minutes, and contact support if it keeps happening.',
      });
    }

    // a provider's own plain Error still says what it says
    await activity().changeState(
      'p1',
      'ERROR',
      failed('postSocialPending', 'Error', 'No Nostr relay accepted the note'),
      thread
    );
    assert.equal(stored.reason, 'No Nostr relay accepted the note');
  });

  it('settles what an item used once it is live', async () => {
    await activity().updatePost('p1', 'x-100', 'https://x.com/a/status/x-100');
    assert.deepEqual(calls, [
      ['updatePost', 'p1'],
      ['settle', 'p1', 'x-100'],
    ]);
  });

  it('pays before a reply goes out, and fails it as refused when the balance is short', async () => {
    const integration = {
      organizationId: 'org-1',
      providerIdentifier: 'x',
      internalId: '42',
      token: 't',
    };
    await activity().postComment('x-1', undefined, integration, [
      { id: 'p2', content: '<p>reply</p>', settings: '{}', image: '[]' },
    ]);
    assert.deepEqual(calls, [['pay', 'x', 'p2'], ['comment']]);

    calls = [];
    short = true;
    await assert.rejects(
      activity().postComment('x-1', undefined, integration, [
        { id: 'p2', content: '<p>reply</p>', settings: '{}', image: '[]' },
      ]),
      (err) => {
        assert.ok(err instanceof BadBody);
        assert.match(
          (err as BadBody).message,
          /Not enough credits: this costs 5 and the balance is 0\.2\. Add credits in Billing/
        );
        return true;
      }
    );
    assert.deepEqual(calls, [['pay', 'x', 'p2']]);
  });
});

describe('A post to a channel that never picked its page', () => {
  // A provider that cannot post without a page, and answers when asked.
  const pageProvider = (fields: Record<string, unknown> = {}) => ({
    editor: 'normal',
    pageRequiredToPost: true,
    post: async () => {
      calls.push(['post']);
      return [{ id: 'p1', postId: 'page-post-1', releaseURL: '', status: 'posted' }];
    },
    ...fields,
  });
  const post = [{ id: 'p1', content: '<p>hello</p>', settings: '{}', image: '[]' }];
  const channel = (fields: Record<string, unknown>) => ({
    organizationId: 'org-1',
    providerIdentifier: 'facebook',
    token: 't',
    inBetweenSteps: false,
    ...fields,
  });

  it('fails before anything is charged when the channel still holds the login id', async () => {
    await assert.rejects(
      activity(pageProvider()).postSocial(
        channel({ internalId: 'user-1', rootInternalId: 'user-1' }),
        post
      ),
      (err) => {
        assert.ok(err instanceof BadBody);
        assert.match(
          (err as BadBody).message,
          /The connection of this channel was not finished/
        );
        return true;
      }
    );
    assert.deepEqual(calls, []);

    await assert.rejects(
      activity(pageProvider()).postSocialPending(
        channel({ internalId: 'user-1', rootInternalId: 'user-1' }),
        post
      ),
      BadBody
    );
    assert.deepEqual(calls, []);
  });

  it('pays and publishes once a page was picked', async () => {
    await activity(pageProvider()).postSocial(
      channel({ internalId: 'page-1', rootInternalId: 'user-1' }),
      post
    );
    assert.deepEqual(calls, [
      ['pay', 'facebook', 'p1'],
      ['count', 'facebook'],
      ['post'],
    ]);
  });

  it('lets a finished channel whose root is its page id through, when the provider knows its page ids', async () => {
    await activity(
      pageProvider({ isPageId: (id: string) => /^\d+$/.test(id) })
    ).postSocial(
      channel({
        providerIdentifier: 'linkedin-page',
        internalId: '108012345',
        rootInternalId: '108012345',
      }),
      post
    );
    assert.deepEqual(calls, [
      ['pay', 'linkedin-page', 'p1'],
      ['count', 'linkedin-page'],
      ['post'],
    ]);
  });

  it('leaves alone a provider that posts with the login itself, and a channel without a root', async () => {
    await activity(pageProvider({ pageRequiredToPost: undefined })).postSocial(
      channel({
        providerIdentifier: 'youtube',
        internalId: 'UC-1',
        rootInternalId: 'UC-1',
      }),
      post
    );
    assert.deepEqual(calls, [
      ['pay', 'youtube', 'p1'],
      ['count', 'youtube'],
      ['post'],
    ]);

    calls = [];
    await activity(pageProvider()).postSocial(
      channel({ internalId: 'page-1', rootInternalId: null }),
      post
    );
    assert.deepEqual(calls, [
      ['pay', 'facebook', 'p1'],
      ['count', 'facebook'],
      ['post'],
    ]);
  });
});

describe('A refusal only PostQueen can fix', () => {
  const post = [{ id: 'p1', content: '<p>hello</p>', settings: '{}', image: '[]' }];
  const channel = {
    organizationId: 'org-1',
    providerIdentifier: 'x',
    internalId: '42',
    token: 't',
  };
  const depleted = JSON.stringify({
    type: 'https://api.x.com/2/problems/credits-depleted',
  });

  it("hands the network's answer to the alerts channel check, and still fails the post", async () => {
    const provider = {
      editor: 'normal',
      post: async () => {
        throw new BadBody('x', depleted, '{}', 'The X API balance ran out');
      },
    };
    await assert.rejects(activity(provider).postSocial(channel, post), BadBody);
    assert.deepEqual(alerted, [['x', depleted]]);
  });

  it('leaves a publish that went out alone', async () => {
    const provider = {
      editor: 'normal',
      post: async () => [
        { id: 'p1', postId: 'x-1', releaseURL: '', status: 'posted' },
      ],
    };
    await activity(provider).postSocial(channel, post);
    assert.deepEqual(alerted, []);
  });
});

// A post workflow from v1.0.8 on writes ERROR after a failure it does not
// recognise and then publishes again; the "didn't go out" notice sent then
// was often followed by the post going out.
describe("The didn't go out notice", () => {
  const transient = failed('postSocialPending', 'Error', 'socket hang up');
  const run = async (workflowType: string, err: unknown) => {
    const a = activity();
    a.callerWorkflowType = () => workflowType;
    await a.changeState('p1', 'ERROR', err, thread);
  };

  it('waits while a run that publishes again is still trying', async () => {
    // including versions not written yet, whatever they are called
    for (const type of ['postWorkflowV108', 'postWorkflowV1012', 'postWorkflowV1013', 'postWorkflowV110', 'postWorkflowV2']) {
      notified = 0;
      await run(type, transient);
      assert.equal(notified, 0, type);
    }
    // a timed-out attempt: markUnconfirmed sends its own notice
    await run('postWorkflowV1012', { activityType: 'postSocialPending', cause: { type: 'TimeoutFailure' } });
    assert.equal(notified, 0);
  });

  it('tells the calendar it is trying again after a bug, not to post it again', async () => {
    const bug = failed('postSocialPending', 'TypeError', 'fetch failed');
    await run('postWorkflowV1012', bug);
    assert.deepEqual(stored, {
      err: bug,
      reason:
        'Something went wrong while sending this post, and we are trying again. Please do not post it again yourself.',
    });
    assert.equal(notified, 0);

    // once every attempt failed, the run's last word replaces it
    await run('postWorkflowV1012', 'Could not publish after several attempts');
    assert.equal(stored.reason, 'Could not publish after several attempts');

    // a run that ends without its own notice keeps the line that says it failed
    await run('postWorkflowV105', bug);
    assert.match(stored.reason ?? '', /so it was not published/);
  });

  it('still speaks for runs that do not publish again, and outside a run', async () => {
    for (const type of ['postWorkflowV101', 'postWorkflowV105', 'postWorkflowV107', '']) {
      notified = 0;
      await run(type, transient);
      assert.equal(notified, 1, type || 'no workflow');
    }
  });

  it('still speaks for a plan that lapsed, which is final', async () => {
    await run('postWorkflowV1012', {
      cause: {
        type: 'bad_body',
        message:
          'Your PostQueen subscription is not active. Renew it in Billing, then schedule the post again.',
      },
    });
    assert.equal(notified, 1);
  });

  it('leaves a refusal to the notice the workflow sends, as before', async () => {
    await run('postWorkflowV1012', refused);
    assert.equal(notified, 0);
  });

  // A reason that ends its own sentence read "...happening.. Open the post"
  it('puts one full stop after the reason, whether or not it ends with one', async () => {
    channel = { name: 'Brand', providerIdentifier: 'x' };
    for (const [message, line] of [
      [
        'Instagram had a problem on its side while this was happening.',
        "We couldn't publish your post to Brand: Instagram had a problem on its side while this was happening. Open the post on your calendar to see the details.",
      ],
      [
        'Is the account still connected?',
        "We couldn't publish your post to Brand: Is the account still connected? Open the post on your calendar to see the details.",
      ],
      [
        'socket hang up',
        "We couldn't publish your post to Brand: socket hang up. Open the post on your calendar to see the details.",
      ],
    ]) {
      sent = [];
      await run('postWorkflowV105', message);
      assert.equal(sent[0]?.message, line);
    }
  });
});
