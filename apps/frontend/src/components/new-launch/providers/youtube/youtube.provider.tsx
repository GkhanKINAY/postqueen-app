'use client';

import { FC, useMemo } from 'react';
import { useWatch } from 'react-hook-form';
import {
  PostComment,
  withProvider,
} from '@gitroom/frontend/components/new-launch/providers/high.order.provider';
import {
  YoutubeSettingsDto,
  YOUTUBE_CHANNEL_MADE_FOR_KIDS,
} from '@gitroom/nestjs-libraries/dtos/posts/providers-settings/youtube.settings.dto';
import { useSettings } from '@gitroom/frontend/components/launches/helpers/use.values';
import { Input } from '@gitroom/react/form/input';
import { YoutubeTags } from '@gitroom/frontend/components/new-launch/providers/youtube/youtube.tags';
import { useT } from '@gitroom/react/translation/get.transation.service.client';
import { FormChoice } from '@gitroom/react/form/form.choice';
import { Checkbox } from '@gitroom/react/form/checkbox';
import { YoutubePreview } from '@gitroom/frontend/components/new-launch/providers/youtube/youtube.preview';
import { useIntegration } from '@gitroom/frontend/components/launches/helpers/use.integration';
import { publishedText } from '@gitroom/helpers/utils/strip.html.validation';
const type = [
  {
    label: 'Public',
    value: 'public',
    icon: 'globe' as const,
  },
  {
    label: 'Private',
    value: 'private',
    icon: 'lock' as const,
  },
  {
    label: 'Unlisted',
    value: 'unlisted',
    icon: 'visibility' as const,
  },
];

const madeForKids = [
  {
    label: 'No',
    value: 'no',
  },
  {
    label: 'Yes',
    value: 'yes',
  },
];
const YoutubeSettings: FC = () => {
  const t = useT();
  const { register, control, setValue } = useSettings();
  const { value, integration } = useIntegration();
  // The channel's own "made for kids" answer, as YouTube gave it when the
  // channel was picked. A channel YouTube said nothing about starts with no
  // answer, which the server refuses until the person picks one: left out,
  // a video would take the channel's setting unseen.
  const madeForKidsDefault = useMemo(() => {
    try {
      const kept = JSON.parse(integration?.additionalSettings || '[]').find(
        (setting: any) => setting?.title === YOUTUBE_CHANNEL_MADE_FOR_KIDS
      );
      return typeof kept?.value === 'boolean' ? (kept.value ? 'yes' : 'no') : '';
    } catch {
      return '';
    }
  }, [integration?.additionalSettings]);
  // The thumbnail is set from the media settings now. An older post may still
  // carry one here, and it wins over the media thumbnail
  const thumbnail = useWatch({ control, name: 'thumbnail' });
  // The post text is the video description (snippet.description), cleaned
  // the way it is when it is posted. YouTube's Required Minimum Functionality
  // wants it shown next to the other video fields.
  const description = useMemo(() => {
    const content = value?.[0]?.content || '';
    return publishedText('normal', content).trim();
  }, [value]);
  return (
    <div className="flex flex-col gap-[16px]">
      <Input
        label="Title"
        placeholder="Video title"
        {...register('title')}
        maxLength={100}
      />
      <div className="flex flex-col gap-[5px]">
        <div className="text-[14px] font-[500] text-pqMuted">
          {t('label_description', 'Description')}
        </div>
        {!!description && (
          <div
            dir="auto"
            className="line-clamp-3 whitespace-pre-line break-words rounded-[10px] bg-pqSettings px-[12px] py-[10px] text-[14px] text-pqText"
          >
            {description}
          </div>
        )}
        <div className="text-[12px] leading-[1.45] text-pqMuted">
          {t(
            'youtube_description_is_post_text',
            'Your post text is the video description. Edit it in the editor.'
          )}
        </div>
      </div>
      <FormChoice
        name="type"
        icon="visibility"
        label="Privacy Status"
        translationKey="label_privacy_status"
        layout="segment"
        defaultValue="public"
        options={type}
      />
      <FormChoice
        name="selfDeclaredMadeForKids"
        icon="kids"
        label="Made for kids"
        layout="segment"
        defaultValue={madeForKidsDefault}
        options={madeForKids}
      />
      <YoutubeTags label="Tags" {...register('tags')} />
      {/* YouTube's altered or synthetic content disclosure
          (status.containsSyntheticMedia). */}
      <Checkbox
        icon="ai"
        label={t(
          'youtube_made_with_ai',
          'Made with AI (realistic altered or synthetic content)'
        )}
        defaultValue={false}
        {...register('made_with_ai')}
      />
      {/* YouTube's paid promotion disclosure
          (paidProductPlacementDetails.hasPaidProductPlacement). */}
      <Checkbox
        icon="partnership"
        label={t('youtube_paid_promotion', 'Includes paid promotion')}
        defaultValue={false}
        {...register('paid_product_placement')}
      />
      {!!thumbnail?.path && (
        <div className="flex items-center gap-[10px] text-[12.5px] leading-[1.5] text-pqMuted">
          <div className="flex-1">
            {t(
              'youtube_thumbnail_overrides_media',
              'This post has a YouTube-specific thumbnail, which overrides the thumbnail set in the media settings.'
            )}
          </div>
          <button
            type="button"
            onClick={() =>
              setValue('thumbnail', undefined, { shouldDirty: true })
            }
            className="shrink-0 cursor-pointer font-[600] text-pqDanger hover:underline"
          >
            {t('remove', 'Remove')}
          </button>
        </div>
      )}
    </div>
  );
};
export default withProvider({
  imageOrientation: 'landscape',
  postComment: PostComment.COMMENT,
  // YouTube comments are text only
  comments: 'no-media',
  minimumCharacters: [],
  SettingsComponent: YoutubeSettings,
  CustomPreviewComponent: YoutubePreview,
  dto: YoutubeSettingsDto,
  maximumCharacters: 5000,
});
