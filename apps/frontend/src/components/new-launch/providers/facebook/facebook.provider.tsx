'use client';

import {
  PostComment,
  withProvider,
} from '@gitroom/frontend/components/new-launch/providers/high.order.provider';
import {
  FacebookDto,
  FACEBOOK_PRESETS,
} from '@gitroom/nestjs-libraries/dtos/posts/providers-settings/facebook.dto';
import { getPresetBackground } from '@gitroom/frontend/components/new-launch/providers/facebook/facebook.background';
import { Input } from '@gitroom/react/form/input';
import { Select } from '@gitroom/react/form/select';
import { FormChoice } from '@gitroom/react/form/form.choice';
import { Checkbox } from '@gitroom/react/form/checkbox';
import { useSettings } from '@gitroom/frontend/components/launches/helpers/use.values';
import { useIntegration } from '@gitroom/frontend/components/launches/helpers/use.integration';
import { FacebookPreview } from '@gitroom/frontend/components/new-launch/providers/facebook/facebook.preview';
import { useT } from '@gitroom/react/translation/get.transation.service.client';
import { useEffect } from 'react';
import { hasExtension } from '@gitroom/helpers/utils/has.extension';
import { useStoryVideoSeconds } from '@gitroom/frontend/components/new-launch/providers/use.story.video.seconds';

const postType = [
  {
    value: 'post',
    label: 'Post',
    icon: 'post' as const,
  },
  {
    value: 'story',
    label: 'Story',
    icon: 'story' as const,
  },
];

export const FacebookSettings = () => {
  const t = useT();
  const { register, watch, setValue } = useSettings();
  const { value } = useIntegration();
  const postCurrentType = watch('post_type');
  const preset = watch('text_format_preset_id');

  // Facebook background presets only render on text-only Page posts (no media).
  const hasMedia = !!value?.some((p) => !!p.image?.length);
  // Facebook takes the AI label on text, link and photo posts (an edit after
  // publishing) and on video stories (the finish call). A video post and a
  // photo story go out without it, so the box is not offered there: a
  // disabled box could still show ticked.
  const isVideo = hasExtension(value?.[0]?.image?.[0]?.path, 'mp4');
  const storyHasVideo = !!value?.[0]?.image?.some((p) =>
    hasExtension(p?.path, 'mp4')
  );
  const aiLabelApplies =
    postCurrentType === 'story' ? storyHasVideo : !isVideo;
  // A story video over 60 seconds is refused before it is scheduled.
  useStoryVideoSeconds(postCurrentType === 'story');
  const presetAvailable = postCurrentType !== 'story' && !hasMedia;
  const selectedBg = getPresetBackground(preset);

  // Clear any selected background when it can no longer apply (story / media),
  // so a stray combination never reaches the provider.
  useEffect(() => {
    if (!presetAvailable && preset) {
      setValue('text_format_preset_id', '');
    }
  }, [presetAvailable, preset, setValue]);

  return (
    <>
      <FormChoice
        name="post_type"
        label="Post Type"
        layout="segment"
        defaultValue="post"
        options={postType}
      />

      {postCurrentType !== 'story' && (
        <>
          {/* Sent with text and photo posts (as upstream sends it), so the
              label no longer says text posts only. */}
          <Input
            label={t('facebook_embedded_url', 'Embedded URL')}
            {...register('url')}
          />
          <Input
            label={t('facebook_video_title', 'Video title (only for video posts)')}
            {...register('title')}
          />
        </>
      )}

      {aiLabelApplies && (
        <Checkbox
          icon="ai"
          label={t('label_made_with_ai', 'Made with AI')}
          defaultValue={false}
          {...register('made_with_ai')}
        />
      )}

      {presetAvailable && (
        <div className="flex flex-col gap-[6px]">
          <Select
            label="Background (applies to text-only posts shorter than 130 characters)"
            hideErrors
            {...register('text_format_preset_id')}
            style={
              selectedBg
                ? { background: selectedBg.background, color: selectedBg.text }
                : undefined
            }
          >
            <option value="" style={{ background: '#ffffff', color: '#1c1e21' }}>
              {t('facebook_background_none', 'None (plain text)')}
            </option>
            {FACEBOOK_PRESETS.map((item) => {
              const bg = getPresetBackground(item.id);
              return (
                <option
                  key={item.id}
                  value={item.id}
                  style={
                    bg ? { background: bg.background, color: bg.text } : undefined
                  }
                >
                  {item.name}
                </option>
              );
            })}
          </Select>
          <div className="text-[12px] leading-[1.45] text-pqMuted">
            {t(
              'facebook_background_note',
              'Unofficial list: the colors shown are approximate, an unsupported background is dropped (published as plain text)'
            )}
          </div>
        </div>
      )}
    </>
  );
};

export default withProvider<FacebookDto>({
  imageOrientation: 'landscape',
  postComment: PostComment.COMMENT,
  minimumCharacters: [],
  SettingsComponent: FacebookSettings,
  CustomPreviewComponent: FacebookPreview,
  dto: FacebookDto,
  maximumCharacters: 63206,
});
