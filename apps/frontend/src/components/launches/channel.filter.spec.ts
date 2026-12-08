import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

const filter = readFileSync(
  fileURLToPath(new URL('./channel.filter.tsx', import.meta.url)),
  'utf8',
);
const context = readFileSync(
  fileURLToPath(new URL('./calendar.context.tsx', import.meta.url)),
  'utf8',
);

describe('calendar channel filter with a customer selected', () => {
  it("offers the selected customer's channels only", () => {
    // The calendar shows that customer's posts only, so another customer's
    // channel in the list filtered the grid to nothing.
    assert.match(
      filter,
      /allIntegrations\.filter\(\(i\) => !customer \|\| i\.customer\?\.id === customer\)/
    );
    assert.match(filter, /<ChannelPickList\s+integrations=\{integrations as any\[\]\}/);
  });

  it('starts over when the customer changes', () => {
    assert.match(
      context,
      /useEffect\(\(\) => \{\s*setChannelFilterRaw\(\(current\) => \(current\.length \? \[\] : current\)\);\s*\}, \[filters\.customer\]\);/
    );
  });
});
