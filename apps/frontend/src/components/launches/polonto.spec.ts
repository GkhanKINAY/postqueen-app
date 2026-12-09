import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

const source = readFileSync(
  fileURLToPath(new URL('./polonto.tsx', import.meta.url)),
  'utf8'
);

describe('the design editor export', () => {
  it('attaches the export only when the upload answered with a file', () => {
    assert.match(source, /const data = response\?\.ok/);
    assert.match(source, /if \(!data\?\.path\) \{/);
    // the server's reason (an export over the image limit) is shown
    assert.match(source, /toaster\.show\(/);
    assert.match(source, /setLoad\(false\);\s*return;/);
    assert.ok(source.indexOf('if (!data?.path)') < source.indexOf('close.setMedia(['));
  });
});
