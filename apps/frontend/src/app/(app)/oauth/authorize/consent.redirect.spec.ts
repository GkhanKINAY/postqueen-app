import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { consentRedirect } from './consent.redirect.ts';

// What an OAuth app saved before the server checked its redirect could still
// send back as the place to go
const scripts = [
  'javascript:1/alert(document.domain)//',
  'javascript:alert(1)',
  'data:text/html,<script>alert(1)</script>',
  'vbscript:msgbox(1)',
];

describe('the consent screen', () => {
  it('never navigates to a script', () => {
    for (const url of scripts) {
      assert.equal(consentRedirect(url), null, url);
    }
    assert.equal(consentRedirect(undefined), null);
    assert.equal(consentRedirect('not a url'), null);
  });

  it("follows the client's callback, a web or an app address", () => {
    for (const url of [
      'https://client.example/callback?code=c&state=s',
      'http://127.0.0.1:33418/callback?code=c',
      'cursor://anysphere.cursor-mcp/oauth/callback?code=c',
    ]) {
      assert.equal(consentRedirect(url), url);
    }
  });
});
