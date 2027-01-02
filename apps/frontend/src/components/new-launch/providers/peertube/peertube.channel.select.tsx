'use client';

import { FC, useCallback, useEffect, useState } from 'react';
import useSWR from 'swr';
import { useCustomProviderFunction } from '@gitroom/frontend/components/launches/helpers/use.custom.provider.function';
import { useIntegration } from '@gitroom/frontend/components/launches/helpers/use.integration';
import { Select } from '@gitroom/react/form/select';
import { useSettings } from '@gitroom/frontend/components/launches/helpers/use.values';
import { useT } from '@gitroom/react/translation/get.transation.service.client';

const usePeertubeChannels = () => {
  const customFunc = useCustomProviderFunction();
  const { integration } = useIntegration();
  const load = useCallback(
    async () =>
      (await customFunc.get('channels')) as { id: string; name: string }[],
    [customFunc]
  );
  return useSWR(
    integration?.id ? `peertube-channels-${integration.id}` : null,
    load,
    {
      revalidateOnFocus: false,
    }
  );
};

export const PeertubeChannelSelect: FC<{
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
  const { data: channels } = usePeertubeChannels();
  const { getValues } = useSettings();
  const [currentChannel, setCurrentChannel] = useState<string | undefined>();
  const onChangeInner = (event: {
    target: {
      value: string;
      name: string;
    };
  }) => {
    setCurrentChannel(event.target.value);
    onChange(event);
  };
  useEffect(() => {
    const settings = getValues()[props.name];
    if (settings) {
      setCurrentChannel(settings);
    }
  }, []);
  if (!Array.isArray(channels) || !channels.length) {
    return null;
  }
  return (
    <Select
      name={name}
      label="Select Channel"
      onChange={onChangeInner}
      value={currentChannel}
    >
      <option value="">{t('select_1', '--Select--')}</option>
      {channels.map((channel) => (
        <option key={channel.id} value={channel.id}>
          {channel.name}
        </option>
      ))}
    </Select>
  );
};
