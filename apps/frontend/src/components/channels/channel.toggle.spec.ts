import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

const read = (path: string) =>
  readFileSync(fileURLToPath(new URL(path, import.meta.url)), 'utf8');

// The two places a channel is switched off: the Channels page and the
// calendar's channel menu.
const sources = {
  channels: read('./channels.component.tsx'),
  menu: read('../launches/menu/menu.tsx'),
};

describe('Disabling a channel', () => {
  for (const [name, source] of Object.entries(sources)) {
    it(`says it worked only when the server did (${name})`, () => {
      const disable = source.slice(
        source.indexOf('const disableChannel = useCallback('),
        source.indexOf('const ', source.indexOf("'/integrations/disable'"))
      );
      assert.match(disable, /const res = await fetch\('\/integrations\/disable'/);
      assert.match(
        disable,
        /if \(!res\.ok\) \{[\s\S]*?return;\s*\}\s*toast\.show\(t\('channel_disabled', 'Channel Disabled'\), 'success'\);/
      );
    });
  }
});
