'use client';

import { FC, useCallback, useEffect, useState } from 'react';
import { useSettings } from '@gitroom/frontend/components/launches/helpers/use.values';
import { useCustomProviderFunction } from '@gitroom/frontend/components/launches/helpers/use.custom.provider.function';
import { useT } from '@gitroom/react/translation/get.transation.service.client';
import { Input } from '@gitroom/react/form/input';
import { Spinner } from '@gitroom/react/ui/spinner';
import { CloseIcon, PlusIcon } from '@gitroom/frontend/components/ui/icons';

const iconButton =
  'grid size-[30px] shrink-0 cursor-pointer place-items-center rounded-[8px] text-pqSoft transition-colors hover:bg-pqHover hover:text-pqText disabled:cursor-default';

interface LocationResult {
  id: string;
  name: string;
  address: string;
}

interface SelectedLocation {
  id: string;
  name: string;
  address?: string;
}

export const TikTokLocationSelector: FC<{
  name: string;
  label: string;
  onChange: (event: {
    target: {
      value: SelectedLocation | undefined;
      name: string;
    };
  }) => void;
}> = (props) => {
  const { onChange, name, label } = props;
  const t = useT();
  const { getValues } = useSettings();
  const customFunc = useCustomProviderFunction();
  const [value, setValue] = useState<SelectedLocation | undefined>();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [results, setResults] = useState<LocationResult[]>([]);
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    const settings = getValues()[name];
    if (settings?.id) {
      setValue(settings);
    }
  }, []);

  const emit = useCallback(
    (newValue: SelectedLocation | undefined) => {
      setValue(newValue);
      onChange({
        target: {
          value: newValue,
          name,
        },
      });
    },
    [onChange, name]
  );

  useEffect(() => {
    if (!open || !query) {
      setResults([]);
      setLoading(false);
      return;
    }
    let cancelled = false;
    setLoading(true);
    const search = setTimeout(async () => {
      try {
        const list = await customFunc.get('locationSearch', { q: query });
        if (!cancelled) {
          setResults(Array.isArray(list) ? list : []);
        }
      } catch (err) {
        if (!cancelled) {
          setResults([]);
        }
      } finally {
        if (!cancelled) {
          setLoading(false);
        }
      }
    }, 500);
    return () => {
      cancelled = true;
      clearTimeout(search);
    };
  }, [query, open]);

  const selectLocation = useCallback(
    (location: LocationResult) => {
      setOpen(false);
      emit({
        id: location.id,
        name: location.name,
        address: location.address,
      });
    },
    [emit]
  );

  const removeLocation = useCallback(() => {
    emit(undefined);
  }, [emit]);

  return (
    <div className="flex flex-col gap-[6px]">
      <div className="text-[14px] font-[500] text-pqMuted">{label}</div>
      {value?.id ? (
        <div className="flex items-center gap-[12px] rounded-[10px] bg-pqInner p-[12px] shadow-[inset_0_0_0_1px_var(--border)]">
          <div className="flex min-w-0 flex-1 flex-col">
            <div className="truncate text-[14px] text-pqText">{value.name}</div>
            {!!value.address && (
              <div className="truncate text-[12px] text-pqSoft">
                {value.address}
              </div>
            )}
          </div>
          <button
            type="button"
            className={iconButton}
            title={t('remove', 'Remove')}
            aria-label={t('remove', 'Remove')}
            onClick={removeLocation}
          >
            <CloseIcon size={16} />
          </button>
        </div>
      ) : !open ? (
        <div>
          <button
            type="button"
            className="inline-flex h-[40px] cursor-pointer items-center gap-[8px] rounded-[10px] bg-pqBtnSimple px-[14px] text-[13.5px] font-[600] text-pqText transition-shadow hover:shadow-[inset_0_0_0_999px_var(--hover)]"
            onClick={() => setOpen(true)}
          >
            <PlusIcon size={14} />
            {t('tiktok_add_location', 'Add location')}
          </button>
        </div>
      ) : (
        <div className="flex flex-col gap-[6px]">
          <div className="flex items-center gap-[6px]">
            <div className="min-w-0 flex-1">
              <Input
                label=""
                name="tiktok_location_search"
                disableForm={true}
                removeError={true}
                placeholder={t('tiktok_search_location', 'Search location')}
                value={query}
                onChange={(e) => setQuery(e.target.value)}
              />
            </div>
            <button
              type="button"
              className="h-[40px] shrink-0 cursor-pointer rounded-[10px] px-[14px] text-[13.5px] font-[600] text-pqMuted transition-colors hover:bg-pqHover hover:text-pqText"
              onClick={() => setOpen(false)}
            >
              {t('cancel', 'Cancel')}
            </button>
          </div>
          {!!query && (
            <div className="flex max-h-[250px] flex-col overflow-y-auto rounded-[10px] bg-pqInner shadow-[inset_0_0_0_1px_var(--border)]">
              {loading ? (
                <div className="flex justify-center p-[12px] text-pqSoft">
                  <Spinner
                  width={18}
                  height={18}
                  label={t('loading', 'Loading...')}
                />
                </div>
              ) : !results.length ? (
                <div className="p-[12px] text-[14px] text-pqSoft">
                  {t('tiktok_no_location_found', 'No location found')}
                </div>
              ) : (
                results.map((location) => (
                  <button
                    type="button"
                    key={location.id}
                    className="flex cursor-pointer flex-col px-[10px] py-[8px] text-start transition-colors hover:bg-pqHover"
                    onClick={() => selectLocation(location)}
                  >
                    <div className="text-[14px] text-pqText">{location.name}</div>
                    {!!location.address && (
                      <div className="text-[12px] text-pqSoft">
                        {location.address}
                      </div>
                    )}
                  </button>
                ))
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
};
