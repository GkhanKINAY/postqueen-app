import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { describe, it } from 'node:test';
import {
  DigestItem,
  EmailBlock,
  readEmailContent,
} from '@gitroom/nestjs-libraries/emails/email.content';
import { renderEmail } from '@gitroom/nestjs-libraries/emails/email.layout';

/**
 * digestEmailWorkflowV3 is digestEmailWorkflowV2 plus the review ask. Both run
 * here for one hour of items against a stand-in for the Temporal workflow
 * runtime, and what each hands sendEmailAsync is compared: with no ask due
 * (REVIEW_ASK_URL unset makes every claim null) v3 must send exactly what v2
 * sends, down to the rendered email.
 */
type Sent = { to: string; subject: string; html: string; where: string };

const runtime: {
  activities: Record<string, (...args: any[]) => Promise<any>>;
  signal?: (items: DigestItem[]) => void;
  arriving: DigestItem[];
  continued?: unknown;
} = { activities: {}, arriving: [] };

const workflowRuntime = {
  defineSignal: (name: string) => ({ name, type: 'signal' }),
  setHandler: (_signal: unknown, handler: (items: DigestItem[]) => void) => {
    runtime.signal = handler;
  },
  // The hour's items arrive by signal while the workflow waits for the first.
  condition: async (ready: () => boolean) => {
    if (runtime.arriving.length) {
      runtime.signal!(runtime.arriving.splice(0));
    }
    assert.ok(ready(), 'the workflow would wait forever');
  },
  sleep: async () => undefined,
  continueAsNew: async (args: unknown) => {
    runtime.continued = args;
  },
  proxyActivities: () =>
    new Proxy(
      {},
      {
        get:
          (_target, name: string) =>
          (...args: any[]) =>
            runtime.activities[name](...args),
      },
    ),
};

// Installed before either workflow is loaded, in place of the real module,
// which only runs inside a Temporal worker's sandbox.
const load = createRequire(import.meta.url);
const workflowPath = load.resolve('@temporalio/workflow');
load.cache[workflowPath] = {
  id: workflowPath,
  filename: workflowPath,
  loaded: true,
  exports: workflowRuntime,
} as any;
const { digestEmailWorkflowV2 } = load('./digest.email.workflow.v2.ts');
const { digestEmailWorkflowV3 } = load('./digest.email.workflow.v3.ts');

const member = (
  id: string,
  sendSuccessEmails = true,
  sendFailureEmails = true,
) => ({
  role: 'ADMIN',
  user: {
    id,
    email: `${id}@example.com`,
    sendSuccessEmails,
    sendFailureEmails,
  },
});

const run = async (
  workflow: (args: {
    organizationId: string;
    queue?: DigestItem[];
  }) => Promise<unknown>,
  items: DigestItem[],
  users: ReturnType<typeof member>[],
  claim: (userId: string) => Promise<EmailBlock | null> = async () => null,
) => {
  const sent: Sent[] = [];
  const claimed: string[] = [];
  runtime.arriving = JSON.parse(JSON.stringify(items));
  runtime.continued = undefined;
  runtime.activities = {
    getUserOrgs: async () => ({ users }),
    sendEmailAsync: async (to, subject, html, where) => {
      sent.push({ to, subject, html, where });
    },
    claimReviewAskEmail: async (userId: string) => {
      claimed.push(userId);
      return claim(userId);
    },
  };
  await workflow({ organizationId: 'org1' });
  return { sent, claimed, continued: runtime.continued };
};

const env = {
  frontendUrl: 'https://app.example.com',
  fromName: 'PostQueen',
  supportEmail: 'support@example.com',
};
const rendered = (email: Sent) => {
  const content = readEmailContent(email.html);
  assert.ok(content, 'a drawn email');
  return renderEmail(env, email.subject, content);
};

const published = (n: number): DigestItem => ({
  title: `Post ${n} went live on LinkedIn`,
  message: `Post ${n} went live on LinkedIn at https://example.com/p/${n}`,
  type: 'success',
  link: `https://example.com/p/${n}`,
});
const failed: DigestItem = {
  title: 'A post could not be published',
  message: 'Instagram refused the image.',
  type: 'fail',
  link: '/launches',
};
const alert: DigestItem = {
  title: 'Reconnect your X channel',
  message: 'Its token expired.',
  type: 'info',
};
const withOwnEmail: DigestItem = {
  ...published(9),
  email: {
    stream: 'notifications',
    category: 'Published',
    preheader: 'It went out on time.',
    tone: 'ok',
    icon: 'check',
    title: 'Your post is live',
    blocks: [{ type: 'button', link: { label: 'View post', url: '/p/9' } }],
    footer: 'success',
  },
};

const hours: [string, DigestItem[]][] = [
  ['one item with its own email', [withOwnEmail]],
  ['one item drawn from its text', [failed]],
  ['a mixed hour', [published(1), failed, published(2), alert]],
  ['channel alerts only', [alert, { ...alert, title: 'Reconnect Bluesky' }]],
];
const team = [
  member('owner'),
  member('quiet', false, false),
  member('failures-only', false, true),
];

const ask = (userId: string): EmailBlock => ({
  type: 'ask',
  title: 'How is PostQueen working for you?',
  text: 'We’d love an honest review on Trustpilot. It takes about 2 minutes.',
  link: {
    label: 'Review us on Trustpilot',
    url: `https://app.example.com/review-ask/review?user=${userId}&sig=s`,
  },
  stop: {
    label: 'Don’t ask me again',
    url: `https://app.example.com/review-ask/stop?user=${userId}&sig=s`,
  },
});

describe('digestEmailWorkflowV3 with no review ask due', () => {
  for (const [name, items] of hours) {
    it(`sends what v2 sends: ${name}`, async () => {
      const v2 = await run(digestEmailWorkflowV2, items, team);
      const v3 = await run(digestEmailWorkflowV3, items, team);

      assert.ok(v2.sent.length > 0);
      assert.deepEqual(v3.sent, v2.sent);
      assert.deepEqual(v3.sent.map(rendered), v2.sent.map(rendered));
      assert.deepEqual(v3.continued, v2.continued);
    });
  }

  it('asks only for the people the hour emails', async () => {
    const v3 = await run(digestEmailWorkflowV3, [published(1)], team);
    assert.deepEqual(v3.claimed, ['owner']);
  });

  it('still sends the digest when the claim fails', async () => {
    const v2 = await run(digestEmailWorkflowV2, hours[2][1], team);
    const v3 = await run(digestEmailWorkflowV3, hours[2][1], team, async () => {
      throw new Error('activity failed');
    });
    assert.deepEqual(v3.sent, v2.sent);
  });
});

describe('digestEmailWorkflowV3 with a review ask due', () => {
  it('puts the block at the bottom of that person’s email only', async () => {
    const items = hours[2][1];
    const v2 = await run(digestEmailWorkflowV2, items, team);
    const v3 = await run(digestEmailWorkflowV3, items, team, async (id) =>
      id === 'owner' ? ask(id) : null,
    );

    assert.equal(v3.sent.length, v2.sent.length);
    v3.sent.forEach((email, i) => {
      const before = readEmailContent(v2.sent[i].html)!;
      const after = readEmailContent(email.html)!;
      assert.equal(email.subject, v2.sent[i].subject);
      if (email.to === 'owner@example.com') {
        assert.deepEqual(after.blocks, [...before.blocks, ask('owner')]);
        assert.deepEqual({ ...after, blocks: before.blocks }, before);
        const { html, text } = rendered(email);
        assert.equal(html.match(/review-ask\/review\?user=owner/g)?.length, 1);
        assert.equal(html.match(/review-ask\/stop\?user=owner/g)?.length, 1);
        assert.match(
          text,
          /Review us on Trustpilot: https:\/\/app\.example\.com\/review-ask\/review/,
        );
      } else {
        assert.deepEqual(email, v2.sent[i]);
      }
    });
  });

  it('never carries one member’s ask into another’s copy of the same email', async () => {
    // One item keeps its own email, the same object for every member.
    const v3 = await run(
      digestEmailWorkflowV3,
      [withOwnEmail],
      [member('first'), member('second')],
      async (id) => (id === 'first' ? ask(id) : null),
    );
    const [first, second] = v3.sent.map((email) =>
      readEmailContent(email.html)!,
    );
    assert.equal(first.blocks.at(-1)?.type, 'ask');
    assert.deepEqual(second.blocks, withOwnEmail.email!.blocks);
  });
});
