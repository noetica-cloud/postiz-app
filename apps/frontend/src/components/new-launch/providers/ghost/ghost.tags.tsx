'use client';

import { FC, useCallback, useEffect, useMemo, useState } from 'react';
import { ReactTags } from 'react-tag-autocomplete';
import { useCustomProviderFunction } from '@gitroom/frontend/components/launches/helpers/use.custom.provider.function';
import { useSettings } from '@gitroom/frontend/components/launches/helpers/use.values';
import { useT } from '@gitroom/react/translation/get.transation.service.client';

export const GhostTags: FC<{
  name: string;
  label: string;
  onChange: (event: {
    target: {
      value: any[];
      name: string;
    };
  }) => void;
}> = (props) => {
  const { onChange, name, label } = props;
  const customFunc = useCustomProviderFunction();
  const { getValues } = useSettings();
  const [tags, setTags] = useState<any[]>([]);
  const [tagValue, setTagValue] = useState<any[]>([]);
  const [suggestions, setSuggestions] = useState<string>('');
  const t = useT();

  const onDelete = useCallback(
    (tagIndex: number) => {
      const modify = tagValue.filter((_, i) => i !== tagIndex);
      setTagValue(modify);
      onChange({
        target: {
          value: modify,
          name,
        },
      });
    },
    [tagValue]
  );
  const onAddition = useCallback(
    (newTag: any) => {
      const modify = [...tagValue, newTag];
      setTagValue(modify);
      onChange({
        target: {
          value: modify,
          name,
        },
      });
    },
    [tagValue]
  );
  useEffect(() => {
    customFunc
      .get('tags')
      .then((data) => setTags(Array.isArray(data) ? data : []))
      .catch(() => setTags([]));
    const settings = getValues()[props.name];
    if (settings) {
      setTagValue(settings);
    }
  }, []);
  // the tags of the site, plus what is being typed: Ghost creates a new tag
  const suggestionsArray = useMemo(() => {
    return [
      ...tags,
      ...(tags.some((tag) => tag.label === suggestions)
        ? []
        : [
            {
              label: suggestions,
              value: suggestions,
            },
          ]),
    ].filter((f) => f.label);
  }, [suggestions, tags]);
  return (
    <div>
      <div className={`text-[14px] mb-[6px]`}>{label}</div>
      <ReactTags
        placeholderText={t('add_a_tag', 'Add a tag')}
        suggestions={suggestionsArray}
        selected={tagValue}
        onAdd={onAddition}
        onInput={setSuggestions}
        onDelete={onDelete}
      />
    </div>
  );
};
