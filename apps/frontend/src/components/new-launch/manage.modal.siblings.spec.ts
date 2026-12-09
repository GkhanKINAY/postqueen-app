import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

const manage = readFileSync(
  fileURLToPath(new URL('./manage.modal.tsx', import.meta.url)),
  'utf8'
);
const selectCurrent = readFileSync(
  fileURLToPath(new URL('./select.current.tsx', import.meta.url)),
  'utf8'
);

describe('composer: a post saved with other channels', () => {
  it('counts only the siblings whose channel is in the editor', () => {
    assert.match(
      manage,
      /\(existingData\.siblings \|\| \[\]\)\.filter\(\(sibling\) =>\s*integrations\.some\(\(p\) => p\.id === sibling\.integration\)/
    );
    assert.match(manage, /const hasSiblings = existingPosts\.length > 1;/);
    // Every sibling decision reads the filtered list, not the raw siblings.
    assert.doesNotMatch(manage, /existingData\.siblings\?\.length/);
    assert.match(selectCurrent, /existingData\.siblings\?\.some\(\(sibling\) =>\s*selectedIntegrations\.some/);
  });

  it('lists the channels in the order of the editor', () => {
    assert.match(
      manage,
      /const existingPosts = sortBy\([\s\S]*?\(p\) => integrations\.findIndex\(\(i\) => i\.id === p\.integration\)\s*\);/
    );
  });

  it('posts a sibling that already went out again only when it is ticked', () => {
    assert.match(manage, /const out = published\.includes\(p\) && !waiting\(p\);/);
    // A channel that went out starts unticked.
    assert.match(manage, /checked:\s*same \|\|\s*\(!out &&/);
    assert.match(
      manage,
      /republish =\s*type !== 'draft' &&\s*published\.some\(\(p\) => ticked\.includes\(p\.integration\)\);/
    );
    // The republish question is for a post on one channel only.
    assert.match(manage, /const republishing = hasSiblings \? \[\] : published;/);
  });

  it('keeps the unticked channels in their state', () => {
    assert.match(
      manage,
      /if \(!ticked\.includes\(p\.integration\)\) \{\s*saveAs\[p\.integration\] = asItIs\(p\);/
    );
    assert.match(manage, /'unticked_channels_saved_note'/);
  });

  it('starts the delete checklist with every channel ticked, as upstream does', () => {
    const dialog = manage.slice(
      manage.indexOf("id: 'delete-post-channels'"),
      manage.indexOf("'delete_from_channels'")
    );
    assert.match(dialog, /<ChannelsChecklist/);
    assert.match(dialog, /checked: true,/);
    assert.doesNotMatch(dialog, /checked: p === channel/);
    assert.match(dialog, /needsChannel=\{true\}/);
    assert.match(dialog, /danger=\{true\}/);
  });

  it('replaces the all-or-only dialogs with the channel checklist', () => {
    for (const key of [
      'delete_from_all_channels',
      'delete_only_from_channel',
      'only_channel_name',
      'draft_all_channels',
      'post_now_all_channels',
      'schedule_all_channels',
    ]) {
      assert.doesNotMatch(manage, new RegExp(`'${key}'`));
    }
    assert.match(manage, /const ChannelsChecklist: FC</);
    // Its rows are tickable buttons, never a form checkbox nested in a row.
    assert.match(manage, /role="checkbox"\s*aria-checked=\{on\}/);
  });

  it('says a moved date posts now instead of "already published"', () => {
    assert.match(manage, /const waits = republishing\.every\(waiting\);/);
    assert.match(manage, /'post_date_passed_post_now_warning'/);
  });
});

describe('composer: a published post', () => {
  const footer = manage.slice(manage.indexOf('id="add-edit-modal"'));

  it('opens editable, with the date, Update and Post now, as upstream does', () => {
    assert.match(manage, /const published = existingData\?\.posts\?\.\[0\]\?\.state === 'PUBLISHED';/);
    // the read-only view and its stand-ins are gone
    for (const gone of [
      'publishedView',
      'ComposePublishedAt',
      'PostAgainDialog',
      'openDuplicate',
      'composer-post-again',
      "'go_to_post'",
      "'duplicate_post'",
    ]) {
      assert.doesNotMatch(manage, new RegExp(gone), gone);
    }
    assert.match(footer, /<ComposeWhen/);
    assert.match(footer, /onClick=\{schedule\('schedule'\)\}/);
    assert.match(footer, /onClick=\{schedule\('now'\)\}/);
  });

  it('asks Just update or Republish, and only Republish sends republish: true', () => {
    assert.match(manage, /'just_update_post_details'/);
    assert.match(manage, /'republish_the_post'/);
    assert.match(manage, /if \(whatToDo === 'republish'\) \{\s*republish = true;/);
    assert.match(manage, /\.\.\.\(republish \? \{ republish \} : \{\}\)/);
  });

  it('never offers Save as draft for it', () => {
    const draftButton = footer.slice(
      footer.indexOf("onClick={schedule('draft')}") - 400,
      footer.indexOf("onClick={schedule('draft')}")
    );
    assert.match(draftButton, /\{!addEditSets && !published && \(/);
  });

  it('keeps Stop repeating, which ends the run that already waits', () => {
    assert.match(
      manage,
      /const repeating = published && !!existingData\?\.posts\?\.\[0\]\?\.intervalInDays;/
    );
    assert.match(manage, /fetch\(`\/posts\/\$\{existingData\.group\}\/repeat`/);
  });
});

describe('composer: closing and the customer selector', () => {
  it('asks before closing, an empty composer too', () => {
    const askClose = manage.slice(
      manage.indexOf('const askClose = useCallback('),
      manage.indexOf('const deletePost = useCallback(')
    );
    assert.doesNotMatch(askClose, /nothingToLose/);
    assert.match(askClose, /await deleteDialog\(/);
  });

  it('hides the customer selector on a saved post', () => {
    assert.match(manage, /\{!dummy && !existingData\.integration && \(\s*<SelectCustomer/);
  });
});

describe('composer: a new post or a draft whose time has passed', () => {
  it('asks Post now or Cancel before it goes out at once', () => {
    const ask = manage.slice(
      manage.indexOf("id: 'post-date-passed'") - 900,
      manage.indexOf("id: 'post-date-passed'") + 1800
    );
    assert.match(
      ask,
      /type === 'schedule' &&\s*\(!existingData\.integration \|\|\s*\(existingData\.posts\?\.\[0\]\?\.state === 'DRAFT' && !hasSiblings\)\) &&\s*!addEditSets &&\s*!dummy &&\s*dayjs\(\)\.isAfter\(date\)/
    );
    assert.match(ask, /'post_date_passed_post_now_warning'/);
    assert.match(ask, /t\('cancel', 'Cancel'\)/);
    assert.match(ask, /t\('post_now', 'Post now'\)/);
    assert.match(ask, /if \(!postNow\) \{\s*return;\s*\}/);
    // asked before anything is saved
    assert.ok(
      manage.indexOf("id: 'post-date-passed'") <
        manage.indexOf('setLoading(true);\n\n      // Backstop for everything below.')
    );
  });
});

describe('composer: the toast after a save that goes out at once', () => {
  it('says publishing now, not "Scheduled for" a time that has passed', () => {
    assert.match(
      manage,
      /\} else if \(\s*savedType === 'now' \|\|\s*\(savedType === 'schedule' && dayjs\(\)\.isAfter\(publishAt\)\)\s*\) \{[\s\S]{0,160}t\('publishing_now', 'Publishing now…'\)/
    );
    // checked before the Scheduled for toast
    assert.ok(
      manage.indexOf("(savedType === 'schedule' && dayjs().isAfter(publishAt))") <
        manage.indexOf("t('scheduled_for_when', 'Scheduled for {when}')")
    );
  });
});
