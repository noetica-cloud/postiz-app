'use client';

import {
  PostComment,
  withProvider,
} from '@gitroom/frontend/components/new-launch/providers/high.order.provider';
import { FC } from 'react';
import { MisskeyDto } from '@gitroom/nestjs-libraries/dtos/posts/providers-settings/misskey.dto';
import { useSettings } from '@gitroom/frontend/components/launches/helpers/use.values';
import { Select } from '@gitroom/react/form/select';
const MisskeyComponent: FC = () => {
  const form = useSettings();
  return (
    <div>
      <Select label="Visibility" {...form.register('visibility')}>
        <option value="public">Public</option>
        <option value="home">Home</option>
        <option value="followers">Followers</option>
      </Select>
    </div>
  );
};
export default withProvider({
  postComment: PostComment.POST,
  minimumCharacters: [],
  SettingsComponent: MisskeyComponent,
  CustomPreviewComponent: undefined,
  dto: MisskeyDto,
  maximumCharacters: 3000,
});
