'use client';

import { FC, useCallback, useEffect, useState } from 'react';
import useSWR from 'swr';
import { useCustomProviderFunction } from '@gitroom/frontend/components/launches/helpers/use.custom.provider.function';
import { useIntegration } from '@gitroom/frontend/components/launches/helpers/use.integration';
import { Select } from '@gitroom/react/form/select';
import { useSettings } from '@gitroom/frontend/components/launches/helpers/use.values';
import { useT } from '@gitroom/react/translation/get.transation.service.client';

const useDiscourseCategories = () => {
  const customFunc = useCustomProviderFunction();
  const { integration } = useIntegration();
  const load = useCallback(async () => {
    const data = await customFunc.get('categories');
    return Array.isArray(data) ? data : [];
  }, [customFunc.get]);

  return useSWR<{ id: string; name: string }[]>(
    `discourse-categories-${integration?.id}`,
    load,
    {
      revalidateOnFocus: false,
      revalidateOnReconnect: false,
    }
  );
};

export const DiscourseCategorySelect: FC<{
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
  const { data: categories } = useDiscourseCategories();
  const { getValues } = useSettings();
  const [currentCategory, setCurrentCategory] = useState<string | undefined>();
  const onChangeInner = (event: {
    target: {
      value: string;
      name: string;
    };
  }) => {
    setCurrentCategory(event.target.value);
    onChange(event);
  };
  useEffect(() => {
    const settings = getValues()[name];
    if (settings) {
      setCurrentCategory(settings);
    }
  }, []);
  if (!categories?.length) {
    return null;
  }
  return (
    <Select
      name={name}
      label="Select Category"
      onChange={onChangeInner}
      value={currentCategory}
    >
      <option value="">{t('select_1', '--Select--')}</option>
      {categories.map((category) => (
        <option key={category.id} value={category.id}>
          {category.name}
        </option>
      ))}
    </Select>
  );
};
