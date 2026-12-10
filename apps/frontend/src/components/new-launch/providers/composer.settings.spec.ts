import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

const read = (rel: string) =>
  readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf8');

describe('composer channel settings controls', () => {
  it('uses a segmented FormChoice for Post / Story (and similar 2–3 types)', () => {
    const choice = read(
      '../../../../../../libraries/react-shared-libraries/src/form/form.choice.tsx'
    );
    const facebook = read('./facebook/facebook.provider.tsx');
    const instagram = read('./instagram/instagram.collaborators.tsx');
    const x = read('./x/x.provider.tsx');
    const gmb = read('./gmb/gmb.provider.tsx');

    assert.match(choice, /layout\?: 'pills' \| 'segment'/);
    assert.match(choice, /role="radiogroup"/);
    assert.match(facebook, /layout="segment"/);
    assert.match(facebook, /name="post_type"/);
    assert.match(instagram, /layout="segment"/);
    assert.match(instagram, /name="post_type"/);
    assert.match(instagram, /label_post_type_post_reel/);
    assert.match(instagram, /value: 'story'/);
    assert.match(x, /name="post_type"/);
    assert.match(x, /layout="segment"/);
    assert.match(gmb, /name="topicType"/);
    assert.match(gmb, /layout="segment"/);
  });

  // Post / Reel and Story, as upstream offers them: the type is never
  // switched to Reel on its own, and the Reel settings sit under Post.
  it('offers Instagram Post / Reel and Story, and the Reel settings under Post', () => {
    const instagram = read('./instagram/instagram.collaborators.tsx');
    assert.doesNotMatch(instagram, /value: 'reel'/);
    assert.doesNotMatch(instagram, /reelDefaultSettled|singleVideo/);
    assert.doesNotMatch(instagram, /isReel/);
    // a Trial Reel or a track hidden on a story would refuse it
    assert.match(
      instagram,
      /if \(getValues\('is_trial_reel'\)\) \{\s*setValue\('is_trial_reel', false\);\s*\}\s*if \(getValues\('audio'\)\) \{\s*setValue\('audio', undefined\);/
    );
    assert.match(
      instagram,
      /\{postCurrentType !== 'story' && \(\s*<InstagramAudioSelector/
    );
    assert.match(
      instagram,
      /\{postCurrentType !== 'story' && \(\s*<div className="flex flex-col gap-\[12px\]">\s*<Checkbox\s*\{\.\.\.register\('is_trial_reel'/
    );
  });

  // The link goes out with photo posts too (owner, 2026-12-09), so the
  // label no longer says it is for text posts only.
  it('labels the Facebook link without a text-post limit', () => {
    const facebook = read('./facebook/facebook.provider.tsx');
    assert.match(facebook, /label=\{t\('facebook_embedded_url', 'Embedded URL'\)\}/);
    assert.doesNotMatch(facebook, /only for text Post/);
  });

  it('keeps long catalogs as native selects', () => {
    const facebook = read('./facebook/facebook.provider.tsx');
    const tiktok = read('./tiktok/tiktok.provider.tsx');

    assert.match(facebook, /FACEBOOK_PRESETS\.map/);
    assert.match(facebook, /<Select/);
    assert.match(tiktok, /label_content_posting_method/);
    assert.match(tiktok, /<Select/);
  });

  it('paints FormChoice defaults on first paint and draws named setting icons', () => {
    const choice = read(
      '../../../../../../libraries/react-shared-libraries/src/form/form.choice.tsx'
    );
    const icon = read(
      '../../../../../../libraries/react-shared-libraries/src/form/form.icon.tsx'
    );
    const section = read(
      '../../../../../../libraries/react-shared-libraries/src/form/form.section.tsx'
    );
    const tiktok = read('./tiktok/tiktok.provider.tsx');
    const instagram = read('./instagram/instagram.collaborators.tsx');
    const x = read('./x/x.provider.tsx');

    assert.match(choice, /isEmptyFormValue\(raw\) \? initial : raw/);
    assert.match(choice, /shouldDirty: false/);
    assert.match(choice, /icon\?: FormIconName/);
    assert.match(icon, /export type FormIconName/);
    assert.match(icon, /ai: '✨'/);
    assert.match(icon, /partnership: '🤝'/);
    assert.match(x, /icon="partnership"/);
    assert.match(section, /bg-pqSettings/);
    assert.doesNotMatch(choice, /tiktok/i);
    assert.doesNotMatch(icon, /tiktok/i);
    assert.match(tiktok, /icon="visibility"/);
    assert.match(tiktok, /icon="music"/);
    // No preselected privacy any more: the options come from TikTok's
    // creator_info and their Content Sharing Guidelines require the creator to
    // choose it from a dropdown with no default value.
    assert.match(tiktok, /\{\.\.\.register\('privacy_level'\)\}/);
    assert.doesNotMatch(tiktok, /register\('privacy_level', \{/);
    assert.match(tiktok, /privacyLevelOptions/);
    assert.match(tiktok, /defaultValue="DIRECT_POST"/);
    assert.match(x, /placeholder="https:\/\/x.com\/i\/communities\/…"/);
    const finisher = read('../finisher/thread.finisher.tsx');
    assert.match(finisher, /data-pq="composer-thread-finisher"/);
    assert.match(finisher, /thread_finisher_placeholder/);
    assert.match(finisher, /resize-none/);
    assert.doesNotMatch(finisher, /resize-y/);
    assert.doesNotMatch(finisher, /<Editor/);
    const input = read(
      '../../../../../../libraries/react-shared-libraries/src/form/input.tsx'
    );
    assert.match(input, /placeholder:text-pqMuted/);
    assert.match(
      input,
      /color-mix\(in_srgb,var\(--text\)_20%,transparent\)/,
    );
    assert.match(instagram, /defaultValue="post"/);
    assert.match(instagram, /name="post_type"/);
    assert.doesNotMatch(instagram, /name="post_type"[\s\S]{0,80}icon=/);
    assert.doesNotMatch(instagram, /icon="type"/);
    const plugs = read('../../launches/internal.channels.tsx');
    const community = read('./lemmy/community.tsx');
    const lemmy = read('./lemmy/lemmy.provider.tsx');
    assert.match(plugs, /<FormSection>/);
    assert.doesNotMatch(plugs, /border-tableBorder/);
    assert.match(community, /<FormSection>/);
    assert.doesNotMatch(community, /bg-primary p-\[20px\]/);
    assert.doesNotMatch(lemmy, /bg-red-600/);
  });

  it('keeps the same settings form after the editor when a channel is selected', () => {
    const hop = read('./high.order.provider.tsx');
    const manage = read('../manage.modal.tsx');
    const select = read('../select.current.tsx');
    const linkedin = read('./linkedin/linkedin.provider.tsx');

    assert.match(manage, /id="composer-quick-settings"/);
    assert.match(manage, /data-pq="composer-settings-heading"/);
    assert.match(manage, /t\('settings', 'Settings'\)/);
    assert.match(
      manage,
      /id="social-settings"[\s\S]{0,280}gap-\[8px\]/,
    );
    assert.match(
      manage,
      /id="social-settings"[\s\S]{0,280}empty:hidden/,
    );
    assert.doesNotMatch(
      manage,
      /id="social-settings"[\s\S]{0,280}divide-y divide-pqLine/,
    );
    assert.doesNotMatch(
      manage,
      /id="social-settings"[\s\S]{0,280}bg-pqLine p-\[1px\]/,
    );
    assert.doesNotMatch(hop, /first:rounded-t-\[13px\]/);
    assert.match(
      hop,
      /min-w-0 overflow-hidden rounded-\[14px\] bg-pqInner/,
    );
    assert.match(
      hop,
      /focus-within:shadow-\[inset_0_0_0_1px_var\(--brand\)\]/,
    );
    assert.match(hop, /revealSettingsCard/);
    assert.match(hop, /querySelector\('#social-content'\)/);
    assert.match(hop, /pane\.scrollBy/);
    assert.match(hop, /toggleSettings/);
    assert.match(hop, /data-pq="preview-channel-identity"/);
    assert.match(hop, /channelPlatformLabel/);
    assert.match(hop, /data-pq="preview-channel-body"/);
    assert.match(hop, /overflow-hidden rounded-\[12px\] shadow-previewShadow/);
    assert.doesNotMatch(
      hop,
      /border border-borderPreview rounded-\[12px\] shadow-previewShadow/,
    );
    const bodyAt = hop.indexOf('data-pq="preview-channel-body"');
    const bodyGate = hop.slice(
      hop.lastIndexOf('{(tab === 0', bodyAt),
      bodyAt,
    );
    assert.match(bodyGate, /postHasPreview/);
    assert.doesNotMatch(bodyGate, /current \|\| isGlobal/);
    const identityStart = hop.indexOf('data-pq="preview-channel-identity"');
    const identityEnd = hop.indexOf('data-pq="preview-channel-body"');
    const identity = hop.slice(identityStart, identityEnd);
    assert.ok(identityStart > 0 && identityEnd > identityStart);
    assert.doesNotMatch(identity, /formatChannelHandle/);
    assert.doesNotMatch(identity, /integration\.name/);
    assert.match(manage, /w-\[min\(520px,38vw\)\]/);
    assert.ok(
      manage.indexOf('{!hide && <EditorWrapper') <
        manage.indexOf('id="composer-quick-settings"'),
      'channel settings must sit below the post text'
    );
    assert.doesNotMatch(select, /addRemoveInternal\(integration\.id\)/);
    assert.match(select, /setCurrent\(integration\.id\)/);
    const editor = read('../editor.tsx');
    assert.match(editor, /t\('write_separate_version', 'Write a separate version'\)/);
    assert.match(editor, /addRemoveInternal\(current\)/);
    assert.match(linkedin, /name="post_as_images_carousel"/);
    assert.match(linkedin, /layout="segment"/);
  });

  // Only where Meta documents the label: Instagram posts, reels, carousels
  // and stories, every Facebook post (edit, v27.0; a video once it is
  // processed) and video stories (the finish call), never a photo story.
  // Never a disabled box, which the AI media tick could still show ticked.
  it('offers Made with AI only where the network documents its label', () => {
    const instagram = read('./instagram/instagram.collaborators.tsx');
    const facebook = read('./facebook/facebook.provider.tsx');
    // Instagram stories carry the label too (owner, 2026-12-09)
    assert.match(instagram, /<Checkbox\s+icon="ai"/);
    assert.doesNotMatch(
      instagram,
      /postCurrentType !== 'story' && \(\s*<Checkbox\s+icon="ai"/
    );
    assert.match(
      facebook,
      /const aiLabelApplies = postCurrentType !== 'story' \|\| storyHasVideo;/
    );
    assert.match(facebook, /\{aiLabelApplies && \(\s*<Checkbox\s+icon="ai"/);
    assert.doesNotMatch(facebook, /disabled=\{isVideo\}/);
  });

  // The server keeps no video length, so the composer measures each story
  // video and the server refuses one over 60 seconds before scheduling.
  it('measures story videos on Facebook and Instagram', () => {
    for (const file of [
      './facebook/facebook.provider.tsx',
      './instagram/instagram.collaborators.tsx',
    ]) {
      assert.match(
        read(file),
        /useStoryVideoSeconds\(postCurrentType === 'story'\)/,
        file
      );
    }
    const hook = read('./use.story.video.seconds.ts');
    assert.match(hook, /video\.preload = 'metadata';/);
    assert.match(hook, /Number\.isFinite\(video\.duration\)/);
    assert.match(hook, /video\.onloadedmetadata = null;/);
    assert.match(hook, /setValue\(\s*STORY_VIDEO_SECONDS_SETTING,/);
    assert.match(hook, /\}, \[videos\]\);/);
    assert.match(hook, /\}, \[seconds, setValue\]\);/);
  });

  // Media our generators made ticks the platform's own label, named by the
  // provider on the server (`aiLabelSetting`), so no channel is special-cased
  // here. A box the person clicked keeps their choice, and a post opened for
  // editing keeps what it was saved with for the media it already had.
  it('ticks Made with AI when media our generators made is attached', () => {
    const hoc = read('./high.order.provider.tsx');
    assert.match(
      hoc,
      /const aiLabelSetting = selectedIntegration\.integration\.aiLabelSetting;/
    );
    assert.match(hoc, /\.filter\(\(media\) => media\.aiGenerated\)/);
    assert.match(
      hoc,
      /new Set\(existingData\.integration \? ids : \[\]\)/
    );
    assert.match(hoc, /form\.getFieldState\(aiLabelSetting\)\.isTouched/);
    assert.match(
      hoc,
      /form\.setValue\(aiLabelSetting, true, \{ shouldDirty: true \}\)/
    );
    assert.doesNotMatch(hoc, /made_with_ai/);

    // A click is the person's choice: the checkbox marks the field touched,
    // which the tick above never does.
    const checkbox = read(
      '../../../../../../libraries/react-shared-libraries/src/form/checkbox.tsx'
    );
    assert.match(
      checkbox,
      /form\.setValue\(props\.name, next, \{ shouldDirty: true, shouldTouch: true \}\)/
    );

    // The flag travels with the media from every way it is attached.
    const image = read('../../media/use.generate.image.tsx');
    const video = read('../../media/use.generate.video.tsx');
    const library = read('../../media/media.box.tsx');
    assert.match(image, /image\.aiGenerated \? \{ aiGenerated: true \} : \{\}/);
    assert.match(video, /done\.aiGenerated \? \{ aiGenerated: true \} : \{\}/);
    assert.match(library, /media\.aiGenerated \? \{ aiGenerated: true \} : \{\}/);

    // A Copilot card opened in Create Post, and a saved set, bring it along.
    const actions = read('../../agents/agent.draft.actions.tsx');
    const chat = read('../../agents/agent.chat.tsx');
    assert.match(actions, /a\.aiGenerated \? \{ aiGenerated: true \} : \{\}/);
    assert.match(chat, /name: 'aiGenerated',\s*type: 'boolean'/);
    assert.match(chat, /path: String\(\(parsed as any\)\.path\),\s*aiGenerated: true,/);
    const modal = read('../manage.modal.tsx');
    const seed = read('../add.edit.modal.tsx');
    assert.match(
      modal,
      /addEditSets && aiGenerated \? \{ aiGenerated: true \} : \{\}/
    );
    assert.match(seed, /media: p\.media \|\| p\.image \|\| \[\],/);
  });
});

describe('YouTube settings in Create Post', () => {
  // The channel's own answer, kept when its page was picked, is where Made
  // for kids starts; without one nothing is picked, and the server refuses
  // the empty answer until the person picks one.
  it("starts Made for kids from the channel's own answer, or from none", () => {
    const youtube = read('./youtube/youtube.provider.tsx');
    assert.match(youtube, /setting\?\.title === YOUTUBE_CHANNEL_MADE_FOR_KIDS/);
    assert.match(
      youtube,
      /typeof kept\?\.value === 'boolean' \? \(kept\.value \? 'yes' : 'no'\) : ''/
    );
    assert.match(youtube, /defaultValue=\{madeForKidsDefault\}/);
  });

  // With no answer the default is '', which is empty once written: writing
  // it again on every render looped until React gave up (error #185). It is
  // registered during render, and the effect leaves it alone, as Select's.
  it('leaves an empty default to the render-time register', () => {
    const choice = read(
      '../../../../../../libraries/react-shared-libraries/src/form/form.choice.tsx'
    );
    assert.match(
      choice,
      /form\.register\(name, initial === undefined \? undefined : \{ value: initial \}\);/
    );
    assert.match(
      choice,
      /useLayoutEffect\(\(\) => \{[\s\S]*?if \(defaultValue === undefined \|\| defaultValue === ''\) \{\s*return;\s*\}/
    );
  });

  it('declares paid promotion with a box that starts unticked', () => {
    const youtube = read('./youtube/youtube.provider.tsx');
    assert.match(
      youtube,
      /t\('youtube_paid_promotion', 'Includes paid promotion'\)\s*\}\s*defaultValue=\{false\}\s*\{\.\.\.register\('paid_product_placement'\)\}/
    );
  });
});

describe("YouTube's made for kids answer in a channel's publishing options", () => {
  // It is where the composer starts, not a rule every video follows, so it
  // does not get the generic "Applies to every post on this channel." line.
  it('has words of its own', () => {
    const modal = read('../../launches/settings.modal.tsx');
    assert.match(
      modal,
      /if \(option\.title === YOUTUBE_CHANNEL_MADE_FOR_KIDS\) \{/
    );
    assert.match(
      modal,
      /t\(\s*'youtube_made_for_kids_default_hint',\s*'Where Create Post starts each new video\.'\s*\)/
    );
  });
});
