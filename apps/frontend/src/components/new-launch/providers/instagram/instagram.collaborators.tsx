'use client';

import {
  PostComment,
  withProvider,
} from '@gitroom/frontend/components/new-launch/providers/high.order.provider';
import { FC, useEffect } from 'react';
import { FormChoice } from '@gitroom/react/form/form.choice';
import { Checkbox } from '@gitroom/react/form/checkbox';
import { useSettings } from '@gitroom/frontend/components/launches/helpers/use.values';
import { InstagramDto } from '@gitroom/nestjs-libraries/dtos/posts/providers-settings/instagram.dto';
import { InstagramCollaboratorsTags } from '@gitroom/frontend/components/new-launch/providers/instagram/instagram.tags';
import { InstagramAudioSelector } from '@gitroom/frontend/components/new-launch/providers/instagram/instagram.audio';
import { useIntegration } from '@gitroom/frontend/components/launches/helpers/use.integration';
import { useT } from '@gitroom/react/translation/get.transation.service.client';
import { InstagramPreview } from '@gitroom/frontend/components/new-launch/providers/instagram/instagram.preview';
import { useStoryVideoSeconds } from '@gitroom/frontend/components/new-launch/providers/use.story.video.seconds';

const graduationStrategies = [
  { value: 'MANUAL', label: 'Manual' },
  { value: 'SS_PERFORMANCE', label: 'Auto (based on performance)' },
];

const InstagramCollaborators: FC<{
  values?: any;
}> = () => {
  const t = useT();
  const { watch, register, setValue, getValues } = useSettings();
  const { integration } = useIntegration();
  const postCurrentType = watch('post_type');
  const isTrialReel = watch('is_trial_reel');
  // The Audio API is only available with Facebook Login, not Instagram Login
  const supportsAudio = integration?.identifier === 'instagram';
  // A story video over 60 seconds is refused before it is scheduled.
  useStoryVideoSeconds(postCurrentType === 'story');

  // Post / Reel and Story, as upstream offers them: a post with one video
  // is published as a Reel. A post saved as a Reel before opens as the post
  // it publishes as (the server still takes 'reel').
  const postType = [
    {
      value: 'post',
      label: t('label_post_type_post_reel', 'Post / Reel'),
      icon: 'post' as const,
    },
    { value: 'story', label: 'Story', icon: 'story' as const },
  ];
  // Read from the watched value: the form takes the saved settings after
  // the first render, so a check at mount would be undone.
  useEffect(() => {
    if (postCurrentType === 'reel') {
      setValue('post_type', 'post', { shouldDirty: false });
    }
  }, [postCurrentType, setValue]);

  // A Trial Reel or a track left on would refuse the story they can no
  // longer be seen on, so they go with the switch.
  useEffect(() => {
    if (postCurrentType !== 'story') {
      return;
    }
    if (getValues('is_trial_reel')) {
      setValue('is_trial_reel', false);
    }
    if (getValues('audio')) {
      setValue('audio', undefined);
    }
  }, [postCurrentType, getValues, setValue]);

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

      {postCurrentType !== 'story' && (
        <InstagramAudioSelector
          label={t(
            'instagram_audio_label',
            'Audio (Reels only - single video)'
          )}
          disabled={!supportsAudio}
          {...register('audio')}
        />
      )}

      {postCurrentType !== 'story' && (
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

      <Checkbox
        icon="ai"
        label={t('label_made_with_ai', 'Made with AI')}
        defaultValue={false}
        {...register('made_with_ai')}
      />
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
