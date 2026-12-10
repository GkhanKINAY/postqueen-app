import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  isAppRedirectTarget,
  isForeignCrossSiteRequest,
  isSameFrontendOrigin,
  isSessionWriteAllowed,
  localToolOrigins,
  requestOriginOf,
} from './same-origin.ts';

const FRONTEND = 'https://app.postqueen.ai';

describe('isSameFrontendOrigin', () => {
  it('accepts a matching Origin', () => {
    assert.equal(
      isSameFrontendOrigin({ origin: 'https://app.postqueen.ai' }, FRONTEND),
      true
    );
  });

  it('accepts a matching Referer when Origin is absent', () => {
    assert.equal(
      isSameFrontendOrigin(
        { referer: 'https://app.postqueen.ai/settings?tab=account' },
        FRONTEND
      ),
      true
    );
  });

  it('rejects a cross-site Origin', () => {
    assert.equal(
      isSameFrontendOrigin({ origin: 'https://evil.example' }, FRONTEND),
      false
    );
  });

  it('rejects when neither Origin nor Referer is present', () => {
    assert.equal(isSameFrontendOrigin({}, FRONTEND), false);
  });

  it('rejects when FRONTEND_URL is missing', () => {
    assert.equal(
      isSameFrontendOrigin({ origin: 'https://app.postqueen.ai' }, ''),
      false
    );
  });
});

describe('isSessionWriteAllowed', () => {
  const session = { auth: 'jwt' };

  it('refuses a change signed in by the cookie from another site', () => {
    for (const method of ['POST', 'PUT', 'PATCH', 'DELETE', 'post']) {
      assert.equal(
        isSessionWriteAllowed(
          {
            method,
            cookies: session,
            headers: { origin: 'https://evil.example' },
          },
          FRONTEND
        ),
        false,
        method
      );
    }
  });

  it('reads the Origin before the Referer', () => {
    assert.equal(
      isSessionWriteAllowed(
        {
          method: 'POST',
          cookies: session,
          headers: {
            origin: 'https://evil.example',
            referer: 'https://app.postqueen.ai/settings',
          },
        },
        FRONTEND
      ),
      false
    );
  });

  it('refuses a subdomain or another scheme of the app', () => {
    for (const origin of [
      'https://evil.app.postqueen.ai',
      'http://app.postqueen.ai',
      'https://app.postqueen.ai.evil.example',
    ]) {
      assert.equal(
        isSessionWriteAllowed(
          { method: 'POST', cookies: session, headers: { origin } },
          FRONTEND
        ),
        false,
        origin
      );
    }
  });

  it('lets the app post, upload and delete', () => {
    for (const method of ['POST', 'PUT', 'DELETE']) {
      assert.equal(
        isSessionWriteAllowed(
          {
            method,
            cookies: session,
            headers: { origin: 'https://app.postqueen.ai' },
          },
          FRONTEND
        ),
        true,
        method
      );
    }
  });

  it('leaves reads alone', () => {
    for (const method of ['GET', 'HEAD', 'OPTIONS', undefined]) {
      assert.equal(
        isSessionWriteAllowed(
          {
            method,
            cookies: session,
            headers: { origin: 'https://evil.example' },
          },
          FRONTEND
        ),
        true,
        String(method)
      );
    }
  });

  it('leaves alone a request without the session cookie', () => {
    assert.equal(
      isSessionWriteAllowed(
        {
          method: 'POST',
          cookies: {},
          headers: { origin: 'https://evil.example' },
        },
        FRONTEND
      ),
      true
    );
    assert.equal(
      isSessionWriteAllowed({ method: 'POST', headers: {} }, FRONTEND),
      true
    );
  });

  it('leaves alone a request that carries the auth header and no Origin', () => {
    assert.equal(
      isSessionWriteAllowed(
        { method: 'POST', cookies: session, headers: { auth: 'jwt' } },
        FRONTEND
      ),
      true
    );
  });

  it('holds a page that adds the auth header to the Origin test', () => {
    // CORS lets a few origins besides the app send the header
    assert.equal(
      isSessionWriteAllowed(
        {
          method: 'POST',
          cookies: session,
          headers: { auth: 'jwt', origin: 'http://localhost:6274' },
        },
        FRONTEND
      ),
      false
    );
    assert.equal(
      isSessionWriteAllowed(
        {
          method: 'POST',
          cookies: session,
          headers: { auth: 'jwt', origin: 'https://app.postqueen.ai' },
        },
        FRONTEND
      ),
      true
    );
  });

  it('refuses everything when FRONTEND_URL is missing', () => {
    assert.equal(
      isSessionWriteAllowed(
        {
          method: 'POST',
          cookies: session,
          headers: { origin: 'https://app.postqueen.ai' },
        },
        ''
      ),
      false
    );
  });
});

describe('requestOriginOf', () => {
  it('names the origin only, never a path or a query', () => {
    assert.equal(
      requestOriginOf({ referer: 'https://evil.example/a?token=secret' }),
      'https://evil.example'
    );
    assert.equal(
      requestOriginOf({
        origin: 'https://app.postqueen.ai',
        referer: 'https://other.example/',
      }),
      'https://app.postqueen.ai'
    );
  });

  it('says when there is none or it cannot be read', () => {
    assert.equal(requestOriginOf({}), 'none');
    assert.equal(requestOriginOf({ origin: 'not a url' }), 'unreadable');
  });
});

describe('localToolOrigins', () => {
  it('allows the MCP Inspector for a local install', () => {
    for (const url of ['http://localhost:4200', 'http://127.0.0.1:4007']) {
      assert.deepEqual(localToolOrigins(url), ['http://localhost:6274'], url);
    }
  });

  it('allows nothing for any other install', () => {
    for (const url of [
      'https://app.postqueen.ai',
      'https://localhost.example.com',
      '',
      undefined,
    ]) {
      assert.deepEqual(localToolOrigins(url as any), [], String(url));
    }
  });
});

describe('isForeignCrossSiteRequest', () => {
  it('is a page on another site, by the browser\'s own word', () => {
    assert.equal(
      isForeignCrossSiteRequest({ 'sec-fetch-site': 'cross-site' }, FRONTEND),
      true
    );
    assert.equal(
      isForeignCrossSiteRequest(
        {
          'sec-fetch-site': 'cross-site',
          referer: 'https://evil.example/page',
        },
        FRONTEND
      ),
      true
    );
  });

  it('is not the app itself, on the same site or calling an API on another one', () => {
    for (const site of ['same-origin', 'same-site', 'none', undefined]) {
      assert.equal(
        isForeignCrossSiteRequest({ 'sec-fetch-site': site }, FRONTEND),
        false,
        String(site)
      );
    }
    assert.equal(
      isForeignCrossSiteRequest(
        { 'sec-fetch-site': 'cross-site', origin: FRONTEND },
        FRONTEND
      ),
      false
    );
  });
});

describe('isAppRedirectTarget', () => {
  it('takes a page of this app, as a path or an address', () => {
    for (const url of [
      '/channels',
      '/launches?added=x',
      'https://app.postqueen.ai/settings',
    ]) {
      assert.equal(isAppRedirectTarget(url, FRONTEND), true, url);
    }
  });

  it("takes the mobile app's deep link", () => {
    assert.equal(isAppRedirectTarget('postqueen://integrations', FRONTEND), true);
  });

  it('refuses every other address', () => {
    for (const url of [
      'https://evil.example/x',
      '//evil.example/x',
      '/\\evil.example/x',
      'https://app.postqueen.ai.evil.example/',
      'http://app.postqueen.ai/x',
      'javascript:alert(1)',
      'data:text/html,x',
      'otherapp://integrations',
      '',
      undefined,
      ['/channels'],
    ]) {
      assert.equal(isAppRedirectTarget(url, FRONTEND), false, String(url));
    }
  });

  it('refuses pages and scripts alike without a usable FRONTEND_URL', () => {
    for (const frontend of [undefined, '', 'app.postqueen.ai']) {
      assert.equal(isAppRedirectTarget('/channels', frontend), false);
      assert.equal(isAppRedirectTarget('javascript:alert(1)', frontend), false);
    }
  });
});
