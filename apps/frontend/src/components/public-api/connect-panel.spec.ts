import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { afterEach, before, beforeEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';
import * as React from 'react';

const read = (name: string) =>
  readFileSync(fileURLToPath(new URL(`./${name}`, import.meta.url)), 'utf8');

const detail = read('connect-detail.tsx');
const hub = read('connect-hub.tsx');
const panel = read('connect-panel.tsx');
const ui = read('connect-ui.tsx');

describe('Connect panel item page', () => {
  it('splits an item page into Setup, Tips and fixes, and All ways to connect', () => {
    assert.match(detail, /data-pq="conn-detail-tabs"/);
    assert.match(detail, /data-pq=\{`conn-tab-\$\{tab\.id\}`\}/);
    assert.match(detail, /role="tablist"/);
    assert.match(detail, /t\('conn_tab_setup', 'Setup'\)/);
    assert.match(detail, /t\('conn_tab_tips', 'Tips and fixes'\)/);
    assert.match(detail, /t\('conn_tab_ways', 'All ways to connect'\)/);
    assert.match(detail, /data-pq="conn-pane-setup"/);
    assert.match(detail, /data-pq="conn-pane-tips"/);
    assert.match(detail, /data-pq="conn-pane-ways"/);
    assert.match(detail, /shown === 'setup'/);
    assert.match(detail, /shown === 'tips'/);
    assert.match(detail, /shown === 'ways'/);
  });

  it('puts the key and the text to copy inside the step that needs them', () => {
    assert.match(detail, /step\.inline === 'key' && <KeyRow/);
    assert.match(detail, /<CommandRow/);
    assert.match(detail, /<CodePanel/);
    assert.match(detail, /step\.inline === 'ask'/);
  });

  it('shows no method badge: a card says how you connect in words', () => {
    for (const source of [detail, hub, panel]) {
      assert.doesNotMatch(source, /METHOD_STYLE|item\.method\b/);
    }
    assert.match(hub, /<WayLine way=\{item\.way\}/);
  });

  it('keeps code left to right and copies the real key behind the mask', () => {
    assert.match(ui, /dir="ltr"/);
    assert.match(ui, /onClick=\{\(\) => copyValue\(code\)\}/);
    assert.match(ui, /maskIn\(code, apiKey\)/);
  });

  it('only offers email support where the workspace has an address', () => {
    assert.match(detail, /!!supportEmail && \(/);
    assert.match(detail, /mailto:\$\{supportEmail\}/);
  });

  it('keeps the tour anchors on the featured cards and the key button', () => {
    assert.match(hub, /data-tour="connect-featured"/);
    assert.match(hub, /data-conn-card="1"/);
    assert.match(panel, /data-tour="connect-creds"/);
  });
});

// Closing Connections as a browser runs it: the overlay opened on a hard
// /connections load, in a tab with an entry of another site before it (a new
// tab page, a provider's consent page).
const dom = new JSDOM('<!doctype html><html><body></body></html>', {
  url: 'https://app.postqueen.ai/connections',
  pretendToBeVisual: true,
});
const g = globalThis as any;
g.window = dom.window;
g.document = dom.window.document;
g.sessionStorage = dom.window.sessionStorage;
g.localStorage = dom.window.localStorage;
g.IS_REACT_ACT_ENVIRONMENT = true;
g.React = React;

describe('Closing Connections', () => {
  let act: typeof import('react').act;
  let createRoot: typeof import('react-dom/client').createRoot;
  let ConnectPage: any;
  let ConnectPanel: any;
  let Variables: any;
  let User: any;
  let Router: any;
  let Search: any;
  let Pathname: any;

  // As in user.account.component.spec.ts: loaded once the page exists, so
  // SWR runs as in a browser, and all from one copy of each module.
  before(async () => {
    ({ act } = await import('react'));
    ({ createRoot } = await import('react-dom/client'));
    const require = createRequire(import.meta.url);
    // some of the panel's imports read decorator metadata
    require('reflect-metadata');
    ({ ConnectPage, ConnectPanel } = require(
      '@gitroom/frontend/components/public-api/connect-panel'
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
    ({ SearchParamsContext: Search, PathnameContext: Pathname } = require(
      'next/dist/shared/lib/hooks-client-context.shared-runtime.js'
    ));
  });

  let went: { back: number; push: string[] };
  let unmount: (() => Promise<void>) | undefined;
  beforeEach(() => {
    went = { back: 0, push: [] };
    delete (window as any).navigation;
    g.fetch = async () => new Response('[]', { status: 200 });
    // the entry before this one is another site's
    window.history.replaceState(null, '', '/blank');
    window.history.pushState(null, '', '/connections');
  });
  afterEach(async () => {
    await unmount?.();
    unmount = undefined;
  });

  const mount = async (element: any) => {
    const router = {
      back: () => {
        went.back += 1;
      },
      push: (href: string) => {
        went.push.push(href);
      },
      replace: () => {},
      prefetch: () => {},
      refresh: () => {},
      forward: () => {},
    };
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    await act(async () =>
      root.render(
        React.createElement(
          Variables,
          { isGeneral: true, backendUrl: 'https://app.postqueen.ai/api' },
          React.createElement(
            User.Provider,
            { value: { id: 'u1', orgId: 'o1', role: 'ADMIN' } },
            React.createElement(
              Router.Provider,
              { value: router },
              React.createElement(
                Pathname.Provider,
                { value: '/connections' },
                React.createElement(
                  Search.Provider,
                  { value: new URLSearchParams() },
                  element,
                ),
              ),
            ),
          ),
        ),
      ),
    );
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
    unmount = async () => {
      await act(async () => root.unmount());
      container.remove();
    };
  };

  const close = async () => {
    const button = Array.from(document.querySelectorAll('button')).find(
      (b) => b.getAttribute('aria-label') === 'Close',
    );
    assert.ok(button, 'no Close button');
    await act(async () => button!.click());
  };

  for (const [what, element] of [
    ['the overlay', () => React.createElement(ConnectPage, { mode: 'page' })],
    ['the panel on its own', () => React.createElement(ConnectPanel)],
  ] as const) {
    it(`closes ${what} to the calendar when the entry before it is not PostQueen`, async () => {
      (window as any).navigation = { canGoBack: false };
      await mount(element());
      assert.ok(window.history.length > 1);
      await close();
      assert.deepEqual(went, { back: 0, push: ['/launches'] });
    });

    it(`closes ${what} back when the entry before it is PostQueen's`, async () => {
      (window as any).navigation = { canGoBack: true };
      await mount(element());
      await close();
      assert.deepEqual(went, { back: 1, push: [] });
    });

    it(`closes ${what} back by the history length where there is no Navigation API`, async () => {
      await mount(element());
      await close();
      assert.deepEqual(went, { back: 1, push: [] });
    });
  }
});
