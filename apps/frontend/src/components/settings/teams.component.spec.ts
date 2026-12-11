import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { afterEach, before, beforeEach, describe, it } from 'node:test';
import { JSDOM } from 'jsdom';
import * as React from 'react';

// Settings → Teams as a browser runs it: the roster is read, a member is
// removed or given another role, and the question that follows is answered in
// the decision dialog, rendered here by the modal manager the app mounts.
const dom = new JSDOM('<!doctype html><html><body></body></html>', {
  url: 'https://app.postqueen.ai/settings?tab=teams',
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
let SWRConfig: any;
let useSWR: any;
let TeamsComponent: any;
let ModalManagerInner: any;
let Toaster: any;

// As in connect-panel.spec.ts: loaded once the page exists, so SWR runs as in
// a browser, and all from one copy of each module, so the dialogs and toasts
// the component opens are the ones the manager here renders.
before(async () => {
  ({ act } = await import('react'));
  ({ createRoot } = await import('react-dom/client'));
  const require = createRequire(import.meta.url);
  // the invite form's DTO reads decorator metadata
  require('reflect-metadata');
  ({ TeamsComponent } = require(
    '@gitroom/frontend/components/settings/teams.component'
  ));
  ({ VariableContextComponent } = require(
    '@gitroom/react/helpers/variable.context'
  ));
  ({ UserContext } = require(
    '@gitroom/frontend/components/layout/user.context'
  ));
  ({ SWRConfig, default: useSWR } = require('swr'));
  ({ ModalManagerInner } = require(
    '@gitroom/frontend/components/layout/new-modal'
  ));
  ({ Toaster } = require('@gitroom/react/toaster/toaster'));
});

const flush = () =>
  act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 10));
  });

const OLD_KEY = 'pq_0123456789abcdefghijklmnopqrstuv';
const NEW_KEY = 'pq_zyxwvutsrqponmlkjihgfedcba987654';

type Row = { id: string; role: string; user: { id: string; email: string } };
const member = (id: string, role: string, email: string): Row => ({
  id: `r-${id}`,
  role,
  user: { id, email },
});

// What the server holds, and what it answers. Each test starts from this.
let roster: Row[];
let apiKey: string;
// Overrides for one test: a status, or the role DELETE answers with.
let rotateStatus: number;
let deleteStatus: number;
let patchStatus: number;
let deletedRole: string | undefined;
let calls: { method: string; url: string; body: any }[];
beforeEach(() => {
  roster = [
    member('me', 'SUPERADMIN', 'owner@example.com'),
    member('u-admin', 'ADMIN', 'ada@example.com'),
    member('u-user', 'USER', 'bo@example.com'),
  ];
  apiKey = OLD_KEY;
  rotateStatus = 201;
  deleteStatus = 200;
  patchStatus = 200;
  deletedRole = undefined;
  calls = [];
  g.fetch = async (url: string, options: any = {}) => {
    const method = options.method || 'GET';
    const path = String(url);
    calls.push({
      method,
      url: path,
      body: options.body ? JSON.parse(options.body) : null,
    });
    const json = (body: unknown, status = 200) =>
      new Response(JSON.stringify(body), { status });
    if (path.endsWith('/user/self')) {
      return json({ id: 'me', orgId: 'o1', role: 'SUPERADMIN', publicApi: apiKey });
    }
    if (path.endsWith('/user/api-key/rotate')) {
      if (rotateStatus < 300) {
        apiKey = NEW_KEY;
      }
      return json({ id: 'o1' }, rotateStatus);
    }
    if (path.endsWith('/settings/team') && method === 'GET') {
      return json({ users: roster });
    }
    if (method === 'DELETE') {
      if (deleteStatus >= 300) {
        return json({ message: 'Refused' }, deleteStatus);
      }
      // The removed membership row, as the repository's delete returns it.
      const id = path.split('/').pop();
      const row = roster.find((r) => r.user.id === id)!;
      return json({
        userId: id,
        organizationId: 'o1',
        role: deletedRole ?? row.role,
      });
    }
    if (method === 'PATCH') {
      return patchStatus >= 300
        ? json({ message: 'Refused' }, patchStatus)
        : json({ emailFailed: false });
    }
    return json({});
  };
});

// UserContext fed from GET /user/self, as the app layout feeds it, so a
// rotation that refreshes `/user/self` shows up in the key card.
const Self = ({ children }: { children: React.ReactNode }) => {
  const { data } = useSWR('/user/self', async (url: string) =>
    (await fetch(url)).json()
  );
  return data
    ? React.createElement(UserContext.Provider, { value: data }, children)
    : null;
};

// A test that fails stops before its own unmount: what it left mounted is
// taken down here, so the next test starts from an empty page.
const mounted: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const unmount of mounted.splice(0)) {
    await unmount();
  }
});

// The modal manager's own close button, on the top dialog.
const closeTop = async () => {
  const button = Array.from(
    document.querySelectorAll('button[aria-label="Close"]')
  ).pop() as HTMLButtonElement | undefined;
  if (!button) {
    return false;
  }
  await act(async () => button.click());
  await flush();
  return true;
};

const mount = async () => {
  // A cache of its own for each page, as a fresh page load has.
  const cache = new Map();
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  let done = false;
  const unmount = async () => {
    if (done) {
      return;
    }
    done = true;
    // The dialogs live in one store for the whole file: none is left open
    // for the next page.
    while (await closeTop()) {
      /* the next one */
    }
    await act(async () => root.unmount());
    container.remove();
  };
  mounted.push(unmount);
  await act(async () =>
    root.render(
      React.createElement(
        SWRConfig,
        { value: { provider: () => cache } },
        React.createElement(
          VariableContextComponent,
          { isGeneral: true },
          React.createElement(
            Self,
            null,
            React.createElement(TeamsComponent),
            React.createElement(ModalManagerInner),
            React.createElement(Toaster)
          )
        )
      )
    )
  );
  await flush();
  // The member's row: the innermost element that holds both their address
  // and the row's controls.
  const row = (email: string) => {
    const at = Array.from(container.querySelectorAll('div'))
      .filter(
        (d) =>
          d.querySelector('select, button') &&
          Array.from(d.children).some((c) => c.textContent?.includes(email))
      )
      .pop();
    assert.ok(at, `no row for ${email}`);
    return at!;
  };
  const press = async (button: Element | null | undefined, what: string) => {
    assert.ok(button, `no ${what}`);
    await act(async () => (button as HTMLButtonElement).click());
    await flush();
  };
  return {
    remove: (email: string) =>
      press(
        row(email).querySelector('button[aria-label="Remove"]'),
        `Remove on ${email}`
      ),
    // A button of the row itself, by its label (Transfer, Leave).
    rowButton: (email: string, label: string) =>
      press(
        Array.from(row(email).querySelectorAll('button')).find(
          (b) => b.textContent === label
        ),
        `${label} on ${email}`
      ),
    setRole: async (email: string, role: 'USER' | 'ADMIN') => {
      const select = row(email).querySelector('select') as HTMLSelectElement;
      assert.ok(select, `no role picker on ${email}`);
      await act(async () => {
        select.value = role;
        select.dispatchEvent(new window.Event('change', { bubbles: true }));
      });
      await flush();
    },
    // The last button with this label: the dialog's, once one is open.
    click: (label: string) =>
      press(
        Array.from(document.querySelectorAll('button'))
          .filter((b) => b.textContent === label)
          .pop(),
        `"${label}" button`
      ),
    close: async () => assert.ok(await closeTop(), 'no Close button'),
    text: () => document.body.textContent || '',
    unmount,
  };
};

const rotations = () =>
  calls.filter((c) => c.url.endsWith('/user/api-key/rotate'));
const sent = (method: string, path: string) =>
  calls.some((c) => c.method === method && c.url.endsWith(path));
const ASK = /Rotate the workspace API key\?/;

describe('Removing someone who could read the API key', () => {
  it('asks to rotate after an admin is removed, and Not now leaves the key', async () => {
    const page = await mount();
    await page.remove('ada@example.com');
    // the existing confirm comes first, and nothing is asked before it
    assert.doesNotMatch(page.text(), ASK);
    await page.click('Yes, delete it!');
    assert.ok(sent('DELETE', '/settings/team/u-admin'));
    assert.match(page.text(), ASK);
    assert.match(
      page.text(),
      /stops this workspace's n8n, Zapier, MCP and script connections that use the key until you update them/
    );
    await page.click('Not now');
    assert.doesNotMatch(page.text(), ASK);
    assert.equal(rotations().length, 0);
    await page.unmount();
  });

  it('asks after another Super Admin is removed', async () => {
    roster.push(member('u-sam', 'SUPERADMIN', 'sam@example.com'));
    const page = await mount();
    await page.remove('sam@example.com');
    await page.click('Yes, delete it!');
    assert.ok(sent('DELETE', '/settings/team/u-sam'));
    assert.match(page.text(), ASK);
    await page.unmount();
  });

  it('does not ask after a User is removed', async () => {
    const page = await mount();
    await page.remove('bo@example.com');
    await page.click('Yes, delete it!');
    assert.ok(sent('DELETE', '/settings/team/u-user'));
    assert.doesNotMatch(page.text(), ASK);
    await page.unmount();
  });

  it('asks on the role the server removed them with, not an older roster', async () => {
    // made an admin in another tab after this roster was read
    deletedRole = 'ADMIN';
    const page = await mount();
    await page.remove('bo@example.com');
    await page.click('Yes, delete it!');
    assert.match(page.text(), ASK);
    await page.unmount();
  });

  it('does not ask when the removal was cancelled', async () => {
    const page = await mount();
    await page.remove('ada@example.com');
    await page.click('No, cancel!');
    assert.ok(!calls.some((c) => c.method === 'DELETE'));
    assert.doesNotMatch(page.text(), ASK);
    await page.unmount();
  });

  it('does not ask when the server refuses the removal', async () => {
    deleteStatus = 403;
    const page = await mount();
    await page.remove('ada@example.com');
    await page.click('Yes, delete it!');
    assert.match(page.text(), /Refused/);
    assert.doesNotMatch(page.text(), ASK);
    await page.unmount();
  });

  it('does not ask when you leave, or when you hand over the Super Admin role', async () => {
    roster.push(member('u-sam', 'SUPERADMIN', 'sam@example.com'));
    const page = await mount();
    await page.rowButton('ada@example.com', 'Transfer');
    await page.click('Transfer');
    assert.ok(sent('POST', '/settings/team/transfer'));
    assert.doesNotMatch(page.text(), ASK);
    await page.rowButton('owner@example.com', 'Leave');
    await page.click('Leave');
    assert.ok(sent('POST', '/settings/team/leave'));
    assert.doesNotMatch(page.text(), ASK);
    await page.unmount();
  });
});

describe('Changing the role of someone who could read the API key', () => {
  it('asks after an admin is made a User, and Rotate now shows the new key in the key card', async () => {
    const page = await mount();
    await page.setRole('ada@example.com', 'USER');
    assert.ok(
      calls.some(
        (c) =>
          c.method === 'PATCH' &&
          c.url.endsWith('/settings/team/u-admin') &&
          c.body?.role === 'USER'
      )
    );
    assert.match(page.text(), ASK);
    await page.click('Rotate now');
    assert.equal(rotations().length, 1);
    assert.equal(rotations()[0].method, 'POST');
    assert.doesNotMatch(page.text(), ASK);
    assert.match(page.text(), /API Key rotated successfully/);
    // the card Settings → API Keys shows, holding the key /user/self now
    // answers: masked, with Reveal and Copy
    assert.match(page.text(), /API Keys/);
    assert.match(page.text(), new RegExp(`•+${NEW_KEY.slice(-5)}`));
    assert.ok(!page.text().includes(OLD_KEY.slice(-5)));
    await page.click('Reveal');
    assert.ok(page.text().includes(NEW_KEY));
    await page.close();
    assert.ok(!page.text().includes('Reveal'));
    await page.unmount();
  });

  it('does not ask after a User is made an admin', async () => {
    const page = await mount();
    await page.setRole('bo@example.com', 'ADMIN');
    assert.ok(sent('PATCH', '/settings/team/u-user'));
    assert.doesNotMatch(page.text(), ASK);
    await page.unmount();
  });

  it('does not ask when the server refuses the role change', async () => {
    patchStatus = 400;
    const page = await mount();
    await page.setRole('ada@example.com', 'USER');
    assert.match(page.text(), /Refused/);
    assert.doesNotMatch(page.text(), ASK);
    await page.unmount();
  });

  it('says so and shows no key card when the rotation is refused', async () => {
    rotateStatus = 403;
    const page = await mount();
    await page.setRole('ada@example.com', 'USER');
    await page.click('Rotate now');
    assert.equal(rotations().length, 1);
    assert.match(page.text(), /Could not rotate the API key/);
    assert.ok(!page.text().includes('Reveal'));
    await page.unmount();
  });
});
