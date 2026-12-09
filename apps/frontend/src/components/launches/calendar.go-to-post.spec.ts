import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

const calendar = readFileSync(
  fileURLToPath(new URL('./calendar.tsx', import.meta.url)),
  'utf8',
);
const panel = readFileSync(
  fileURLToPath(new URL('./posts.panel.tsx', import.meta.url)),
  'utf8',
);
const analytics = readFileSync(
  fileURLToPath(
    new URL('../platform-analytics/analytics-post-menu.tsx', import.meta.url),
  ),
  'utf8',
);

describe('Go to post on published calendar cards', () => {
  it('opens the current release URL in a tab severed from this one', () => {
    assert.match(calendar, /t\('go_to_post', 'Go to post'\)/);
    // the tab opens in the click, before the request, so popup blockers allow it
    assert.match(calendar, /const tab = window\.open\('', '_blank'\)/);
    assert.match(calendar, /tab\.opener = null/);
    assert.match(calendar, /fetch\(`\/posts\/\$\{postId\}\/release-url`\)/);
    assert.match(calendar, /\.split\(','\)\[0\]/);
    // only web links, and no referrer sent to the platform
    assert.match(calendar, /\/\^https\?:\\\/\\\/\/i\.test\(url\)/);
    assert.match(calendar, /link\.rel = 'noreferrer noopener'/);
    assert.match(analytics, /window\.open\(post\.releaseURL, '_blank'/);
    assert.match(calendar, /data-pq="go-to-post"/);
    assert.match(calendar, /if \(!releaseURL\) return null/);
  });

  it('is on day, week, list cards, their action sheets, and the posts panel', () => {
    // Day, week, and list icon rows, plus the two touch sheets that replace them.
    assert.equal((calendar.match(/<GoToLivePostButton/g) || []).length, 5);
    assert.match(panel, /<GoToLivePostButton/);
    assert.match(calendar, /<Preview /);
  });
});

describe('which cards offer Go to post and Statistics, as upstream decides', () => {
  const goTo = calendar.slice(
    calendar.indexOf('export const goToPostURL'),
    calendar.indexOf('export const postStatisticsAction')
  );
  const stats = calendar.slice(
    calendar.indexOf('export const postStatisticsAction'),
    calendar.indexOf('export const GoToLivePostButton')
  );

  it('opens the post only once it went out (or failed after) and does not repeat', () => {
    assert.match(
      goTo,
      /\(post\.state === 'PUBLISHED' \|\| post\.state === 'ERROR'\) && !post\.intervalInDays\s*\? post\.releaseURL\s*: null/
    );
    // every button and sheet row reads the rule, none the raw link
    assert.doesNotMatch(calendar, /releaseURL=\{post\.releaseURL\}/);
    assert.doesNotMatch(panel, /releaseURL=\{post\.releaseURL\}/);
    assert.equal((calendar.match(/releaseURL=\{goToPostURL\(post\)\}/g) || []).length, 5);
    assert.equal((panel.match(/releaseURL=\{goToPostURL\(post\)\}/g) || []).length, 2);
  });

  it('offers Statistics on every published post, even when the window is empty', () => {
    assert.match(stats, /!post\.releaseId \|\|/);
    assert.match(stats, /\(post\.state !== 'PUBLISHED' && post\.state !== 'ERROR'\)/);
    assert.match(stats, /post\.integration\.providerIdentifier === 'x' && options\.disableXAnalytics/);
    assert.match(stats, /post\.releaseId === 'missing'\s*\? options\.missingRelease\s*: options\.statistics/);
    // no longer hidden for a network without post statistics and no shortener
    assert.doesNotMatch(calendar, /noStatistics/);
    assert.doesNotMatch(calendar, /postStatistics === false/);
  });

  it('is on day and week cards, month chips and list rows, and their sheets', () => {
    assert.equal((calendar.match(/postStatisticsAction\(post, \{/g) || []).length, 2);
    assert.match(calendar, /const CalendarItem: FC/);
    const item = calendar.slice(
      calendar.indexOf('const CalendarItem: FC'),
      calendar.indexOf('export const ListItem: FC')
    );
    const month = item.slice(
      item.indexOf("if (props.display === 'month')"),
      item.indexOf("if (props.display === 'day')")
    );
    assert.match(month, /\{onStatistics && \(\s*<PostCardActions/);
    // on touch the actions button sits in the row after the state label, so
    // the text gives way and "Published" is not cut
    assert.match(month, /triggerClassName="relative z-\[5\] shrink-0"/);
    assert.match(month, /const touchActions = !!onStatistics && \(!canHover \|\| touch\);/);
    assert.match(month, /touchActions \? 'gap-\[3px\] pe-\[1px\]' : 'gap-\[5px\] pe-\[6px\]'/);
    // room for it in a tablet's ~100 px cell: the avatar alone, no preview
    assert.equal((month.match(/touchActions && 'hidden'/g) || []).length, 2);
    assert.match(month, /className=\{touchActions \? 'hidden' : undefined\}/);
    assert.ok(
      month.indexOf("t('published', 'Published')") <
        month.indexOf('<PostCardActions')
    );
    // month, day and week hover icons
    assert.equal((item.match(/onClick=\{onStatistics\}/g) || []).length, 3);
    assert.match(item, /onStatistics\(\);\s*\}\}\s*>\s*\{t\('post_statistics', 'Post Statistics'\)\}/);
  });
});
