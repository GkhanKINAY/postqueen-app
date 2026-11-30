import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

const source = readFileSync(
  fileURLToPath(new URL('./slider.tsx', import.meta.url)),
  'utf8'
);

describe('slider', () => {
  it('is a switch that says whether it is on, and what it turns on', () => {
    assert.match(source, /label\?: string;/);
    assert.match(source, /role="switch"/);
    assert.match(source, /aria-checked=\{value === 'on'\}/);
    assert.match(source, /aria-label=\{label\}/);
  });

  it('can be reached with Tab and shows where the focus is', () => {
    assert.match(source, /tabIndex=\{0\}/);
    assert.match(source, /outline-none focus-visible:ring-2 focus-visible:ring-pqBrand/);
  });

  it('turns with Enter and Space as it does with a click', () => {
    const start = source.indexOf('onKeyDown={(event) => {');
    assert.ok(start > 0);
    const handler = source.slice(start, source.indexOf('}}', start));
    assert.match(handler, /event\.key === 'Enter' \|\| event\.key === ' '/);
    // The page does not scroll on Space, and both go through the click's toggle.
    assert.match(handler, /event\.preventDefault\(\);\s*change\(\);/);
    assert.match(source, /onClick=\{change\}/);
  });
});
