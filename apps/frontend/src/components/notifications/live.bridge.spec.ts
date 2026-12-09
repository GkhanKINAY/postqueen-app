import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

const source = readFileSync(
  fileURLToPath(new URL('./live.bridge.tsx', import.meta.url)),
  'utf8',
);
const bell = readFileSync(
  fileURLToPath(new URL('./notification.component.tsx', import.meta.url)),
  'utf8',
);
const layout = readFileSync(
  fileURLToPath(
    new URL('../new-layout/layout.component.tsx', import.meta.url),
  ),
  'utf8',
);

describe('NotificationsLiveBridge', () => {
  it('is pushed to over server-sent events, and polls nothing', () => {
    assert.match(source, /new EventSource\(`\$\{backendUrl\}\/notifications\/stream`/);
    assert.match(source, /withCredentials: true/);
    assert.match(source, /addEventListener\('notification'/);
    assert.doesNotMatch(source, /refreshInterval|POLL_MS|setInterval/);
    assert.doesNotMatch(source, /useSWR/);
  });

  it('marks nothing read: opening the bell does that', () => {
    assert.doesNotMatch(source, /\/notifications\/read/);
    assert.doesNotMatch(bell, /\/notifications\/read/);
  });

  it('tries again with a growing wait, and keeps no stream for a background tab', () => {
    assert.match(source, /RETRY_FIRST_MS \* 2 \*\* failures/);
    assert.match(source, /Math\.min\(RETRY_MAX_MS/);
    assert.match(source, /HIDDEN_KEEP_MS/);
    assert.match(source, /visibilitychange/);
    // one stream per tab: a second connect while one is open does nothing,
    // and neither does a retry in a tab left in the background
    assert.match(source, /if \(stopped \|\| backgrounded \|\| source\) \{\s*return;/);
    assert.match(source, /backgrounded = true;\s*clearTimeout\(retryTimer\);\s*close\(\);/);
  });

  it('opens no stream outside the signed-in app', () => {
    assert.match(layout, /<NotificationsLiveBridge \/>/);
    // sign-in and sign-up, the extension's pages, the /provider/ pages
    const elsewhere = [
      '(app)/auth/layout.tsx',
      '(extension)/layout.tsx',
      '(provider)/layout.tsx',
    ].map((file) =>
      readFileSync(
        fileURLToPath(new URL(`../../app/${file}`, import.meta.url)),
        'utf8',
      ),
    );
    for (const file of elsewhere) {
      assert.doesNotMatch(file, /NotificationsLiveBridge/);
    }
  });

  it('classifies the toast and puts the link on a translated button, not in the text', () => {
    assert.match(source, /splitNotificationContent\(stripped, notification\.link\)/);
    assert.match(source, /kind === 'success'/);
    assert.match(source, /href: split\.url/);
    assert.match(source, /actionLabel\(split\.action/);
    assert.match(source, /showToast\(split\.text/);
    assert.doesNotMatch(source, /'View post'/);
  });

  it('shows the toast only in a tab somebody can see, and lights the dot either way', () => {
    assert.match(source, /liveEmitter\.emit\('notification', notification\)/);
    assert.match(source, /document\.visibilityState !== 'visible'/);
    assert.match(bell, /useLiveNotificationListener\(/);
    assert.match(bell, /total: \(current\?\.total \|\| 0\) \+ 1/);
  });
});
