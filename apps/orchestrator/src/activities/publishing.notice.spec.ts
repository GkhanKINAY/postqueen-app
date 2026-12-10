import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { PostActivity } from './post.activity.ts';
import {
  MEDIA_NOT_FOUND,
  MEDIA_READ_FAILED,
  MEDIA_READ_SLOW,
  MEDIA_SIZE_UNKNOWN,
  SERVER_ERROR_MAY_BE_LIVE,
} from '@gitroom/nestjs-libraries/integrations/social.abstract';

/**
 * post.workflow v1.0.12 hands every notice to `publishingNotice`. The in-app
 * text must keep the shapes the notifications panel classifies by
 * (notification.look.ts reads the provider id out of it), while the email
 * names the network and shows the post.
 */
const post = {
  id: 'p1',
  content: '<p>Saturday sunrise flow is back.</p>',
  settings: null,
  integration: { id: 'i1', name: 'Sunrise Studio', providerIdentifier: 'linkedin-page' },
};

// `sent` stands in for the notifications table: what went out, and when.
const run = async (
  notice: any,
  detail?: string,
  sent: { org: string; message: string; link: string; at: number }[] = [],
  target: any = post,
  failSend = false
) => {
  const calls: any[] = [];
  const activity = new (PostActivity as any)(
    {
      getPostsRecursively: async () => (target ? [target] : []),
      shouldSkipPublishNotice: (p: any) => p?.settings === '{"pq_notify":false}',
    },
    {
      inAppNotification: async (...args: any[]) => {
        calls.push(args);
        sent.push({ org: args[0], message: args[2], link: args[6], at: Date.now() });
        if (failSend) {
          throw new Error('The email provider is down');
        }
      },
      hasNotificationSince: async (org: string, message: string, link: string, since: Date) =>
        sent.some(
          (n) =>
            n.org === org &&
            n.message === message &&
            n.link === link &&
            n.at >= since.getTime()
        ),
      // each run is its own moment: the two-minute hold never meets another
      claimChannelNotice: async () => true,
      releaseChannelNotice: async () => undefined,
    },
    {
      getSocialIntegrationName: () => 'LinkedIn Page',
      getSocialIntegration: (identifier: string) =>
        identifier === 'x' ? { pendingBeforeCreate: true } : {},
    }
  );
  await activity.publishingNotice('org1', 'p1', notice, detail);
  return calls[0];
};

describe('publishingNotice', () => {
  it('keeps the identifier in the in-app text and names the network in the email', async () => {
    const [org, subject, message, sendEmail, digest, type, link, email] = await run('reconnect');
    assert.equal(org, 'org1');
    assert.match(message, /couldn't post to linkedin-page for Sunrise Studio because you need to reconnect it/);
    assert.doesNotMatch(message, /enable it/);
    assert.equal(subject, 'Reconnect LinkedIn Page to publish your post');
    assert.equal(sendEmail, true);
    assert.equal(digest, false);
    assert.equal(type, 'info');
    assert.equal(link, '/channels?channel=linkedin-page&focus=i1');
    assert.equal(email.footer, 'channel');
  });

  // The channel status emails are the ones a person can turn off
  // (sendInfoEmails), which the frozen digest workflow cannot read, so they
  // go out at once, marked by their footer. Everything else still waits for
  // the hourly summary, as before.
  it('emails the channel notices at once, and only those', async () => {
    for (const notice of ['reconnect', 'disabled', 'unfinished']) {
      const [, , , sendEmail, digest, type, , email, row] = await run(notice);
      assert.equal(sendEmail, true, notice);
      assert.equal(digest, false, notice);
      assert.equal(type, 'info', notice);
      assert.equal(email.footer, 'channel', notice);
      assert.equal(email.category, 'Channel alert', notice);
      assert.equal(row, undefined, notice);
    }
    for (const [notice, detail] of [
      ['published', 'https://www.linkedin.com/feed/update/1'],
      ['bad_body', 'Duplicate content'],
      ['bad_body_comment', 'Duplicate content'],
      ['unconfirmed', undefined],
      ['unconfirmed_comment', undefined],
    ] as const) {
      const [, , , , digest, , , email] = await run(notice, detail);
      assert.equal(digest, true, notice);
      assert.notEqual(email.footer, 'channel', notice);
    }
  });

  it('never fails the run over a channel notice that could not be sent', async () => {
    // the row was written (the stand-in records it before it throws)
    await assert.doesNotReject(
      run('reconnect', undefined, [], post, true)
    );
    await assert.rejects(
      run('bad_body', 'Duplicate content', [], post, true),
      /The email provider is down/
    );
  });

  it('tries a channel notice again when its row could not be written', async () => {
    const released: string[] = [];
    const activity = new (PostActivity as any)(
      { getPostsRecursively: async () => [post] },
      {
        inAppNotification: async () => {
          throw new Error('The database is down');
        },
        hasNotificationSince: async () => false,
        claimChannelNotice: async () => true,
        releaseChannelNotice: async (org: string, channel: string, notice: string) => {
          released.push(`${org}:${channel}:${notice}`);
        },
      },
      { getSocialIntegrationName: () => 'LinkedIn Page', getSocialIntegration: () => ({}) }
    );
    await assert.rejects(
      activity.publishingNotice('org1', 'p1', 'reconnect'),
      /The database is down/
    );
    // the retry may hold the channel again
    assert.deepEqual(released, ['org1:i1:reconnect']);
  });

  // Two posts due on one channel at the same moment both find no notice in
  // the table; the two-minute hold lets one of them send it.
  it('emails two simultaneous notices of one channel once', async () => {
    const held = new Set<string>();
    const rows: string[] = [];
    const activity = new (PostActivity as any)(
      { getPostsRecursively: async () => [post] },
      {
        hasNotificationSince: async () => {
          await new Promise((resolve) => setTimeout(resolve, 5));
          return rows.length > 0;
        },
        claimChannelNotice: async (org: string, channel: string, notice: string) => {
          const key = `${org}:${channel}:${notice}`;
          if (held.has(key)) {
            return false;
          }
          held.add(key);
          return true;
        },
        releaseChannelNotice: async () => undefined,
        inAppNotification: async (...args: any[]) => {
          await new Promise((resolve) => setTimeout(resolve, 5));
          rows.push(args[2]);
        },
      },
      { getSocialIntegrationName: () => 'LinkedIn Page', getSocialIntegration: () => ({}) }
    );
    await Promise.all([
      activity.publishingNotice('org1', 'p1', 'reconnect'),
      activity.publishingNotice('org1', 'p2', 'reconnect'),
    ]);
    assert.equal(rows.length, 1);
  });

  it('carries the platform message on a refused post', async () => {
    const [, , message, , , type, , email, row] = await run('bad_body', 'Duplicate content');
    assert.equal(message, 'An error occurred while posting on linkedin-page: Duplicate content');
    assert.equal(type, 'fail');
    assert.deepEqual(
      email.blocks.find((b: any) => b.type === 'reason'),
      { type: 'reason', label: 'What LinkedIn Page said', text: 'Duplicate content' }
    );
    assert.equal(row.title, 'Saturday sunrise flow is back.');
  });

  it('does not put PostQueen\'s own failure in the network\'s mouth', async () => {
    const [, subject, , , , , , email] = await run('bad_body', MEDIA_READ_FAILED);
    assert.equal(subject, 'Your post to LinkedIn Page didn’t go out');
    assert.deepEqual(
      email.blocks.find((b: any) => b.type === 'reason'),
      { type: 'reason', label: 'What happened', text: MEDIA_READ_FAILED }
    );
    assert.equal(email.preheader, MEDIA_READ_FAILED);
    assert.match(email.lead, /^We could not send your post from Sunrise Studio to LinkedIn Page/);
  });

  it('says the same of every media read that failed on our side', async () => {
    for (const reason of [MEDIA_NOT_FOUND, MEDIA_READ_SLOW, MEDIA_SIZE_UNKNOWN]) {
      const [, subject, , , , , , email] = await run('bad_body', reason);
      assert.equal(subject, 'Your post to LinkedIn Page didn’t go out');
      assert.deepEqual(
        email.blocks.find((b: any) => b.type === 'reason'),
        { type: 'reason', label: 'What happened', text: reason }
      );
    }
  });

  // "Returned an error, so it was not published" invited a second copy of a
  // post the network may have taken before it failed.
  it('asks to look first when the post may be live anyway', async () => {
    const mapped =
      'LinkedIn was unavailable while creating the post, and it may be live anyway. PostQueen did not send it again, so it does not appear twice. Check the profile or Page before posting again.';
    for (const reason of [SERVER_ERROR_MAY_BE_LIVE, mapped]) {
      const [, subject, message, , , type, , email, row] = await run('bad_body', reason);
      assert.equal(subject, 'Check LinkedIn Page before you post again');
      assert.equal(message, `An error occurred while posting on linkedin-page: ${reason}`);
      assert.equal(type, 'fail');
      assert.equal(email.tone, 'warn');
      assert.match(email.lead, /The post may be live anyway\.$/);
      assert.doesNotMatch(email.lead, /not published/);
      assert.deepEqual(
        email.blocks.find((b: any) => b.type === 'reason'),
        { type: 'reason', label: 'What happened', text: reason }
      );
      assert.match(
        email.blocks.find((b: any) => b.type === 'callout').text,
        /^Look at Sunrise Studio on LinkedIn Page before you post it again\. If it is there, do not post it again\.$/
      );
      assert.equal(row.text, reason);
    }
    const [, subject, , , , , , email] = await run('bad_body_comment', SERVER_ERROR_MAY_BE_LIVE);
    assert.equal(subject, 'Check the comment on LinkedIn Page before you add it again');
    assert.match(email.lead, /the comment may be there anyway\.$/);
  });

  it('keeps "not published" for a refusal that did not go out', async () => {
    const [, subject, , , , , , email] = await run('bad_body', 'Duplicate content');
    assert.equal(subject, 'LinkedIn Page didn’t accept your post');
    assert.match(email.lead, /returned an error, so it was not published\.$/);
  });

  it('keeps the published text the panel and the quiet-post check read', async () => {
    const [, subject, message, , , type, link] = await run('published', 'https://www.linkedin.com/feed/update/1');
    assert.equal(message, 'Your post has been published on Linkedin-page at https://www.linkedin.com/feed/update/1');
    assert.equal(subject, 'Your post is live on LinkedIn Page');
    assert.equal(type, 'success');
    assert.equal(link, 'https://www.linkedin.com/feed/update/1');
  });

  it('sends no email for the in-app-only notices', async () => {
    const [, , , sendEmail] = await run('processing');
    assert.equal(sendEmail, false);
  });

  it('says a processing post can take a few minutes, under the network\'s own name', async () => {
    const [, subject, message] = await run('processing');
    assert.equal(subject, 'Publishing your post on LinkedIn Page');
    assert.match(message, /^LinkedIn Page accepted your post/);
    assert.match(message, /can take a few minutes to appear on your profile/);
  });

  // X is sent the post only after the wait (the media goes first), and may
  // still refuse it then: "X accepted your post" came before X's refusal.
  it('sends no processing notice while the network has not been sent the post', async () => {
    const xPost = {
      ...post,
      integration: { ...post.integration, providerIdentifier: 'x' },
    };
    assert.equal(await run('processing', undefined, [], xPost), undefined);
    assert.ok(await run('published', 'https://x.com/i/status/1', [], xPost));
  });

  // Their postPending uploads only the media, or opens an upload session,
  // and finalizePost sends the post itself. TikTok, Instagram, Threads and
  // Facebook stories hand over the whole post (a container with its text,
  // the upload) and wait while the network processes it, which is what the
  // notice says, even where finalizePost then publishes it.
  it('is skipped for every provider that creates the post in finalizePost, and only for them', () => {
    const provider = (name: string) =>
      readFileSync(
        fileURLToPath(
          new URL(
            `../../../../libraries/nestjs-libraries/src/integrations/social/${name}.provider.ts`,
            import.meta.url
          )
        ),
        'utf8'
      );
    for (const name of ['x', 'linkedin', 'bluesky', 'mastodon', 'pinterest', 'youtube']) {
      assert.match(provider(name), /^  pendingBeforeCreate = true;$/m, name);
    }
    for (const name of ['tiktok', 'instagram', 'threads', 'facebook']) {
      assert.doesNotMatch(provider(name), /pendingBeforeCreate/, name);
    }
  });

  it('tells about a channel problem once a day for each channel', async () => {
    const sent: any[] = [];
    assert.ok(await run('disabled', undefined, sent));
    assert.equal(await run('disabled', undefined, sent), undefined);
    // Another problem of the same channel, and the same problem of another one
    assert.ok(await run('reconnect', undefined, sent));
    assert.ok(
      await run('disabled', undefined, sent, {
        ...post,
        integration: { ...post.integration, id: 'i2', name: 'Studio Two' },
      })
    );
    assert.equal(await run('reconnect', undefined, sent), undefined);
    assert.ok(await run('unfinished', undefined, sent));
    assert.equal(await run('unfinished', undefined, sent), undefined);
  });

  it('tells again once the day has passed', async () => {
    const sent: any[] = [];
    await run('disabled', undefined, sent);
    sent[0].at -= 25 * 60 * 60 * 1000;
    assert.ok(await run('disabled', undefined, sent));
  });

  it('never holds back what is about the post itself', async () => {
    const sent: any[] = [];
    const url = 'https://www.linkedin.com/feed/update/1';
    assert.ok(await run('published', url, sent));
    assert.ok(await run('published', url, sent));
    assert.ok(await run('bad_body', 'Duplicate content', sent));
    assert.ok(await run('bad_body', 'Duplicate content', sent));
  });

  it('sends every channel notice when the channel cannot be read', async () => {
    // The link falls back to /channels then, the same for every channel
    const sent: any[] = [];
    assert.ok(await run('disabled', undefined, sent, null));
    const [, , , sendEmail, digest] = await run('disabled', undefined, sent, null);
    // with the hourly summary, as before, rather than one email per post
    assert.equal(sendEmail, true);
    assert.equal(digest, true);
  });
});

// markUnconfirmed stores whatever ended the run, Temporal's text among them.
// The row then says it was never confirmed, which keeps it from being queued
// or drafted into a second publish (PostsService.guardMayBeLive).
describe('publishingNotice on a post never confirmed', () => {
  const unconfirmed = async (notice: string, row: Record<string, unknown>) => {
    const written: unknown[][] = [];
    const activity = new (PostActivity as any)(
      {
        getPostsRecursively: async () => [{ ...post, ...row }],
        changeState: async (...args: unknown[]) => {
          written.push(args);
        },
      },
      {
        inAppNotification: async () => undefined,
        hasNotificationSince: async () => false,
      },
      { getSocialIntegrationName: () => 'LinkedIn Page' }
    );
    await activity.publishingNotice('org1', 'p1', notice);
    return written;
  };

  it('writes that it could not be confirmed over Temporal\'s own text', async () => {
    for (const notice of ['unconfirmed', 'unconfirmed_comment']) {
      assert.deepEqual(
        await unconfirmed(notice, {
          state: 'ERROR',
          error: 'Activity task timed out',
        }),
        [['p1', 'ERROR', 'Could not confirm the post status']]
      );
    }
  });

  it('keeps a reason that already says so, and never touches a post that moved on', async () => {
    for (const row of [
      { state: 'ERROR', error: 'A previous publish attempt was interrupted' },
      { state: 'ERROR', error: 'Could not publish after several attempts' },
      { state: 'PUBLISHED', error: 'Activity task timed out' },
    ]) {
      assert.deepEqual(await unconfirmed('unconfirmed', row), [], JSON.stringify(row));
    }
  });
});
