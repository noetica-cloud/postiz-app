'use client';

import {
  PostComment,
  withProvider,
} from '@gitroom/frontend/components/new-launch/providers/high.order.provider';
import { FC } from 'react';
import { HackerNewsDto } from '@gitroom/nestjs-libraries/dtos/posts/providers-settings/hackernews.dto';
import { useSettings } from '@gitroom/frontend/components/launches/helpers/use.values';
import { Input } from '@gitroom/react/form/input';
const HackerNewsComponent: FC = () => {
  const form = useSettings();
  return (
    <div>
      <Input label="Title" {...form.register('title')} />
      <Input label="URL" {...form.register('url')} />
    </div>
  );
};
export default withProvider({
  minimumCharacters: [],
  SettingsComponent: HackerNewsComponent,
  CustomPreviewComponent: undefined,
  dto: HackerNewsDto,
  maximumCharacters: 10000,
  postComment: PostComment.POST,
});
