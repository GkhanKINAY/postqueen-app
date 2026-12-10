import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';
import {
  DigestItem,
  EmailContent,
  digestEmail,
  emailContent,
  emailUnsubscribeKind,
  isEmailUnsubscribeKind,
  noticeEmail,
  readEmailContent,
} from './email.content.ts';
import { EmailEnv, renderEmail, renderLegacyEmail } from './email.layout.ts';

const env: EmailEnv = {
  frontendUrl: 'https://app.example.com',
  fromName: 'PostQueen',
  supportEmail: 'support@example.com',
  legalUrl: 'https://example.com',
  postalAddress: 'Example Ltd, 1 Main St, Tallinn',
};

const invite = (workspace: string): EmailContent => ({
  stream: 'account',
  category: 'Invitation',
  preheader: 'Join the team.',
  tone: 'brand',
  initial: workspace,
  title: `Join ${workspace}`,
  accent: 'on PostQueen.',
  lead: `**Maya** invited you to the ${workspace} team.`,
  blocks: [
    { type: 'details', rows: [['Workspace', workspace]] },
    {
      type: 'button',
      link: { label: 'Accept invitation', url: '/?org=token' },
    },
    { type: 'fallback', url: 'https://app.example.com/?org=token' },
  ],
  footer: 'invite',
});

describe('email content', () => {
  it('travels through the html argument and back', () => {
    const content = invite('Sunrise Studio');
    assert.deepEqual(readEmailContent(emailContent(content)), content);
  });

  it('leaves plain HTML alone, so emails queued before the change still send', () => {
    assert.equal(readEmailContent('Click <a href="x">here</a>'), null);
    assert.equal(readEmailContent('pq-email:v1:{not json'), null);
  });
});

describe('renderEmail', () => {
  it('escapes what people typed, so a workspace name cannot carry markup', () => {
    const { html } = renderEmail(
      env,
      'Invite',
      invite('<a href="https://evil.test">Win</a>'),
    );
    assert.ok(!html.includes('<a href="https://evil.test">'));
    assert.ok(
      html.includes(
        '&lt;a href=&quot;https://evil.test&quot;&gt;Win&lt;/a&gt;',
      ),
    );
  });

  it('turns **word** into bold and nothing else into markup', () => {
    const { html } = renderEmail(env, 'Invite', invite('Sunrise Studio'));
    assert.match(html, /<strong[^>]*>Maya<\/strong> invited you/);
  });

  it('puts the app address in front of app paths and leaves full URLs as they are', () => {
    const { html } = renderEmail(env, 'Invite', invite('Sunrise Studio'));
    assert.ok(html.includes('href="https://app.example.com/?org=token"'));
    assert.ok(html.includes('https://app.example.com/email/logo-v2.png'));
  });

  it('carries its own dark colours for Apple Mail and Outlook.com', () => {
    const { html } = renderEmail(env, 'Invite', invite('Sunrise Studio'));
    assert.ok(html.includes('<meta name="color-scheme" content="light dark">'));
    assert.match(
      html,
      /@media \(prefers-color-scheme:dark\)\{\.pq-bg\{background-color:#0E0C14!important\}/,
    );
    assert.ok(html.includes('[data-ogsb] .pq-bg{'));
    assert.ok(html.includes('[data-ogsc] .pq-ink{'));
  });

  it('writes a plain-text part from the same content', () => {
    const { text } = renderEmail(env, 'Invite', invite('Sunrise Studio'));
    assert.ok(text.includes('Join Sunrise Studio on PostQueen.'));
    assert.ok(text.includes('Maya invited you to the Sunrise Studio team.'));
    assert.ok(
      text.includes('Accept invitation: https://app.example.com/?org=token'),
    );
    assert.ok(!/<[a-z]/i.test(text));
  });

  it('offers notification settings only on emails that can be turned off', () => {
    const manage = 'https://app.example.com/settings?tab=notifications';
    const failure = renderEmail(
      env,
      'x',
      noticeEmail({ title: 'Failed', message: 'Failed.', type: 'fail' }),
    );
    const security = renderEmail(env, 'x', {
      ...invite('A'),
      footer: 'security',
    });
    assert.ok(failure.html.includes(manage));
    assert.ok(!security.html.includes(manage));
  });

  it('shows the company and the legal pages only when the install sets them', () => {
    const withAll = renderEmail(env, 'x', invite('A')).html;
    assert.ok(
      withAll.includes('PostQueen is made by Example Ltd, 1 Main St, Tallinn.'),
    );
    assert.ok(withAll.includes('https://example.com/privacy-policy'));
    const bare = renderEmail(
      { frontendUrl: env.frontendUrl, fromName: 'PostQueen' },
      'x',
      invite('A'),
    ).html;
    assert.ok(!bare.includes('is made by'));
    assert.ok(!bare.includes('privacy-policy'));
  });
});

describe('steps', () => {
  it('numbers them in the HTML and in the text part', () => {
    const { html, text } = renderEmail(env, 'Welcome', {
      stream: 'account',
      category: 'Welcome',
      preheader: 'Ready.',
      tone: 'brand',
      title: 'Welcome to',
      accent: 'PostQueen.',
      blocks: [
        {
          type: 'steps',
          items: [
            { title: 'Connect <your> channels', text: 'One click each.' },
            { title: 'Schedule a post', text: 'Pick a time.' },
          ],
        },
      ],
      footer: 'welcome',
    });
    assert.ok(html.includes('Connect &lt;your&gt; channels'));
    assert.ok(text.includes('1. Connect <your> channels: One click each.'));
    assert.ok(text.includes('2. Schedule a post: Pick a time.'));
    assert.ok(text.includes('You get this because you just created an account.'));
  });
});

describe('one-click unsubscribe', () => {
  const failure = noticeEmail({ title: 'Failed', message: 'Failed.', type: 'fail' });

  it('is offered on the emails Settings can turn off, and only there', () => {
    assert.equal(emailUnsubscribeKind('failure'), 'failure');
    assert.equal(emailUnsubscribeKind('digest'), 'publishing');
    assert.equal(emailUnsubscribeKind('security'), undefined);
    assert.equal(emailUnsubscribeKind('billing'), undefined);
    // Channel status emails can be turned off; the other channel alerts and
    // plan notices cannot.
    assert.equal(emailUnsubscribeKind('channel'), 'channel');
    assert.equal(emailUnsubscribeKind('alert'), undefined);
  });

  it('turns off channel status emails with their own switch', () => {
    const url = 'https://app.example.com/unsubscribe?token=abc';
    const channel: EmailContent = {
      ...noticeEmail({ title: 'Reconnect', message: 'Reconnect it.', type: 'info' }),
      footer: 'channel',
    };
    const { html, text } = renderEmail(env, 'x', channel, url);
    assert.ok(html.includes('Turn off channel status emails</a> in one click'));
    assert.ok(text.includes(`Turn off channel status emails: ${url}`));
    assert.ok(
      text.includes('You get this because channel status emails are on for your account.')
    );
    assert.ok(text.includes('/settings?tab=notifications'));
  });

  it('does not take inherited names for a kind', () => {
    assert.equal(isEmailUnsubscribeKind('streak'), true);
    assert.equal(isEmailUnsubscribeKind('toString'), false);
    assert.equal(isEmailUnsubscribeKind(undefined), false);
  });

  it('puts the link in the footer and in the text part', () => {
    const url = 'https://app.example.com/unsubscribe?token=abc';
    const { html, text } = renderEmail(env, 'x', failure, url);
    assert.ok(html.includes(`href="${url}"`));
    assert.ok(html.includes('Turn off failure emails</a> in one click'));
    assert.ok(text.includes(`Turn off failure emails: ${url}`));
    assert.ok(!renderEmail(env, 'x', failure).html.includes('in one click'));
  });
});

describe('the legal footer', () => {
  const notice: EmailContent = {
    stream: 'account',
    category: 'Terms update',
    preheader: 'Our Terms change on 1 December.',
    tone: 'brand',
    title: 'Our Terms are changing',
    blocks: [{ type: 'text', text: 'Here is what changes.' }],
    footer: 'legal',
  };

  it('has no unsubscribe, so every account holder gets the notice', () => {
    assert.equal(emailUnsubscribeKind('legal'), undefined);
    // Even handed a page, the footer offers nothing to switch off.
    const { html, text } = renderEmail(
      env,
      'x',
      notice,
      'https://app.example.com/unsubscribe?token=abc',
    );
    for (const out of [html, text]) {
      assert.ok(!out.includes('unsubscribe'));
      assert.ok(!out.includes('Turn off'));
      assert.ok(!out.includes('Manage email notifications'));
    }
  });

  it('says why the reader gets it, or what the notice sets instead', () => {
    const why =
      'You get this because we must tell every account holder about changes to our Terms.';
    assert.ok(renderEmail(env, 'x', notice).html.includes(why));
    assert.ok(renderEmail(env, 'x', notice).text.includes(why));
    const subProcessors = renderEmail(env, 'x', {
      ...notice,
      footerText: 'You get this because we must tell every account holder about new sub-processors.',
    });
    assert.ok(subProcessors.text.includes('about new sub-processors.'));
    assert.ok(!subProcessors.text.includes(why));
  });
});

describe('renderLegacyEmail', () => {
  it('keeps the old markup and its links inside the new frame', () => {
    const { html, text } = renderLegacyEmail(
      env,
      'Activate your account',
      'Click <a href="https://app.example.com/a">here</a> to activate',
    );
    assert.ok(html.includes('<a href="https://app.example.com/a">here</a>'));
    assert.ok(text.includes('here (https://app.example.com/a) to activate'));
  });
});

describe('the hourly summary', () => {
  const live = (n: number): DigestItem => ({
    title: `Your post has been published on Network ${n}`,
    message: `Your post has been published on Network ${n} at https://network.test/${n}`,
    type: 'success',
    link: `https://network.test/${n}`,
  });
  const failed: DigestItem = {
    title: 'We couldn’t publish your post to Instagram',
    message:
      'We couldn’t publish your post to Studio: Aspect ratio not supported.',
    type: 'fail',
    link: '/launches',
  };

  it('sends a lone notice as its own email', () => {
    const own = noticeEmail(failed);
    const { subject, content } = digestEmail([
      { ...failed, email: { ...own, title: 'Custom' } },
    ]);
    assert.equal(subject, failed.title);
    assert.equal(content.title, 'Custom');
  });

  it('counts what went live and what needs attention, attention first', () => {
    const { subject, content } = digestEmail([
      live(1),
      failed,
      live(2),
      live(3),
    ]);
    assert.equal(subject, '3 posts went live, 1 needs you');
    const rows = content.blocks.filter((b) => b.type === 'rows');
    assert.deepEqual(
      rows.map((b) => (b.type === 'rows' ? b.label : '')),
      ['Needs you', 'Went live'],
    );
  });

  it('does not repeat a published notice’s title as its text', () => {
    const { content } = digestEmail([live(1), live(2)]);
    const rows = content.blocks.find((b) => b.type === 'rows');
    assert.ok(rows && rows.type === 'rows');
    assert.equal(rows.rows[0].text, undefined);
    assert.equal(rows.rows[0].link?.url, 'https://network.test/1');
  });
});

describe('the images an email shows', () => {
  it('are public, since mail clients fetch them with no session', () => {
    // v3.6.104 shipped them behind the frontend's sign-in redirect, and every
    // email arrived without its logo and icons.
    const proxy = readFileSync(
      fileURLToPath(
        new URL('../../../../apps/frontend/src/proxy.ts', import.meta.url)
      ),
      'utf8'
    );
    assert.match(proxy, /startsWith\('\/email\/'\)/);
    assert.match(proxy, /startsWith\('\/icons\/'\)/);
    assert.match(proxy, /=== '\/unsubscribe'/);
  });
});

describe('the review ask block', () => {
  const asked = (): EmailContent => {
    const { content } = digestEmail([
      {
        title: 'Post went live',
        message: 'Post went live at https://example.com/p/1',
        type: 'success',
      },
      { title: 'Reconnect X', message: 'Its token expired.', type: 'info' },
    ]);
    return {
      ...content,
      blocks: [
        ...content.blocks,
        {
          type: 'ask',
          title: 'How is PostQueen working for you?',
          text: 'We’d love an honest review on <b>Trustpilot</b>.',
          link: {
            label: 'Review us on Trustpilot',
            url: 'https://app.example.com/review-ask/review?user=u1&sig=a-b_c',
          },
          stop: {
            label: 'Don’t ask me again',
            url: 'https://app.example.com/review-ask/stop?user=u1&sig=d-e_f',
          },
        },
      ],
    };
  };

  it('closes the email, under everything the summary says', () => {
    const { html } = renderEmail(env, 'Subject', asked());
    const note = html.indexOf('Publishing updates come as one email an hour');
    const ask = html.indexOf('How is PostQueen working for you?');
    const footer = html.indexOf('Questions? Reply to this email');
    assert.ok(note > 0 && ask > note && footer > ask);
  });

  it('links both actions and escapes its text', () => {
    const { html } = renderEmail(env, 'Subject', asked());
    assert.ok(
      html.includes(
        'href="https://app.example.com/review-ask/review?user=u1&amp;sig=a-b_c"',
      ),
    );
    assert.ok(
      html.includes(
        'href="https://app.example.com/review-ask/stop?user=u1&amp;sig=d-e_f"',
      ),
    );
    assert.ok(html.includes('&lt;b&gt;Trustpilot&lt;/b&gt;'));
    assert.ok(!html.includes('<b>Trustpilot</b>'));
  });

  it('is in the plain-text part too, with both links written out', () => {
    const { text } = renderEmail(env, 'Subject', asked());
    assert.match(
      text,
      /How is PostQueen working for you\?\n.+\nReview us on Trustpilot: https:\/\/app\.example\.com\/review-ask\/review\?user=u1&sig=a-b_c\nDon’t ask me again: https:\/\/app\.example\.com\/review-ask\/stop\?user=u1&sig=d-e_f\n/,
    );
  });

  it('has dark colours like every other block', () => {
    const { html } = renderEmail(env, 'Subject', asked());
    const title = html.indexOf('How is PostQueen');
    const block = html.slice(
      html.lastIndexOf('class="pq-sunken"', title),
      html.indexOf('Questions? Reply to this email'),
    );
    for (const cls of [
      'pq-sunken',
      'pq-ink',
      'pq-text',
      'pq-link',
      'pq-muted',
    ]) {
      assert.ok(block.includes(`class="${cls}"`), cls);
    }
  });
});
