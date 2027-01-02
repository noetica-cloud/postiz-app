'use client';

import { FC, useEffect, useState } from 'react';
import { useCustomProviderFunction } from '@gitroom/frontend/components/launches/helpers/use.custom.provider.function';
import { Select } from '@gitroom/react/form/select';
import { useSettings } from '@gitroom/frontend/components/launches/helpers/use.values';
import { useT } from '@gitroom/react/translation/get.transation.service.client';
export const MatrixRoomSelect: FC<{
  name: string;
  onChange: (event: {
    target: {
      value: string;
      name: string;
    };
  }) => void;
}> = (props) => {
  const { onChange, name } = props;
  const t = useT();
  const customFunc = useCustomProviderFunction();
  const [rooms, setRooms] = useState([]);
  const { getValues } = useSettings();
  const [currentRoom, setCurrentRoom] = useState<string | undefined>();
  const onChangeInner = (event: {
    target: {
      value: string;
      name: string;
    };
  }) => {
    setCurrentRoom(event.target.value);
    onChange(event);
  };
  useEffect(() => {
    customFunc.get('rooms').then((data) => setRooms(data));
    const settings = getValues()[props.name];
    if (settings) {
      setCurrentRoom(settings);
    }
  }, []);
  if (!rooms.length) {
    return null;
  }
  return (
    <Select
      name={name}
      label="Select Room"
      onChange={onChangeInner}
      value={currentRoom}
    >
      <option value="">{t('select_1', '--Select--')}</option>
      {rooms.map((room: any) => (
        <option key={room.id} value={room.id}>
          {room.name}
        </option>
      ))}
    </Select>
  );
};
