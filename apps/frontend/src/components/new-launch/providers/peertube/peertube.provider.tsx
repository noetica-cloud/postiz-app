'use client';

import {
  PostComment,
  withProvider,
} from '@gitroom/frontend/components/new-launch/providers/high.order.provider';
import { FC } from 'react';
import { PeertubeDto } from '@gitroom/nestjs-libraries/dtos/posts/providers-settings/peertube.dto';
import { useSettings } from '@gitroom/frontend/components/launches/helpers/use.values';
import { Input } from '@gitroom/react/form/input';
import { MediumTags } from '@gitroom/frontend/components/new-launch/providers/medium/medium.tags';
import { PeertubeChannelSelect } from '@gitroom/frontend/components/new-launch/providers/peertube/peertube.channel.select';
const PeertubeComponent: FC = () => {
  const form = useSettings();
  return (
    <div>
      <Input label="Title" {...form.register('title')} maxLength={120} />
      <PeertubeChannelSelect {...form.register('channel')} />
      <MediumTags label="Tags" {...form.register('tags')} />
    </div>
  );
};
export default withProvider({
  postComment: PostComment.POST,
  comments: false,
  minimumCharacters: [],
  SettingsComponent: PeertubeComponent,
  CustomPreviewComponent: undefined,
  dto: PeertubeDto,
  maximumCharacters: 10000,
});
