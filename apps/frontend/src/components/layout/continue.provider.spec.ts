import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

// The Configure Channel dialog (ContinueProvider) saves the picked pages.
const source = readFileSync(
  fileURLToPath(new URL('./continue.provider.tsx', import.meta.url)),
  'utf8'
);
const modal = source.slice(
  source.indexOf('const ModalContent'),
  source.indexOf('const ContinueModal')
);
const onSave = modal.slice(
  modal.indexOf('const onSave'),
  modal.indexOf('return (')
);

describe('the Configure Channel dialog when a save is refused', () => {
  it('closes only on a save that went through', () => {
    const ok = onSave.indexOf('HttpStatusCode.Ok');
    const created = onSave.indexOf('HttpStatusCode.Created');
    const close = onSave.indexOf('closeModal()');
    assert.ok(ok > -1 && created > -1 && close > created && close > ok);
    assert.equal(onSave.split('closeModal()').length, 2);
  });

  it("shows the server's message, or a fallback, in the dialog", () => {
    assert.match(onSave, /errorData\.message \|\|\s+errorData\.msg \|\|/);
    assert.match(onSave, /'failed_to_save_channel_configuration'/);
    assert.match(onSave, /'channel_save_network_error'/);
    assert.match(onSave, /await response\.json\(\)\.catch\(\(\) => \(\{\}\)\)/);
    assert.match(modal, /role="alert"[\s\S]*\{errorMessage\}/);
  });

  it('leaves a 402 to the payment dialog, and a dismissed one silent', () => {
    assert.match(
      onSave,
      /HttpStatusCode\.PaymentRequired \|\|\s+response\.status === 499\s*\) \{\s*return;/
    );
  });

  it('marks Save as busy while the save runs', () => {
    assert.match(modal, /isSaving=\{isSaving\}/);
    assert.match(onSave, /finally \{\s*setIsSaving\(false\);/);
  });
});

describe("the Configure Channel dialog's page count", () => {
  const hook = source.slice(
    source.indexOf('const usePagePickerLimits'),
    source.indexOf('const ModalContent')
  );

  // Each retry put the spinner back over the picker, which lost what was
  // picked, for as long as the server kept refusing.
  it('is asked once, and the picker stays once either answer is in', () => {
    assert.match(hook, /shouldRetryOnError: false,/);
    assert.match(modal, /const limitsLoading = !limits && !limitsError;/);
    assert.doesNotMatch(modal, /isValidating/);
  });

  it('is asked again on the next opening instead of read from this one', () => {
    assert.match(
      hook,
      /\(\) => \(\) => \{\s*void mutate\(`\/integrations\/provider\/\$\{continueId\}\/limits`, undefined, \{\s*revalidate: true,\s*\}\);\s*\}/
    );
    assert.match(hook, /revalidateOnMount: true,/);
  });

  it('says so when it could not be read, and the picker still opens', () => {
    assert.match(
      modal,
      /\{limitsError && \([\s\S]*'page_limits_load_failed'[\s\S]*\)\}\s*<IntegrationContext\.Provider/
    );
  });
});
