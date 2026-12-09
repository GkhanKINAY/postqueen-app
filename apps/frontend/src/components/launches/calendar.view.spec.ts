import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

const read = (path: string) =>
  readFileSync(fileURLToPath(new URL(path, import.meta.url)), 'utf8');

const context = read('./calendar.context.tsx');
const logo = read('../new-layout/logo.tsx');
const menu = read('../layout/top.menu.tsx');
const home = read('../../app/(app)/(site)/page.tsx');
const proxy = read('../../proxy.ts');
const layout = read('../layout/layout.context.tsx');

describe('the calendar opens on the view it was left on', () => {
  it('reads week, month or day from the cookie on /launches, as upstream does', () => {
    // Channels, the header's Create Post and the generator mount the same
    // provider off /launches and keep loading one week
    assert.match(context, /useCookie\('calendar-display', 'week'\)/);
    assert.match(
      context,
      /pathname\?\.startsWith\('\/launches'\) &&\s*\['week', 'month', 'day'\]\.includes\(displaySaved\)\s*\? displaySaved\s*: 'week'/
    );
    assert.match(context, /const display = searchParams\.get\('display'\) \|\| savedView;/);
    assert.match(context, /const urlDisplay = \(fromUrl \|\| savedView\)/);
    // no longer forced back to week when the address names no view
    assert.doesNotMatch(context, /setDisplaySaved\('week'\)/);
  });

  it('never saves the Posts list as that view', () => {
    assert.doesNotMatch(context, /setDisplaySaved\('list'\)/);
    assert.match(
      context,
      /if \(newFilters\.display !== 'list'\) \{\s*setDisplaySaved\(newFilters\.display\);/
    );
    assert.match(context, /fromUrl !== 'list' &&\s*fromUrl !== displaySaved/);
  });

  it('goes to the current period when the logo or the rail asks for now', () => {
    assert.match(context, /const toNow = !!searchParams\.get\('now'\);/);
    assert.match(context, /!\(toNow && !urlStart\) &&/);
  });

  it('is what every way home opens, with no view pinned', () => {
    assert.match(logo, /return `\/launches\?now=\$\{Date\.now\(\)\}`;/);
    assert.match(logo, /href="\/launches"/);
    assert.match(menu, /path: '\/launches',/);
    assert.match(home, /redirect\(`\/launches\?now=\$\{Date\.now\(\)\}`\)/);
    assert.match(proxy, /`\/launches\?now=\$\{Date\.now\(\)\}`/);
    assert.match(layout, /`\/launches\?now=\$\{Date\.now\(\)\}`/);
    for (const source of [logo, menu, home, proxy, layout]) {
      assert.doesNotMatch(source, /\/launches\?display=week&now=/);
    }
  });
});
