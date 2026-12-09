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
    // the one interval is the silence watchdog, which asks the server nothing
    assert.doesNotMatch(source, /refreshInterval|POLL_MS|useSWR|fetch\(/);
    assert.equal((source.match(/setInterval\(/g) || []).length, 1);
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
    assert.match(source, /backgrounded = true;\s*byeAt = 0;\s*clearTimeout\(retryTimer\);\s*close\(\);/);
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
    // the stored content as it is, as the bell reads it, so a link inside its
    // HTML still gives the toast its button
    assert.match(
      source,
      /splitNotificationContent\(\s*String\(notification\.content \|\| ''\),\s*notification\.link\s*\)/
    );
    assert.doesNotMatch(source, /replace\(\/<\[\^>\]\+>\/g/);
    assert.match(source, /kind === 'success'/);
    assert.match(source, /href: split\.url/);
    assert.match(source, /actionLabel\(split\.action/);
    assert.match(source, /showToast\(split\.text/);
    assert.doesNotMatch(source, /'View post'/);
  });

  it('opens a page of the app in this tab and a post on the network in a new one', () => {
    assert.match(
      source,
      /split\.url && !split\.external\s*\? \{ navigate: \(href: string\) => routerRef\.current\.push\(href\) \}/
    );
  });

  it('pings, says bye and asks to read again, and opens a new stream when one goes silent', () => {
    assert.match(source, /addEventListener\('ping', heard\)/);
    assert.match(source, /addEventListener\('resync', \(\) => \{\s*heard\(\);\s*liveEmitter\.emit\('resync'\);/);
    // the minute is up: the next stream opens at once, not after a failure's wait
    assert.match(source, /addEventListener\('bye', \(\) => \{[\s\S]*?failures = 0;\s*byeAt = Date\.now\(\);\s*retry\(Math\.random\(\) \* 500\);/);
    assert.match(source, /const SILENT_MS = 60_000;/);
    // a reopen right after the server's bye re-reads nothing; one after an
    // error, a back-off or a hidden tab does
    assert.match(source, /byeAt = Date\.now\(\);\s*retry\(Math\.random\(\) \* 500\);/);
    assert.match(source, /const quietReopen = !!byeAt && openedAt - byeAt < QUIET_REOPEN_MS;/);
    assert.match(source, /if \(connectedOnce && !quietReopen\) \{\s*liveEmitter\.emit\('resync'\);/);
    // cleared on open, on an error and when a hidden tab lets its stream go
    assert.equal((source.match(/(?<!let )byeAt = 0;/g) || []).length, 3);
    assert.match(source, /Date\.now\(\) - heardAt > SILENT_MS/);
    assert.match(source, /clearInterval\(watchdog\)/);
  });

  it('shows the toast only in a tab somebody can see, for a fresh notice, and lights the dot either way', () => {
    assert.match(source, /liveEmitter\.emit\('notification', notification\)/);
    // late is the server's word: no comparison with the browser's clock
    assert.match(source, /document\.visibilityState !== 'visible' \|\| notification\.late/);
    assert.doesNotMatch(source, /STALE_MS|notification\.createdAt\)\.getTime\(\)/);
    assert.match(bell, /useLiveNotificationListener\(/);
    assert.match(bell, /total: \(current\?\.total \|\| 0\) \+ 1/);
  });
});
