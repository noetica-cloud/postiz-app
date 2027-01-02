'use client';

import {
  PostComment,
  withProvider,
} from '@gitroom/frontend/components/new-launch/providers/high.order.provider';
import { FC } from 'react';
import { useSettings } from '@gitroom/frontend/components/launches/helpers/use.values';
import { MatrixRoomSelect } from '@gitroom/frontend/components/new-launch/providers/matrix/matrix.room.select';
import { MatrixDto } from '@gitroom/nestjs-libraries/dtos/posts/providers-settings/matrix.dto';
const MatrixComponent: FC = () => {
  const form = useSettings();
  return (
    <div>
      <MatrixRoomSelect {...form.register('room')} />
    </div>
  );
};
export default withProvider({
  postComment: PostComment.COMMENT,
  minimumCharacters: [],
  SettingsComponent: MatrixComponent,
  CustomPreviewComponent: undefined,
  dto: MatrixDto,
  maximumCharacters: 10000,
});
