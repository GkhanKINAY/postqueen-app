'use client';

import { FC, useCallback, useEffect } from 'react';
import useSWR from 'swr';
import {
  PostComment,
  withProvider,
} from '@gitroom/frontend/components/new-launch/providers/high.order.provider';
import { Input } from '@gitroom/react/form/input';
import { FormChoice } from '@gitroom/react/form/form.choice';
import { useSettings } from '@gitroom/frontend/components/launches/helpers/use.values';
import { WordpressPostType } from '@gitroom/frontend/components/new-launch/providers/wordpress/wordpress.post.type';
import { WordpressTerms } from '@gitroom/frontend/components/new-launch/providers/wordpress/wordpress.terms';
import { MediaComponent } from '@gitroom/frontend/components/media/media.component';
import { WordpressDto } from '@gitroom/nestjs-libraries/dtos/posts/providers-settings/wordpress.dto';
import { useCustomProviderFunction } from '@gitroom/frontend/components/launches/helpers/use.custom.provider.function';
import { useIntegration } from '@gitroom/frontend/components/launches/helpers/use.integration';

const statusOptions = [
  { value: 'publish', label: 'Publish' },
  { value: 'draft', label: 'Draft' },
  { value: 'pending', label: 'Pending' },
  { value: 'private', label: 'Private' },
];

// The statuses the connected account may use: a Contributor cannot publish
// (or make a post private), only save a draft or send it for review. Every
// status until it is known, as before.
const useWordpressStatuses = (integrationId?: string) => {
  const { get } = useCustomProviderFunction();
  const load = useCallback(async () => {
    const statuses = await get('publishStatuses');
    return Array.isArray(statuses) && statuses.length
      ? (statuses as string[])
      : undefined;
  }, [get]);

  return useSWR(
    integrationId ? `wordpress-statuses-${integrationId}` : null,
    load,
    {
      revalidateOnFocus: false,
      revalidateIfStale: false,
      revalidateOnReconnect: false,
    }
  );
};

const WordpressSettings: FC = () => {
  const form = useSettings();
  const { integration } = useIntegration();
  const { data: allowed } = useWordpressStatuses(integration?.id);
  // A status the account cannot use becomes Pending review, which WordPress
  // would otherwise refuse when the post went out
  useEffect(() => {
    if (allowed && !allowed.includes(form.getValues('status') || 'publish')) {
      form.setValue('status', 'pending');
    }
  }, [allowed, form]);
  return (
    <>
      <Input label="Title" {...form.register('title')} />
      <WordpressPostType {...form.register('type')} />
      <FormChoice
        name="status"
        icon="status"
        label="Status"
        layout="segment"
        defaultValue="publish"
        options={statusOptions.filter(
          (option) => !allowed || allowed.includes(option.value)
        )}
      />
      <WordpressTerms
        label="Categories"
        func="categoriesList"
        {...form.register('categories')}
      />
      <WordpressTerms
        label="WordPress Tags"
        func="tagsList"
        {...form.register('tags')}
      />
      <MediaComponent
        label="Cover picture"
        description="Add a cover picture"
        {...form.register('main_image')}
      />
    </>
  );
};
export default withProvider({
  postComment: PostComment.COMMENT,
  minimumCharacters: [],
  SettingsComponent: WordpressSettings,
  CustomPreviewComponent: undefined, // WordpressPreview,
  dto: WordpressDto,
  maximumCharacters: 100000,
  inlineImages: true,
});
