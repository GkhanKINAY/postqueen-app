import assert from 'node:assert/strict';
import { before, describe, it } from 'node:test';
import { JSDOM } from 'jsdom';
import * as React from 'react';

// Approved Apps as a browser renders it, set up as in
// settings/user.account.component.spec.ts.
const dom = new JSDOM('<!doctype html><html><body></body></html>', {
  url: 'https://app.postqueen.ai/settings?tab=approved_apps',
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
let ApprovedAppsComponent: any;

// SWR decides once, when it loads, that it runs in a browser: everything is
// loaded after the page above exists.
before(async () => {
  ({ act } = await import('react'));
  ({ createRoot } = await import('react-dom/client'));
  ({ VariableContextComponent } =
    await import('@gitroom/react/helpers/variable.context'));
  ({ ApprovedAppsComponent } = await import('./approved-apps.component.tsx'));
});

// GET /user/approved-apps as the repository selects it
const approval = (id: string, workspace: string) => ({
  id,
  createdAt: '2026-12-01T10:00:00.000Z',
  oauthApp: { name: 'Claude', description: null, picture: null },
  organization: { name: workspace },
});

describe('Approved Apps', () => {
  // An approval is per workspace: the same app approved in two of them was
  // two identical rows
  it('names the workspace of each approval', async () => {
    g.fetch = async () =>
      new Response(
        JSON.stringify([
          approval('auth-1', 'Acme'),
          approval('auth-2', 'Side project'),
        ]),
        { status: 200 }
      );
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    await act(async () =>
      root.render(
        React.createElement(
          VariableContextComponent,
          { isGeneral: true },
          React.createElement(ApprovedAppsComponent)
        )
      )
    );
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
    });

    const text = container.textContent || '';
    assert.match(text, /Workspace: Acme/);
    assert.match(text, /Workspace: Side project/);
    await act(async () => root.unmount());
  });
});
