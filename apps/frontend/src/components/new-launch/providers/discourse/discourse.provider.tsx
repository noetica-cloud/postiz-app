'use client';

import {
  PostComment,
  withProvider,
} from '@gitroom/frontend/components/new-launch/providers/high.order.provider';
import { FC } from 'react';
import { DiscourseDto } from '@gitroom/nestjs-libraries/dtos/posts/providers-settings/discourse.dto';
import { DiscourseCategorySelect } from '@gitroom/frontend/components/new-launch/providers/discourse/discourse.category.select';
import { useSettings } from '@gitroom/frontend/components/launches/helpers/use.values';
import { Input } from '@gitroom/react/form/input';
const DiscourseComponent: FC = () => {
  const form = useSettings();
  return (
    <div>
      <Input label="Title" {...form.register('title')} />
      <DiscourseCategorySelect {...form.register('category')} />
    </div>
  );
};
export default withProvider({
  minimumCharacters: [],
  SettingsComponent: DiscourseComponent,
  CustomPreviewComponent: undefined,
  dto: DiscourseDto,
  maximumCharacters: 32000,
  postComment: PostComment.ALL,
});
