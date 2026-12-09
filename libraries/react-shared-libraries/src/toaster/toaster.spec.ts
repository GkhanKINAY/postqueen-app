import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

const toaster = readFileSync(
  fileURLToPath(new URL('./toaster.tsx', import.meta.url)),
  'utf8',
);

describe('Toaster success chrome', () => {
  it('uses a solid green tick, not the info i', () => {
    assert.match(toaster, /bg-pqOk text-white/);
    assert.match(toaster, /M5 12\.5l4\.5 4\.5L19 7\.5/);
    assert.match(toaster, /data-toaster-kind=\{toasterType\}/);
  });

  it('keeps a compact max width and wrap so a URL cannot blow the toast', () => {
    assert.match(toaster, /max-w-\[min\(360px,calc\(100vw-32px\)\)\]/);
    assert.match(toaster, /\[overflow-wrap:anywhere\]/);
  });

  it('renders an optional action as a real link', () => {
    assert.match(toaster, /toasterHref/);
    assert.match(toaster, /<a[\s\S]*href=\{toasterHref\}/);
  });

  it('anchors bottom-end without a leftover centering translate', () => {
    assert.match(toaster, /fixed bottom-\[24px\] end-\[24px\]/);
    assert.match(toaster, /animate-pqFadeDown/);
    assert.doesNotMatch(toaster, /start-\[50%\]|left-1\/2|-translate-x-1\/2|-translate-x-\[50%\]/);
  });

  it('writes its text in the direction of the text (Arabic, Hebrew)', () => {
    assert.match(toaster, /<div\s+dir="auto"\s+className=\{clsx\(\s*'break-words/);
  });

  // A page of the app opens in this tab, as the bell's rows open it; a post on
  // a network, or a preview, in a new one.
  it('opens a link in this tab when it is given a way to navigate, in a new tab otherwise', () => {
    assert.match(toaster, /navigate\?: \(href: string\) => void;/);
    assert.match(
      toaster,
      /toasterNavigate\s*\?\s*\{\s*onClick: \(event: MouseEvent<HTMLAnchorElement>\) => \{[\s\S]*?event\.preventDefault\(\);\s*toasterNavigate\.go\(toasterHref\);/
    );
    assert.match(toaster, /: \{ target: '_blank', rel: 'noreferrer' \}\)/);
  });

  // Cmd/Ctrl/Shift/Alt-click or another button asks for a new tab or window:
  // the browser does that, the toast does not navigate in place.
  it('leaves a modifier click to the browser', () => {
    assert.match(
      toaster,
      /if \(\s*event\.metaKey \|\|\s*event\.ctrlKey \|\|\s*event\.shiftKey \|\|\s*event\.altKey \|\|\s*event\.button !== 0\s*\) \{\s*return;\s*\}\s*event\.preventDefault\(\);/
    );
  });
});
