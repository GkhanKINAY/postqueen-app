import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { STEPS, TOUR_COPY } from './tour.steps.ts';

const overlay = readFileSync(
  fileURLToPath(new URL('./tour.tsx', import.meta.url)),
  'utf8',
);

describe('product tour Connect steps', () => {
  it('walks calendar, Connect hub, then publishing channels', () => {
    assert.deepEqual(
      STEPS.map((s) => s.key),
      [
        'cal-grid',
        'posts-panel',
        'connect-pq',
        'connect-creds',
        'connect-featured',
        'nav-channels',
        'platform-grid',
      ]
    );
  });

  it('opens the hub on All for the key strip and Featured, after Connect on the calendar', () => {
    const connect = STEPS.find((s) => s.key === 'connect-pq');
    assert.ok(connect);
    assert.equal(connect.path, '__calendar__');
    for (const key of ['connect-creds', 'connect-featured']) {
      const step = STEPS.find((s) => s.key === key);
      assert.ok(step, key);
      assert.match(step.path, /\/connections\?nav=all/);
    }
  });

  it('has copy for every step, with no dashes, and splits assistant from channel', () => {
    for (const step of STEPS) {
      const copy = TOUR_COPY[step.key];
      assert.ok(copy, `missing TOUR_COPY.${step.key}`);
      assert.doesNotMatch(
        `${copy.title} ${copy.text}`,
        /[—–]| - /,
        `${step.key} copy has a dash`
      );
    }
    assert.match(TOUR_COPY['connect-pq'].text, /Channels/);
    assert.match(TOUR_COPY['connect-pq'].title, /not a channel/i);
    assert.match(TOUR_COPY['connect-featured'].text, /featured/i);
    assert.doesNotMatch(TOUR_COPY['connect-featured'].text, /left rail/);
    assert.match(TOUR_COPY['connect-creds'].text, /API key|MCP URL/i);
    assert.match(TOUR_COPY['nav-channels'].text, /not an assistant/);
    assert.ok(!TOUR_COPY['connections-page']);
    assert.doesNotMatch(
      TOUR_COPY['connect-featured'].text,
      /every other MCP client/
    );
  });

  it('shows once per organisation and uses a 44px Next on phones', () => {
    assert.match(overlay, /seenKey/);
    assert.match(overlay, /STORAGE_KEY}:\$\{orgId\}/);
    assert.match(overlay, /if \(!orgId\) return/);
    assert.match(overlay, /isMobileTour\(vw\)/);
    assert.match(overlay, /min-h-\[44px\]/);
  });

  // InviteJoin asks about an invite link (`?join=`) on the first page after
  // a sign-up, where the tour also starts: started first, the tour moved the
  // page, took the link off the address and covered the question.
  it('waits while an invite link is being asked about', () => {
    const start = overlay.slice(overlay.indexOf('if (urlStarted.current) return;'));
    const waits = start.indexOf("if (query.get('join')) return;");
    assert.ok(waits > 0);
    // before anything is latched, cleared or started
    for (const later of [
      'urlStarted.current = true;',
      'clearTourPending();',
      'start();',
    ]) {
      assert.ok(waits < start.indexOf(later), later);
    }
  });
});
