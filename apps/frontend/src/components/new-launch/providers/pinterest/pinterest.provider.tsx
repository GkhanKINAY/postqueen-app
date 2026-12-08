'use client';

import { FC } from 'react';
import {
  PostComment,
  withProvider,
} from '@gitroom/frontend/components/new-launch/providers/high.order.provider';
import { useSettings } from '@gitroom/frontend/components/launches/helpers/use.values';
import { PinterestBoard } from '@gitroom/frontend/components/new-launch/providers/pinterest/pinterest.board';
import { PinterestSettingsDto } from '@gitroom/nestjs-libraries/dtos/posts/providers-settings/pinterest.dto';
import { Input } from '@gitroom/react/form/input';
import { ColorPicker } from '@gitroom/react/form/color.picker';
import { PinterestPreview } from '@gitroom/frontend/components/new-launch/providers/pinterest/pinterest.preview';
import { Checkbox } from '@gitroom/react/form/checkbox';
import { useT } from '@gitroom/react/translation/get.transation.service.client';
const PinterestSettings: FC = () => {
  const t = useT();
  const { register, control } = useSettings();
  return (
    <div className="flex flex-col">
      <Input label={'Title'} placeholder="Pin title" {...register('title')} />
      <Input
        label={'Link'}
        placeholder="https://"
        {...register('link')}
      />
      <PinterestBoard {...register('board')} />
      <ColorPicker
        label="Select Pin Color"
        name="dominant_color"
        enabled={false}
        canBeCancelled={true}
      />
      <Checkbox
        icon="ai"
        label={t('label_made_with_ai', 'Made with AI')}
        defaultValue={false}
        {...register('made_with_ai')}
      />
    </div>
  );
};
export default withProvider({
  imageOrientation: 'portrait',
  postComment: PostComment.COMMENT,
  minimumCharacters: [],
  comments: false,
  SettingsComponent: PinterestSettings,
  CustomPreviewComponent: PinterestPreview,
  dto: PinterestSettingsDto,
  maximumCharacters: 800,
});
