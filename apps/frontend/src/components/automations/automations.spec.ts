import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

const read = (path: string) =>
  readFileSync(fileURLToPath(new URL(path, import.meta.url)), 'utf8');
const picker = read('../launches/automation.select.component.tsx');
const modal = read('./automation.modal.tsx');
const panel = read('./channel.comment.automations.tsx');
const page = read('./automations.tsx');

describe('Comment automations in the composer', () => {
  // An uncontrolled select registered before its options arrive shows the
  // first option while the form holds the post's automation, and picking
  // that option then changes nothing.
  it('draws the select from the form value, never registering it', () => {
    const select = picker.slice(
      picker.indexOf('<Select'),
      picker.indexOf('</Select>'),
    );
    assert.match(select, /disableForm=\{true\}/);
    assert.match(select, /value=\{automationId\}/);
    assert.match(
      select,
      /onChange=\{\(event\) => pick\(event\.target\.value\)\}/,
    );
    assert.doesNotMatch(select, /form\.register/);
    // the value itself lives in a hidden field, drawn in every state
    assert.match(
      picker,
      /const field = <input type="hidden" \{\.\.\.form\.register\('automationId'\)\} \/>;/,
    );
    assert.equal(picker.match(/\{field\}/g)?.length, 3);
  });

  it('waits for the list, and a failed list never reads as no automation', () => {
    assert.match(
      picker,
      /if \(automationsLoading\) \{[\s\S]*?<Skeleton[\s\S]*?\n {2}\}/,
    );
    assert.match(
      picker,
      /if \(automationsError\) \{[\s\S]*?comment_automations_not_loaded[\s\S]*?\n {2}\}/,
    );
    assert.ok(
      picker.indexOf('if (automationsError)') < picker.indexOf('<Select'),
      'the select is drawn only once the list is there',
    );
  });

  it('picks a new automation only once the list has it', () => {
    assert.match(
      modal,
      /await reload\(\);\n\s+if \(id\) \{\n\s+onSaved\?\.\(id\);/,
    );
  });
});

describe('Comment automations on Channels', () => {
  it('shows no status for a list that failed to load', () => {
    assert.match(panel, /error: [a-zA-Z]+ \}|isLoading, error \}/);
    assert.match(panel, /\{error \? null : isLoading \?/);
  });

  it('asks a disabled channel for nothing', () => {
    assert.match(panel, /const missing =\n\s+!integration\.disabled &&/);
  });

  it('opens the page on the channel platform', () => {
    assert.match(panel, /\/automations\?platform=\$\{encodeURIComponent\(/);
    assert.match(page, /useState\(searchParams\.get\('platform'\) \|\| ''\)/);
  });
});

// As upstream, every member creates, changes, switches and deletes them
// (owner, 2026-12-09); the API has no admin check on these routes either.
describe('Comment automations for every member', () => {
  const controller = read(
    '../../../../backend/src/api/routes/automations.controller.ts',
  );

  it('has no admin check on the routes', () => {
    assert.doesNotMatch(controller, /CheckPolicies|Sections\.ADMIN/);
  });

  it('offers the controls whatever the role', () => {
    for (const screen of [page, picker]) {
      assert.doesNotMatch(screen, /useCanManageAutomations|manage &&/);
    }
    assert.doesNotMatch(page, /comment_automations_ask_admin/);
    assert.match(page, /onChange=\{changeActivation\}/);
  });
});
