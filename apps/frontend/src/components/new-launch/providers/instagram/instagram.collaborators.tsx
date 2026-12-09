'use client';

import {
  PostComment,
  withProvider,
} from '@gitroom/frontend/components/new-launch/providers/high.order.provider';
import { FC, useEffect } from 'react';
import { hasExtension } from '@gitroom/helpers/utils/has.extension';
import { FormChoice } from '@gitroom/react/form/form.choice';
import { Checkbox } from '@gitroom/react/form/checkbox';
import { useSettings } from '@gitroom/frontend/components/launches/helpers/use.values';
import { InstagramDto } from '@gitroom/nestjs-libraries/dtos/posts/providers-settings/instagram.dto';
import { InstagramCollaboratorsTags } from '@gitroom/frontend/components/new-launch/providers/instagram/instagram.tags';
import { InstagramAudioSelector } from '@gitroom/frontend/components/new-launch/providers/instagram/instagram.audio';
import { useIntegration } from '@gitroom/frontend/components/launches/helpers/use.integration';
import { useExistingData } from '@gitroom/frontend/components/launches/helpers/use.existing.data';
import { useT } from '@gitroom/react/translation/get.transation.service.client';
import { InstagramPreview } from '@gitroom/frontend/components/new-launch/providers/instagram/instagram.preview';
import { useStoryVideoSeconds } from '@gitroom/frontend/components/new-launch/providers/use.story.video.seconds';

const postType = [
  { value: 'post', label: 'Post', icon: 'post' as const },
  { value: 'reel', label: 'Reel', icon: 'story' as const },
  { value: 'story', label: 'Story', icon: 'story' as const },
];

const graduationStrategies = [
  { value: 'MANUAL', label: 'Manual' },
  { value: 'SS_PERFORMANCE', label: 'Auto (based on performance)' },
];

// The channel forms whose media was seen as a Reel once (see below). These
// settings unmount with their channel's tab and mount again over the same
// form, where the type is the person's choice by then.
const reelDefaultSettled = new WeakSet<object>();

const InstagramCollaborators: FC<{
  values?: any;
}> = () => {
  const t = useT();
  const { watch, register, setValue, getValues, control } = useSettings();
  const { integration, value } = useIntegration();
  const existingData = useExistingData();
  const postCurrentType = watch('post_type');
  const isTrialReel = watch('is_trial_reel');
  const audio = watch('audio');
  // The Audio API is only available with Facebook Login, not Instagram Login
  const supportsAudio = integration?.identifier === 'instagram';
  const isReel = postCurrentType === 'reel';
  const media = value?.[0]?.image ?? [];
  const singleVideo = media.length === 1 && hasExtension(media[0]?.path, 'mp4');
  // A story video over 60 seconds is refused before it is scheduled.
  useStoryVideoSeconds(postCurrentType === 'story');

  // A single video sent as a post is published as a Reel, and a post made
  // through the API or by an agent can carry the Reel-only settings that way.
  // When the composer opens on one, it shows as the Reel it is instead of
  // losing them. Only for a post opened for editing (as the Made with AI
  // tick in high.order.provider), and once for the channel's form, when its
  // media is first a single video: after that the type is the person's to
  // choose, and switching tabs and back does not choose it again.
  useEffect(() => {
    if (singleVideo && !reelDefaultSettled.has(control)) {
      reelDefaultSettled.add(control);
      if (
        existingData.integration &&
        postCurrentType === 'post' &&
        (isTrialReel || audio?.id)
      ) {
        setValue('post_type', 'reel', { shouldDirty: false });
        return;
      }
    }
    // Read from the form rather than this render, which may predate the
    // switch above
    if (getValues('post_type') !== 'reel' && getValues('is_trial_reel')) {
      setValue('is_trial_reel', false);
    }
  }, [
    isReel,
    isTrialReel,
    audio?.id,
    postCurrentType,
    singleVideo,
    control,
    existingData.integration,
    getValues,
    setValue,
  ]);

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
        <InstagramCollaboratorsTags
          label="Collaborators (max 3) - accounts can't be private"
          {...register('collaborators', {
            value: [],
          })}
        />
      )}

      {isReel && (
        <InstagramAudioSelector
          label={t(
            'instagram_audio_label',
            'Audio (Reels only - single video)'
          )}
          disabled={!supportsAudio}
          {...register('audio')}
        />
      )}

      {isReel && (
        <div className="flex flex-col gap-[12px]">
          <Checkbox
            {...register('is_trial_reel', {
              value: false,
            })}
            defaultValue={false}
            icon="story"
            label={t('trial_reel', 'Trial Reel (share only to non-followers first)')}
          />

          {isTrialReel && (
            <FormChoice
              name="graduation_strategy"
              icon="status"
              label="Graduation Strategy"
              defaultValue="MANUAL"
              options={graduationStrategies}
            />
          )}
        </div>
      )}

      {/* Instagram documents its AI label for posts, reels and carousels,
          not stories: a story is published without it. */}
      {postCurrentType !== 'story' && (
        <Checkbox
          icon="ai"
          label={t('label_made_with_ai', 'Made with AI')}
          defaultValue={false}
          {...register('made_with_ai')}
        />
      )}
    </>
  );
};
export default withProvider<InstagramDto>({
  imageOrientation: 'portrait',
  postComment: PostComment.COMMENT,
  minimumCharacters: [],
  SettingsComponent: InstagramCollaborators,
  CustomPreviewComponent: InstagramPreview,
  dto: InstagramDto,
  maximumCharacters: 2200,
  comments: 'no-media'
});
