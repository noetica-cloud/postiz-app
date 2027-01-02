'use client';

import {
  PostComment,
  withProvider,
} from '@gitroom/frontend/components/new-launch/providers/high.order.provider';
import { ButtondownDto } from '@gitroom/nestjs-libraries/dtos/posts/providers-settings/buttondown.dto';
import { Input } from '@gitroom/react/form/input';
import { useSettings } from '@gitroom/frontend/components/launches/helpers/use.values';

const SettingsComponent = () => {
  const form = useSettings();

  return <Input label="Subject" {...form.register('subject')} />;
};

export default withProvider({
  postComment: PostComment.POST,
  minimumCharacters: [],
  SettingsComponent: SettingsComponent,
  CustomPreviewComponent: undefined,
  dto: ButtondownDto,
  maximumCharacters: 300000,
  inlineImages: true,
});
