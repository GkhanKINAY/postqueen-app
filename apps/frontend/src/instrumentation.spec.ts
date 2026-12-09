import assert from 'node:assert/strict';
import { after, describe, it } from 'node:test';
import * as Sentry from '@sentry/nextjs';
import { initializeSentryBasic } from '../../../libraries/react-shared-libraries/src/sentry/initialize.sentry.next.basic.ts';
import { onRequestError } from './instrumentation.ts';

// What onRequestError hands to Sentry, read from an in-process transport: the
// Next.js server's own init with its scrub, and nothing on the network.

const envelopes: any[] = [];
const events = () =>
  envelopes.flatMap(([, items]) =>
    items.filter(([header]: any) => header.type === 'event').map(([, event]: any) => event)
  );

// Built at run time: an event's stack frames carry the source lines around
// the throw, so a value written out here would show up in them.
const planted = (name: string) => `planted-${name}-${2 * 21}`;

const failedRender = () =>
  onRequestError(
    new Error('render failed'),
    {
      path: `/launches?code=${planted('code')}`,
      method: 'GET',
      headers: {
        cookie: `auth=${planted('session')}`,
        authorization: `Bearer ${planted('key')}`,
        'x-forwarded-for': planted('address'),
        'user-agent': 'spec',
      },
    },
    { routerKind: 'App Router', routePath: '/launches', routeType: 'render' } as any
  );

const DSN = 'http://key@127.0.0.1:9/1';
const previous = process.env.NEXT_PUBLIC_SENTRY_DSN;
after(() => {
  if (previous === undefined) {
    delete process.env.NEXT_PUBLIC_SENTRY_DSN;
  } else {
    process.env.NEXT_PUBLIC_SENTRY_DSN = previous;
  }
});

describe('onRequestError', () => {
  it('reports nothing without a DSN', async () => {
    delete process.env.NEXT_PUBLIC_SENTRY_DSN;

    await failedRender();

    assert.deepEqual(envelopes, []);
  });

  it('reports a server error, without the session, key or address it came with', async () => {
    process.env.NEXT_PUBLIC_SENTRY_DSN = DSN;
    initializeSentryBasic('test', DSN, {
      transport: () => ({
        send: async (envelope: unknown) => {
          envelopes.push(envelope);
          return {};
        },
        flush: async () => true,
      }),
    });

    await failedRender();
    await Sentry.flush(2000);

    const [event] = events();
    assert.equal(event?.exception?.values?.[0]?.value, 'render failed');
    assert.equal(event.contexts?.nextjs?.router_path, '/launches');
    const headers = Object.keys(event.request?.headers || {}).map((h) => h.toLowerCase());
    assert.ok(headers.includes('user-agent'));
    for (const secret of ['cookie', 'authorization', 'x-forwarded-for']) {
      assert.ok(!headers.includes(secret), secret);
    }
    const sent = JSON.stringify(event);
    for (const name of ['session', 'key', 'address', 'code']) {
      assert.ok(!sent.includes(planted(name)), name);
    }
  });
});
