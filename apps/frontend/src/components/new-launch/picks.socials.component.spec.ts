import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

const picks = readFileSync(
  fileURLToPath(new URL('./picks.socials.component.tsx', import.meta.url)),
  'utf8'
);

describe('composer channel picker: a channel that needs reconnecting', () => {
  it('is listed and can be picked, as upstream does', () => {
    assert.match(picks, /return !f\.inBetweenSteps && !f\.disabled;/);
    assert.doesNotMatch(picks, /!f\.refreshNeeded/);
    // the chip keeps its own click, so picking it works as for any channel
    assert.match(picks, /addOrRemoveSelectedIntegration\(integration, \{\}\);/);
  });

  it('wears a red badge that says why, on hover, focus or a tap', () => {
    assert.match(picks, /const reconnect = !!integration\.refreshNeeded;/);
    assert.match(
      picks,
      /reconnect \? \(\s*<ReconnectHint key=\{integration\.id\} integration=\{integration\}>/
    );
    assert.match(picks, /bg-pqDanger/);
    assert.match(picks, /onMouseEnter=\{show\}/);
    assert.match(picks, /onFocus=\{show\}/);
    assert.match(picks, /setOpen\(\(current\) => !current\)/);
    assert.match(picks, /role="tooltip"/);
    assert.match(picks, /'channel_reconnect_in_channels'/);
  });

  it('links to the channel on the Channels page, in a new tab so the post stays', () => {
    assert.match(picks, /href=\{channelFocusPath\(\{ focus: integration\.id \}\)\}/);
    assert.match(picks, /target="_blank"/);
    assert.match(picks, /rel="noopener noreferrer"/);
    assert.match(picks, /t\('go_to_channels', 'Go to Channels'\)/);
  });

  it('keeps the name tooltip for every other channel', () => {
    assert.match(
      picks,
      /toolTip &&\s*!reconnect && \{\s*'data-tooltip-id': 'tooltip',/
    );
  });
});
