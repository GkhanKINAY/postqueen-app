import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { afterEach, before, beforeEach, describe, it } from 'node:test';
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
// value is still in the address.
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
// Whether GET /user/identities says the account has a password.
let hasPassword: boolean;
beforeEach(() => {
  posts = [];
  replaced = [];
  signOutAnswer = { status: 201, body: { signedOut: true } };
  hasPassword = true;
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
        hasPassword,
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

// Where the address bar is, as Settings leaves it.
const address = () => window.location.pathname + window.location.search;

// A test that fails stops before its own unmount: what it left mounted is
// taken down here, so the next test starts from an empty page.
const mounted: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const unmount of mounted.splice(0)) {
    await unmount();
  }
});
const unmounter = (root: { unmount: () => void }, container: Element) => {
  let done = false;
  const unmount = async () => {
    if (done) {
      return;
    }
    done = true;
    await act(async () => root.unmount());
    container.remove();
  };
  mounted.push(unmount);
  return unmount;
};

const mount = async (query: string) => {
  window.history.replaceState(null, '', `/settings?${query}`);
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
  const unmount = unmounter(root, container);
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
    unmount,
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
    // off the address, without a navigation (see the Settings route below)
    assert.equal(address(), '/settings?tab=account');
    assert.deepEqual(replaced, []);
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
    assert.equal(address(), '/settings?tab=account');
    assert.deepEqual(replaced, []);
    await page.unmount();
  });

  it('keeps the tab picked while the token was being answered', async () => {
    const answered = g.fetch;
    let answer: () => void = () => {};
    g.fetch = (url: string, options: any = {}) =>
      url === '/user/email/confirm'
        ? new Promise((resolve) => {
            answer = () => resolve(answered(url, options));
          })
        : answered(url, options);
    const page = await mount(query);
    // as Settings writes a tab change: Next's own state handed back
    window.history.replaceState(
      window.history.state,
      '',
      '/settings?tab=teams&confirmEmail=t1',
    );
    answer();
    await flush();
    assert.equal(confirmed().length, 1);
    assert.equal(address(), '/settings?tab=teams');
    await page.unmount();
  });

  it('leaves the address alone when the answer comes after Settings was closed', async () => {
    const answered = g.fetch;
    let answer: () => void = () => {};
    g.fetch = (url: string, options: any = {}) =>
      url === '/user/email/confirm'
        ? new Promise((resolve) => {
            answer = () => resolve(answered(url, options));
          })
        : answered(url, options);
    const page = await mount(query);
    // closed, and the calendar opened, before the token was answered
    window.history.pushState(null, '', '/launches?display=week');
    answer();
    await flush();
    assert.equal(confirmed().length, 1);
    assert.equal(address(), '/launches?display=week');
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

// The Settings route as Next runs it. /settings is a page and also the
// intercepted `@modal/(.)settings`: a navigation to it while it is open is
// intercepted, and a second Settings opens over the first one with the
// address it was given. A link opened from an email loads the page.
describe('A link from an email, in the Settings route', () => {
  let SettingsPage: any;
  let PathnameContext: any;
  let Variables: any;
  let User: any;
  let Router: any;
  let Search: any;

  before(() => {
    // Loaded as ModalManagerInner is above, so the route, the account tab,
    // the contexts and the dialogs share one copy of each module.
    const require = createRequire(import.meta.url);
    // some of the other tabs' imports read decorator metadata
    require('reflect-metadata');
    ({ SettingsPage } = require(
      '@gitroom/frontend/components/layout/settings.component'
    ));
    ({ VariableContextComponent: Variables } = require(
      '@gitroom/react/helpers/variable.context'
    ));
    ({ UserContext: User } = require(
      '@gitroom/frontend/components/layout/user.context'
    ));
    ({ AppRouterContext: Router } = require(
      'next/dist/shared/lib/app-router-context.shared-runtime.js'
    ));
    ({ SearchParamsContext: Search, PathnameContext } = require(
      'next/dist/shared/lib/hooks-client-context.shared-runtime.js'
    ));
  });

  let went: { back: number; push: string[] };
  beforeEach(() => {
    went = { back: 0, push: [] };
    delete (window as any).navigation;
  });

  const mountRoute = async (query: string) => {
    // The tab the link opened in had an entry before it (a blank page).
    window.history.replaceState(null, '', '/blank');
    window.history.pushState(null, '', `/settings?${query}`);
    const Route = () => {
      // The address `@modal/(.)settings` was navigated to, if it was.
      const [intercepted, setIntercepted] = React.useState<string | null>(
        null,
      );
      const router = React.useMemo(
        () => ({
          replace: (href: string) => {
            replaced.push(href);
            window.history.replaceState(null, '', href);
            setIntercepted(href);
          },
          push: (href: string) => {
            went.push.push(href);
          },
          back: () => {
            went.back += 1;
          },
          prefetch: () => {},
          refresh: () => {},
          forward: () => {},
        }),
        [],
      );
      return React.createElement(
        Router.Provider,
        { value: router },
        React.createElement(
          PathnameContext.Provider,
          { value: '/settings' },
          React.createElement(
            Search.Provider,
            { value: new URLSearchParams(window.location.search) },
            React.createElement(SettingsPage, { mode: 'page' }),
          ),
          intercepted &&
            React.createElement(
              Search.Provider,
              { value: new URL(intercepted, window.location.href).searchParams },
              React.createElement(SettingsPage, { mode: 'intercept' }),
            ),
        ),
      );
    };
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    const unmount = unmounter(root, container);
    await act(async () =>
      root.render(
        React.createElement(
          Variables,
          { isGeneral: true },
          React.createElement(
            User.Provider,
            {
              value: {
                id: 'u1',
                orgId: 'o1',
                name: 'Jane Doe',
                role: 'ADMIN',
                tier: { current: 'PRO' },
              },
            },
            React.createElement(Route),
            React.createElement(ModalManagerInner),
            React.createElement(Toaster),
          ),
        ),
      ),
    );
    await flush();
    await flush();
    // Each Settings portals its own scrim; the last one is on top, and it
    // is the one a person sees and clicks.
    const overlays = () =>
      Array.from(document.querySelectorAll('[data-settings-scrim]'));
    const top = () => overlays().pop() as HTMLElement;
    return {
      overlays,
      type: async (placeholder: string, value: string) => {
        const input = top()?.querySelector(
          `input[placeholder="${placeholder}"]`,
        ) as HTMLInputElement | null;
        assert.ok(input, `no "${placeholder}" field in the open Settings`);
        await act(async () => {
          Object.getOwnPropertyDescriptor(
            window.HTMLInputElement.prototype,
            'value',
          )!.set!.call(input, value);
          input!.dispatchEvent(new window.Event('input', { bubbles: true }));
        });
      },
      click: async (label: string) => {
        const button = Array.from(top().querySelectorAll('button')).find(
          (b) =>
            b.textContent?.trim() === label ||
            b.getAttribute('aria-label') === label,
        );
        assert.ok(button, `no "${label}" button in the open Settings`);
        await act(async () => button!.click());
        await flush();
      },
      unmount,
    };
  };

  it('sets the password with the token of the link, in the one Settings it opens', async () => {
    hasPassword = false;
    const route = await mountRoute('tab=account&setPassword=tok1');
    assert.equal(route.overlays().length, 1);
    // the token leaves the address, so a reload does not reopen the form
    assert.equal(address(), '/settings?tab=account');
    assert.deepEqual(replaced, []);

    await route.type('New password', 'a new password');
    await route.type('Repeat password', 'a new password');
    await route.click('Save');
    const saved = posts.filter((post) => post.url === '/user/password');
    assert.equal(saved.length, 1);
    assert.equal(saved[0].body.token, 'tok1');
    assert.equal(saved[0].body.password, 'a new password');
    await route.unmount();
  });

  for (const [what, query, url] of [
    ['confirming a new email', 'tab=account&confirmEmail=t1', '/user/email/confirm'],
    [
      'connecting a sign-in account',
      'tab=account&code=c1&state=link-s1&provider=GOOGLE',
      '/auth/oauth/GOOGLE/exists',
    ],
  ]) {
    it(`opens one Settings after ${what}`, async () => {
      const route = await mountRoute(query);
      assert.equal(posts.filter((post) => post.url === url).length, 1);
      assert.equal(route.overlays().length, 1);
      assert.equal(address(), '/settings?tab=account');
      assert.deepEqual(replaced, []);
      await route.unmount();
    });
  }

  it('closes to the calendar when the entry before it is not PostQueen', async () => {
    // The Navigation API lists this site's entries only: the blank page
    // before this one is not among them.
    (window as any).navigation = { canGoBack: false };
    const route = await mountRoute('tab=account&setPassword=tok1');
    assert.ok(window.history.length > 1);
    await route.click('Close');
    assert.deepEqual(went, { back: 0, push: ['/launches'] });
    await route.unmount();
  });

  it("goes back when the entry before it is PostQueen's", async () => {
    (window as any).navigation = { canGoBack: true };
    const route = await mountRoute('tab=account');
    await route.click('Close');
    assert.deepEqual(went, { back: 1, push: [] });
    await route.unmount();
  });

  it('keeps going back by the history length where there is no Navigation API', async () => {
    const route = await mountRoute('tab=account');
    assert.ok(window.history.length > 1);
    await route.click('Close');
    assert.deepEqual(went, { back: 1, push: [] });
    await route.unmount();
  });
});
