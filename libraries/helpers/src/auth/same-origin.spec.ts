import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { isSameFrontendOrigin, isSessionWriteAllowed } from './same-origin.ts';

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
