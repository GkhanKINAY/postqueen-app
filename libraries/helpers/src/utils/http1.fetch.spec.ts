import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import http2 from 'node:http2';
import type { Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';

// Which protocol fetch speaks to a local TLS server that offers both HTTP/2
// and HTTP/1.1: first as Node leaves it, then after keepFetchOnHttp1. The
// helper is imported only after the first request, because loading undici
// can already change the answer.

const major = Number(process.versions.node.split('.')[0]);
const hasOpenssl = (() => {
  try {
    execFileSync('openssl', ['version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
})();

const read = (rel: string) =>
  readFileSync(new URL(rel, import.meta.url), 'utf8');

let server: http2.Http2SecureServer;
let url: string;
let dir: string;
const open = new Set<{ destroy: () => void }>();
const previousTls = process.env.NODE_TLS_REJECT_UNAUTHORIZED;

before(async () => {
  if (!hasOpenssl) {
    return;
  }
  dir = mkdtempSync(join(tmpdir(), 'http1-fetch-'));
  const key = join(dir, 'key.pem');
  const cert = join(dir, 'cert.pem');
  execFileSync(
    'openssl',
    ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', key, '-out', cert, '-days', '1', '-subj', '/CN=localhost'],
    { stdio: 'ignore' }
  );
  server = http2.createSecureServer(
    { key: readFileSync(key), cert: readFileSync(cert), allowHTTP1: true },
    (req, res) => res.end(req.httpVersion)
  );
  server.on('session', (session) => open.add(session));
  server.on('secureConnection', (socket: Socket) => open.add(socket));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  url = `https://localhost:${(server.address() as { port: number }).port}/`;
  // The certificate was made a moment ago, for this server only.
  process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';
});

after(async () => {
  if (previousTls === undefined) {
    delete process.env.NODE_TLS_REJECT_UNAUTHORIZED;
  } else {
    process.env.NODE_TLS_REJECT_UNAUTHORIZED = previousTls;
  }
  if (!server) {
    return;
  }
  for (const each of open) {
    each.destroy();
  }
  await new Promise((resolve) => server.close(resolve));
  rmSync(dir, { recursive: true, force: true });
});

const protocol = async () => (await fetch(url)).text();

describe(
  'keepFetchOnHttp1',
  { skip: !hasOpenssl && 'needs openssl to make a certificate' },
  () => {
    it(
      'is needed: left alone, Node 26 fetch takes the HTTP/2 the server offers',
      { skip: major < 26 && 'fetch speaks HTTP/2 from Node 26 on' },
      async () => {
        assert.equal(await protocol(), '2.0');
      }
    );

    it('keeps fetch on HTTP/1.1', async () => {
      const { keepFetchOnHttp1 } = await import('./http1.fetch.ts');
      keepFetchOnHttp1();
      assert.equal(await protocol(), '1.1');
    });
  }
);

describe('every server calls it before anything fetches', () => {
  it('backend and orchestrator, right after Sentry', () => {
    for (const app of ['backend', 'orchestrator']) {
      const main = read(`../../../../apps/${app}/src/main.ts`);
      const at = main.indexOf('keepFetchOnHttp1();');
      assert.ok(at > 0, `${app} main.ts calls keepFetchOnHttp1`);
      assert.ok(
        at < main.indexOf("from '@nestjs/core'"),
        `${app} calls it before Nest loads`
      );
    }
  });

  it('the frontend server, in the Node.js runtime, with or without Sentry', () => {
    const register = read('../../../../apps/frontend/src/instrumentation.ts');
    const at = register.indexOf('keepFetchOnHttp1();');
    assert.ok(at > register.indexOf("NEXT_RUNTIME === 'nodejs'"));
    assert.ok(at < register.indexOf('!process.env.NEXT_PUBLIC_SENTRY_DSN'));
  });
});
