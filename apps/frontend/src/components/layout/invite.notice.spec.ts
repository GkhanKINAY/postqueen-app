import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { before, beforeEach, describe, it } from 'node:test';
import { JSDOM } from 'jsdom';
import * as React from 'react';

// The join question as a browser runs it: the page opens with `?join=` (the
// proxy hands a link on as that), the preview is read, and the question is
// answered in the decision dialog, rendered here by the modal manager the
// app mounts.
const dom = new JSDOM('<!doctype html><html><body></body></html>', {
  url: 'https://app.postqueen.ai/analytics?tour=true&join=tok-1',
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
let AppRouterContext: any;
let SearchParamsContext: any;
let ModalManagerInner: any;
let SWRConfig: any;
let InviteJoin: any;

// SWR decides once, when it loads, that it runs in a browser: everything is
// loaded after the page above exists.
before(async () => {
  ({ act } = await import('react'));
  ({ createRoot } = await import('react-dom/client'));
  ({ AppRouterContext } =
    await import('next/dist/shared/lib/app-router-context.shared-runtime.js'));
  ({ SearchParamsContext } =
    await import('next/dist/shared/lib/hooks-client-context.shared-runtime.js'));
  ({ SWRConfig } = await import('swr'));
  ({ InviteJoin } = await import('./invite.notice.tsx'));
  // The instance delete.dialog opens its dialogs in: an import from here
  // loads a second copy of the module, with a store of its own.
  ({ ModalManagerInner } = createRequire(import.meta.url)(
    '@gitroom/frontend/components/layout/new-modal'
  ));
});

const flush = () =>
  act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 10));
  });

let posts: { url: string; body: any }[];
let replaced: string[];
let preview: { status: number; body: unknown };
let release: () => void;
beforeEach(() => {
  posts = [];
  replaced = [];
  preview = { status: 200, body: { organization: 'Acme Studio', inviter: 'Ana' } };
  release = () => {};
  dom.reconfigure({
    url: 'https://app.postqueen.ai/analytics?tour=true&join=tok-1',
  });
  g.fetch = async (url: string, options: any = {}) => {
    posts.push({ url, body: options.body ? JSON.parse(options.body) : null });
    if (String(url).endsWith('/user/invite-preview')) {
      // held until the test lets it through, as a slow answer is
      await new Promise<void>((resolve) => (release = resolve));
      return new Response(JSON.stringify(preview.body), {
        status: preview.status,
      });
    }
    if (String(url).endsWith('/user/join-org')) {
      return new Response(JSON.stringify({ id: 'org-invited' }), {
        status: 200,
      });
    }
    return new Response('{}', { status: 200 });
  };
});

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

const mount = async (search: string) => {
  // A cache of its own for each page, as a fresh page load has.
  const cache = new Map();
  const tree = (query: string) =>
    React.createElement(
      SWRConfig,
      { value: { provider: () => cache } },
      React.createElement(
        AppRouterContext.Provider,
        { value: router() },
        React.createElement(
          SearchParamsContext.Provider,
          { value: new URLSearchParams(query) },
          React.createElement(ModalManagerInner),
          React.createElement(InviteJoin)
        )
      )
    );
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => root.render(tree(search)));
  await flush();
  return {
    rerender: async (query: string) => {
      await act(async () => root.render(tree(query)));
      await flush();
    },
    answer: async () => {
      release();
      await flush();
    },
    click: async (label: string) => {
      const button = Array.from(document.querySelectorAll('button')).find(
        (b) => b.textContent === label
      );
      assert.ok(button, `no "${label}" button`);
      await act(async () => button!.click());
      await flush();
    },
    text: () => document.body.textContent || '',
    unmount: async () => {
      await act(async () => root.unmount());
      container.remove();
    },
  };
};

const urls = () => posts.map((post) => post.url.replace(/^.*(\/user\/)/, '$1'));

describe('The join question', () => {
  it('waits for the preview, then names the workspace and who invited', async () => {
    const page = await mount('tour=true&join=tok-1');
    // nothing is asked before the preview answers
    assert.doesNotMatch(page.text(), /Join/);
    await page.answer();
    assert.match(page.text(), /Join Acme Studio\?/);
    assert.match(
      page.text(),
      /Ana invited you to the Acme Studio workspace on PostQueen/
    );
    await page.click('Join');
    assert.deepEqual(urls(), [
      '/user/invite-preview',
      '/user/join-org',
      '/user/change-org',
    ]);
    assert.deepEqual(posts[1].body, { org: 'tok-1' });
    // the workspace opens with a full load, whose referrer is this address:
    // the link left it before
    assert.equal(window.location.search, '?tour=true');
    await page.unmount();
  });

  it('is still asked when the address moves on while the preview loads', async () => {
    const page = await mount('tour=true&join=tok-1');
    // the page moved to another address before the answer came
    dom.reconfigure({ url: 'https://app.postqueen.ai/launches?display=week' });
    await page.rerender('display=week');
    await page.answer();
    assert.match(page.text(), /Join Acme Studio\?/);
    await page.click('Cancel');
    // the address as it is now, which the link had already left
    assert.deepEqual(replaced, ['/launches?display=week']);
    assert.deepEqual(urls(), ['/user/invite-preview']);
    await page.unmount();
  });

  it('takes only the link off the address when the question is answered', async () => {
    const page = await mount('tour=true&join=tok-1');
    await page.answer();
    await page.click('Cancel');
    assert.deepEqual(replaced, ['/analytics?tour=true']);
    await page.unmount();
  });

  it('does not ask about a link the join would refuse, and says why', async () => {
    preview = { status: 200, body: { reason: 'used' } };
    const page = await mount('tour=true&join=tok-1');
    await page.answer();
    assert.doesNotMatch(page.text(), /Join/);
    assert.deepEqual(replaced, ['/analytics?tour=true&invite=used']);
    assert.deepEqual(urls(), ['/user/invite-preview']);
    await page.unmount();
  });

  it('asks without the names when the preview does not answer', async () => {
    preview = { status: 500, body: {} };
    const page = await mount('tour=true&join=tok-1');
    await page.answer();
    assert.match(page.text(), /Join this workspace\?/);
    await page.click('Cancel');
    await page.unmount();
  });
});
