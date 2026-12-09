import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

const pickerSource = readFileSync(
  fileURLToPath(new URL('./with-continue-provider.tsx', import.meta.url)),
  'utf8',
);
const facebookSource = readFileSync(
  fileURLToPath(new URL('./facebook/facebook.continue.tsx', import.meta.url)),
  'utf8',
);

describe('continue picker multi-select', () => {
  it('toggles checkboxes instead of replacing a radio selection', () => {
    // A radio group for a connect link that allows one page, and for a
    // provider that connects one page at a time
    assert.match(
      pickerSource,
      /const multi = density !== 'confirm' && !single && !!multiple;/,
    );
    assert.match(
      pickerSource,
      /const itemRole = multi \? 'checkbox' : 'radio';/,
    );
    assert.match(pickerSource, /toggleContinueSelection/);
    // never a radio attribute of its own (the keyboard code queries radios)
    assert.doesNotMatch(pickerSource, /\srole="radio"/);
  });

  it('gives the one-page radio group one tab stop and arrow keys, as the radio group pattern does', () => {
    assert.match(pickerSource, /tabIndex: item === radioTabStop \? 0 : -1,/);
    assert.match(pickerSource, /onKeyDown: moveInRadioGroup,/);
    for (const key of ['ArrowDown', 'ArrowUp', 'ArrowRight', 'ArrowLeft']) {
      assert.match(pickerSource, new RegExp(`${key}: `));
    }
    // only options that can be picked, and the move picks the option
    assert.match(
      pickerSource,
      /'button\[role="radio"\]:not\(\[aria-disabled="true"\]\)'/,
    );
    assert.match(pickerSource, /next\.focus\(\);\s*next\.click\(\);/);
  });

  // Several pages only where the server takes them (multiAdd), as upstream:
  // Facebook, Instagram, LinkedIn Page and Google Business Profile.
  it('offers several pages only on the multiAdd providers', () => {
    const config = (path: string) =>
      readFileSync(fileURLToPath(new URL(path, import.meta.url)), 'utf8');
    for (const path of [
      './facebook/facebook.continue.tsx',
      './instagram/instagram.continue.tsx',
      './linkedin/linkedin.continue.tsx',
      './gmb/gmb.continue.tsx',
    ]) {
      assert.match(config(path), /multiple: true,/, path);
    }
    for (const path of [
      './youtube/youtube.continue.tsx',
      './tumblr/tumblr.continue.tsx',
    ]) {
      assert.doesNotMatch(config(path), /multiple:/, path);
    }
    assert.match(
      pickerSource,
      /return Object\.assign\(ContinueProviderComponent, \{ multiple: !!multiple \}\);/,
    );
  });

  it('sends every selected Facebook page in one Save', () => {
    assert.match(
      facebookSource,
      /Array\.isArray\(selection\) \? \{ pages: selection \}/,
    );
  });

  it('crops page photos to a square, not a circle or a stretched rectangle', () => {
    assert.match(pickerSource, /!rounded-\[12px\]/);
    assert.doesNotMatch(
      pickerSource,
      /\[&_img\]:!rounded-full/,
    );
  });
});

describe('continue picker load', () => {
  // POST /integrations/function answers `false` when the provider call
  // failed. Read as a list it crashed the picker on .filter, read as an empty
  // one it said the account has no pages: it is a failed load.
  it('fails the load on an answer that is not a list', () => {
    assert.match(
      pickerSource,
      /if \(!Array\.isArray\(answer\)\) \{\s*throw new Error\(/,
    );
  });
});

describe('continue picker options that cannot be picked', () => {
  const instagramSource = readFileSync(
    fileURLToPath(
      new URL('./instagram/instagram.continue.tsx', import.meta.url)
    ),
    'utf8',
  );

  it('shows a page not granted in the Facebook dialog, but never as a checkbox', () => {
    for (const source of [facebookSource, instagramSource]) {
      assert.match(source, /item\.disabledReason === 'not_granted'/);
      assert.match(source, /not_selectable_page_not_granted_to_postqueen/);
      assert.doesNotMatch(source, /postiz/i);
    }
    assert.match(
      pickerSource,
      /if \(getDisabledMessage\?\.\(item\)\) \{\s*return \(\s*<div\s*key=\{getItemId\(item\)\}\s*role=\{itemRole\}\s*aria-checked="false"\s*aria-disabled="true"/,
    );
    // Clicking one, Select all and the one-option Save leave it out.
    assert.match(
      pickerSource,
      /if \(getDisabledMessage\?\.\(item\) \|\| isCapped\(item\)\) \{\s*return;\s*\}\s*if \(multi\)/,
    );
    assert.match(
      pickerSource,
      /selectAllWithinRoom\(\s*selectableData,/,
    );
    assert.match(
      pickerSource,
      /filteredData\.length === 1 &&\s*selectableData\.length === 1/,
    );
  });

  it('offers a way back from the full-page landing', () => {
    assert.match(pickerSource, /t\('back_to_postqueen', 'Back to PostQueen'\)/);
    assert.match(pickerSource, /const showBack = hasDisabled \|\| nothingFits;/);
    assert.match(pickerSource, /\{showBack && backButton\}/);
  });
});

describe("continue picker within the plan's room", () => {
  const integrationSource = readFileSync(
    fileURLToPath(
      new URL('../../../launches/continue.integration.tsx', import.meta.url)
    ),
    'utf8',
  );
  const dialogSource = readFileSync(
    fileURLToPath(
      new URL('../../../layout/continue.provider.tsx', import.meta.url)
    ),
    'utf8',
  );

  it('caps the new pages at the count the server sent, never a page that is a channel already', () => {
    // the rules themselves are continuePickerCap's, specced on their own
    assert.match(
      pickerSource,
      /continuePickerCap\(\{\s*options: selectableData,\s*isConnected,/,
    );
    assert.match(pickerSource, /fitsAlone\(selectableData\[0\]\)/);
    // a capped option says why, and cannot be picked
    assert.match(pickerSource, /aria-disabled=\{capped \|\| undefined\}/);
    assert.match(pickerSource, /'data-tooltip-content': roomHint/);
    // "Unselect one" only once a new page is picked
    assert.match(
      pickerSource,
      /newPicked > 0 && multi\s*\? t\(\s*'no_channels_left_for_page',[^)]*\)\s*: t\(\s*'no_channels_left_on_plan',/,
    );
    assert.match(pickerSource, /t\('channels_left_on_plan',/);
  });

  it('marks a page that is a channel of the workspace already', () => {
    assert.match(
      pickerSource,
      /t\('page_already_connected', 'Already connected'\)/,
    );
  });

  it('takes the marks, the cap and the one-page rule from the callback on the connect page', () => {
    assert.match(integrationSource, /connectedIds=\{twoStepState\.connectedIds\}/);
    assert.match(integrationSource, /maxNew=\{twoStepState\.maxNew\}/);
    // a link that allows one page, or a provider without multiAdd
    assert.match(
      integrationSource,
      /const singlePage = twoStepState\.singlePage \|\| !Provider\.multiple;/
    );
    assert.match(integrationSource, /single=\{singlePage\}/);
    assert.match(integrationSource, /singlePage: singlePage === true/);
  });

  it("asks the server for the dialog's cap and opens the picker once it has the answer", () => {
    assert.match(
      dialogSource,
      /useSWR\(`\/integrations\/provider\/\$\{continueId\}\/limits`, load/,
    );
    assert.match(dialogSource, /if \(limitsLoading\) \{/);
    // until this opening's answer or error is in; a second opening waits for
    // the fresh count, since closing drops the cached one
    assert.match(
      dialogSource,
      /const limitsLoading = !limits && !limitsError;/,
    );
    assert.match(
      dialogSource,
      /void mutate\(`\/integrations\/provider\/\$\{continueId\}\/limits`, undefined, \{\s*revalidate: true,/,
    );
    // asked again on every opening, never an earlier opening's count
    assert.match(dialogSource, /revalidateOnMount: true,/);
    assert.match(
      dialogSource,
      /typeof limits\?\.maxNew === 'number' \? limits\.maxNew : undefined/,
    );
  });
});
