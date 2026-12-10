import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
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
});

const flush = () =>
  act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 10));
  });

let posts: { url: string; body: any }[];
let replaced: string[];
beforeEach(() => {
  posts = [];
  replaced = [];
  g.fetch = async (url: string, options: any = {}) => {
    if (options.method === 'POST') {
      posts.push({ url, body: JSON.parse(options.body) });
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
    unmount: () => act(async () => root.unmount()),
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
