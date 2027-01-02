'use client';

import { FC } from 'react';
import {
  PostComment,
  withProvider,
} from '@gitroom/frontend/components/new-launch/providers/high.order.provider';
import { GhostDto } from '@gitroom/nestjs-libraries/dtos/posts/providers-settings/ghost.dto';
import { Input } from '@gitroom/react/form/input';
import { useSettings } from '@gitroom/frontend/components/launches/helpers/use.values';
import { GhostTags } from '@gitroom/frontend/components/new-launch/providers/ghost/ghost.tags';

const GhostSettings: FC = () => {
  const form = useSettings();
  return (
    <>
      <Input label="Title" {...form.register('title')} />
      <Input label="Canonical URL" {...form.register('canonical_url')} />
      <div>
        <GhostTags
          label="Tags"
          {...form.register('tags', {
            value: [],
          })}
        />
      </div>
    </>
  );
};
export default withProvider({
  postComment: PostComment.POST,
  minimumCharacters: [],
  SettingsComponent: GhostSettings,
  CustomPreviewComponent: undefined,
  dto: GhostDto,
  maximumCharacters: 100000,
});
