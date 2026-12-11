import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { before, beforeEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';
import * as React from 'react';

const account = readFileSync(
  fileURLToPath(new URL('./user.account.component.tsx', import.meta.url)),
  'utf8'
);
const del = readFileSync(
  fileURLToPath(new URL('./delete-account.component.tsx', import.meta.url)),
  'utf8'
);

describe('Account settings layout', () => {
  it('keeps the name as display text until the pencil opens an editor', () => {
    assert.match(account, /data-pq="account-name"/);
    assert.match(account, /setNameOpen\(true\)/);
    assert.match(account, /aria-label=\{t\('edit'/);
    assert.match(account, /disabled=\{!nameDirty\}/);
    assert.doesNotMatch(
      account,
      /label className="mt-\[12px\] flex flex-col gap-\[5px\]"/
    );
  });

  it('keeps email and password collapsed behind Change until opened', () => {
    assert.match(account, /!emailOpen && \(/);
    assert.match(account, /!passwordOpen && \(/);
    assert.match(account, /send_confirmation/);
  });

  it('shows the user ID to Farcaster, Wallet and single sign-on accounts only', () => {
    assert.match(
      account,
      /const SIGN_INS_WITHOUT_EMAIL = \['FARCASTER', 'WALLET', 'GENERIC'\];/
    );
    assert.match(account, /SIGN_INS_WITHOUT_EMAIL\.includes\(\s*user\?\.providerName \|\| ''\s*\)/);
    const row = account.slice(account.indexOf('{signsInWithoutEmail && ('));
    assert.match(row, /^\{signsInWithoutEmail && \(\s*<div\s+data-pq="account-user-id"/);
    assert.match(row, /t\('user_id', 'User ID'\)/);
    assert.match(row, /\{user\?\.id\}/);
    // The email row is still there for everyone.
    assert.match(account, /\{user\?\.email\}/);
  });
});

describe('Delete account confirm', () => {
  it('starts as a danger button and only then asks for email and password', () => {
    assert.match(del, /data-pq="account-delete"/);
    assert.match(del, /const \[open, setOpen\] = useState\(false\)/);
    assert.match(del, /!open \?/);
    assert.match(del, /delete_account_warning/);
    assert.match(del, /role="alert"/);
    assert.match(del, /yes_delete_my_account/);
    assert.match(del, /\/user\/delete-account/);
    assert.match(del, /bg-pqBtnSimple/);
    assert.match(del, /hover:shadow-\[inset_0_0_0_999px_var\(--hover\)\]/);
    assert.doesNotMatch(
      del,
      /w-\[110px\] shrink-0 rounded-\[10px\] bg-transparent/,
    );
  });
});

// Account settings as a browser runs them: the page is opened with the
// one-time value a link or a sign-in hands it, and renders again while that
// value is still in the address (router.replace has not landed yet).
const dom = new JSDOM('<!doctype html><html><body></body></html>', {
  url: 'https://app.postqueen.ai/settings?tab=account',
  pretendToBeVisual: true,
});
const g = globalThis as any;
g.window = dom.window;
g.document = dom.window.document;
g.sessionStorage = dom.window.sessionStorage;
g.localStorage = dom.window.localStorage;
g.IS_REACT_ACT_ENVIRONMENT = true;
// The components render through the classic JSX transform here, which looks
// React up as a global.
g.React = React;

let act: typeof import('react').act;
let createRoot: typeof import('react-dom/client').createRoot;
let VariableContextComponent: any;
let UserContext: any;
let AppRouterContext: any;
let SearchParamsContext: any;
let UserAccountComponent: any;
let ModalManagerInner: any;
let Toaster: any;

// SWR decides once, when it loads, that it runs in a browser: everything is
// loaded after the page above exists.
before(async () => {
  ({ act } = await import('react'));
  ({ createRoot } = await import('react-dom/client'));
  ({ VariableContextComponent } =
    await import('@gitroom/react/helpers/variable.context'));
  ({ UserContext } =
    await import('@gitroom/frontend/components/layout/user.context'));
  ({ AppRouterContext } =
    await import('next/dist/shared/lib/app-router-context.shared-runtime.js'));
  ({ SearchParamsContext } =
    await import('next/dist/shared/lib/hooks-client-context.shared-runtime.js'));
  ({ UserAccountComponent } = await import('./user.account.component.tsx'));
  // As in invite.notice.spec.ts: the instances delete.dialog and the toaster
  // open in. An import from here loads a second copy of a module, with a
  // store of its own.
  const require = createRequire(import.meta.url);
  ({ ModalManagerInner } = require(
    '@gitroom/frontend/components/layout/new-modal'
  ));
  ({ Toaster } = require('@gitroom/react/toaster/toaster'));
});

const flush = () =>
  act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 10));
  });

let posts: { url: string; body: any }[];
let replaced: string[];
// What POST /user/logout-all answers.
let signOutAnswer: { status: number; body: unknown };
beforeEach(() => {
  posts = [];
  replaced = [];
  signOutAnswer = { status: 201, body: { signedOut: true } };
  g.fetch = async (url: string, options: any = {}) => {
    if (options.method === 'POST') {
      posts.push({ url, body: options.body ? JSON.parse(options.body) : null });
      if (url === '/user/logout-all') {
        return new Response(JSON.stringify(signOutAnswer.body), {
          status: signOutAnswer.status,
        });
      }
      return new Response('{}', { status: 200 });
    }
    return new Response(
      JSON.stringify({
        email: 'jane@example.com',
        name: 'Jane Doe',
        hasPassword: true,
        canUnlink: true,
        providers: [],
      }),
      { status: 200 },
    );
  };
});

// A router object of its own on every render: useRouter() hands the
// component a new one whenever the app router changes, which reruns its
// effects.
const router = () => ({
  replace: (href: string) => {
    replaced.push(href);
  },
  push: () => {},
  prefetch: () => {},
  refresh: () => {},
  back: () => {},
  forward: () => {},
});

const mount = async (query: string) => {
  const tree = (search: string) =>
    React.createElement(
      VariableContextComponent,
      { isGeneral: true },
      React.createElement(
        UserContext.Provider,
        { value: { id: 'u1', orgId: 'o1', name: 'Jane Doe' } },
        React.createElement(
          AppRouterContext.Provider,
          { value: router() },
          React.createElement(
            SearchParamsContext.Provider,
            { value: new URLSearchParams(search) },
            React.createElement(UserAccountComponent),
            React.createElement(ModalManagerInner),
            React.createElement(Toaster),
          ),
        ),
      ),
    );
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => root.render(tree(query)));
  await flush();
  return {
    rerender: async (search: string) => {
      await act(async () => root.render(tree(search)));
      await flush();
    },
    // The last button with this label: the dialog's, once one is open.
    click: async (label: string) => {
      const button = Array.from(document.querySelectorAll('button'))
        .filter((b) => b.textContent === label)
        .pop();
      assert.ok(button, `no "${label}" button`);
      await act(async () => button!.click());
      await flush();
    },
    buttons: (label: string) =>
      Array.from(document.querySelectorAll('button')).filter(
        (b) => b.textContent === label,
      ).length,
    text: () => document.body.textContent || '',
    unmount: async () => {
      await act(async () => root.unmount());
      container.remove();
    },
  };
};

describe('Connecting a sign-in account', () => {
  const linked = () =>
    posts.filter((post) => post.url === '/auth/oauth/GOOGLE/exists');
  const first = 'tab=account&code=c1&state=link-s1&provider=GOOGLE';
  const second = 'tab=account&code=c2&state=link-s2&provider=GOOGLE';

  it('sends the code once when the page renders again before it leaves the address', async () => {
    const page = await mount(first);
    await page.rerender(first);
    await page.rerender(first);
    assert.equal(linked().length, 1);
    assert.equal(linked()[0].body.code, 'c1');
    assert.equal(linked()[0].body.state, 'link-s1');
    assert.deepEqual(replaced, ['/settings?tab=account']);
    await page.unmount();
  });

  it('still sends a new code that comes back later', async () => {
    const page = await mount(first);
    await page.rerender(second);
    await page.rerender(second);
    assert.deepEqual(
      linked().map((post) => post.body.code),
      ['c1', 'c2'],
    );
    await page.unmount();
  });
});

describe('Confirming a new email', () => {
  const confirmed = () =>
    posts.filter((post) => post.url === '/user/email/confirm');
  const query = 'tab=account&confirmEmail=t1';

  it('sends the token once when the page renders again before it leaves the address', async () => {
    const page = await mount(query);
    await page.rerender(query);
    await page.rerender(query);
    assert.equal(confirmed().length, 1);
    assert.deepEqual(confirmed()[0].body, { token: 't1' });
    assert.deepEqual(replaced, ['/settings?tab=account']);
    await page.unmount();
  });
});

describe('Signing out of all devices', () => {
  const signedOut = () =>
    posts.filter((post) => post.url === '/user/logout-all');

  it('asks first, then ends the other sessions and says so', async () => {
    const page = await mount('tab=account');
    assert.match(page.text(), /Sign out of all devices/);
    assert.match(page.text(), /You stay signed in here\./);
    // what it does not end, and where to end it
    const card = document.querySelector('[data-pq="account-sign-out-all"]');
    assert.match(
      card?.textContent || '',
      /You stay signed in here\. Apps you connected and API keys keep working: revoke apps under Approved Apps, rotate the key under API Keys\./,
    );

    await page.click('Sign out');
    assert.match(
      page.text(),
      /Sign out on every other browser and device\? You stay signed in here\./,
    );
    // nothing is sent before the answer
    assert.deepEqual(signedOut(), []);
    // the row's button and the dialog's
    assert.equal(page.buttons('Sign out'), 2);

    await page.click('Sign out');
    assert.equal(signedOut().length, 1);
    assert.equal(signedOut()[0].body, null);
    assert.match(
      page.text(),
      /Signed out on every other browser and device\./,
    );
    // the dialog closed, and the page did not move
    assert.equal(page.buttons('Sign out'), 1);
    assert.deepEqual(replaced, []);
    await page.unmount();
  });

  it('sends nothing when the question is cancelled', async () => {
    const page = await mount('tab=account');
    await page.click('Sign out');
    await page.click('No, cancel!');
    assert.deepEqual(signedOut(), []);
    assert.doesNotMatch(page.text(), /Signed out on every other/);
    await page.unmount();
  });

  it("says why when it is refused, in the server's words", async () => {
    signOutAnswer = {
      status: 429,
      body: { message: 'Too many requests, please try again later' },
    };
    const page = await mount('tab=account');
    await page.click('Sign out');
    await page.click('Sign out');
    assert.equal(signedOut().length, 1);
    assert.match(page.text(), /Too many requests, please try again later/);
    assert.doesNotMatch(page.text(), /Signed out on every other/);
    await page.unmount();
  });
});
