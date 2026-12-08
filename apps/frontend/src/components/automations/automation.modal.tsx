'use client';

import {
  FC,
  KeyboardEvent,
  ReactNode,
  useCallback,
  useMemo,
  useState,
} from 'react';
import clsx from 'clsx';
import {
  FormProvider,
  useFieldArray,
  useForm,
  useFormContext,
  useWatch,
} from 'react-hook-form';
import { array, boolean, object, string } from 'yup';
import { yupResolver } from '@hookform/resolvers/yup';
import { useFetch } from '@gitroom/helpers/utils/custom.fetch';
import { Button } from '@gitroom/react/form/button';
import { Input } from '@gitroom/react/form/input';
import { Select } from '@gitroom/react/form/select';
import { Checkbox } from '@gitroom/react/form/checkbox';
import { FormChoice } from '@gitroom/react/form/form.choice';
import { FormSection } from '@gitroom/react/form/form.section';
import { useToaster } from '@gitroom/react/toaster/toaster';
import { useT } from '@gitroom/react/translation/get.transation.service.client';
import {
  ModalFormActions,
  modalTextareaClass,
  useModals,
} from '@gitroom/frontend/components/layout/new-modal';
import { ChannelPickList } from '@gitroom/frontend/components/launches/channel.pick.list';
import { useIntegrationList } from '@gitroom/frontend/components/launches/helpers/use.integration.list';
import {
  AutomationActionInterface,
  AutomationActionType,
  AutomationInterface,
  AutomationMatch,
  AutomationTypeInterface,
} from '@gitroom/frontend/components/automations/use.automations';

// A starting point for a new comment automation: a copy of another one, or
// the composer's "posts you pick".
export interface AutomationDraft {
  name?: string;
  match?: AutomationMatch;
  keywords?: string[];
  exclude?: string[];
  reply?: string[];
  dm?: string[];
  channels?: string[];
  scope?: 'posts' | 'channels';
}

const MAX_WORDS = 50;
const MAX_VARIATIONS = 10;

const Note: FC<{ children: ReactNode }> = ({ children }) => (
  <div className="text-[12.5px] leading-[1.45] text-pqMuted">{children}</div>
);

const ErrorLine: FC<{ message?: string }> = ({ message }) =>
  message ? (
    <div role="alert" className="text-[12.5px] text-pqDanger">
      {message}
    </div>
  ) : null;

// Words typed one by one; Enter or a comma adds one.
const WordsInput: FC<{
  name: 'keywords' | 'exclude';
  label: string;
  placeholder: string;
}> = ({ name, label, placeholder }) => {
  const t = useT();
  const form = useFormContext();
  const watched: string[] | undefined = useWatch({
    control: form.control,
    name,
  });
  const words = useMemo(() => watched || [], [watched]);
  const [text, setText] = useState('');

  const save = useCallback(
    (next: string[]) =>
      form.setValue(name, next, { shouldValidate: true, shouldDirty: true }),
    [form, name],
  );

  const add = useCallback(
    (raw: string) => {
      const next = [...words];
      for (const word of raw.split(',').map((p) => p.trim().slice(0, 100))) {
        if (
          word &&
          next.length < MAX_WORDS &&
          !next.some((p) => p.toLowerCase() === word.toLowerCase())
        ) {
          next.push(word);
        }
      }
      setText('');
      if (next.length !== words.length) {
        save(next);
      }
    },
    [words, save],
  );

  const remove = useCallback(
    (word: string) => save(words.filter((p) => p !== word)),
    [words, save],
  );

  const onKeyDown = useCallback(
    (event: KeyboardEvent<HTMLInputElement>) => {
      if (event.key === 'Enter' || event.key === ',') {
        event.preventDefault();
        add(text);
      } else if (event.key === 'Backspace' && !text && words.length) {
        remove(words[words.length - 1]);
      }
    },
    [text, words, add, remove],
  );

  return (
    <div className="flex flex-col gap-[6px]">
      <div className="text-[14px] text-pqMuted">{label}</div>
      <div className="flex min-h-[44px] flex-wrap items-center gap-[6px] rounded-[10px] bg-pqTableHeader px-[8px] py-[6px] shadow-[inset_0_0_0_1px_var(--border)] focus-within:shadow-[inset_0_0_0_1px_var(--brand)]">
        {words.map((word) => (
          <span
            key={word}
            className="flex h-[28px] max-w-full items-center gap-[2px] rounded-[7px] bg-pqSettings pe-[2px] ps-[9px] text-[12.5px] font-[600] text-pqText"
          >
            <span className="truncate">{word}</span>
            <button
              type="button"
              onClick={() => remove(word)}
              aria-label={t('remove', 'Remove')}
              className="grid h-[24px] w-[24px] shrink-0 place-items-center rounded-[5px] text-pqMuted hover:bg-pqHover hover:text-pqText"
            >
              <svg viewBox="0 0 24 24" width="11" height="11" fill="none">
                <path
                  d="M6 6l12 12M18 6 6 18"
                  stroke="currentColor"
                  strokeWidth="2"
                  strokeLinecap="round"
                />
              </svg>
            </button>
          </span>
        ))}
        <input
          aria-label={label}
          value={text}
          onChange={(event) =>
            event.target.value.includes(',')
              ? add(event.target.value)
              : setText(event.target.value)
          }
          onKeyDown={onKeyDown}
          onBlur={() => add(text)}
          placeholder={words.length ? '' : placeholder}
          className="h-[28px] min-w-[140px] flex-1 bg-transparent px-[4px] text-[14px] text-pqText outline-none placeholder:text-pqSoft"
        />
      </div>
    </div>
  );
};

// The messages of an action: one of them is picked at random every time.
const Messages: FC<{
  name: AutomationActionType;
  action: AutomationActionInterface;
  placeholder: string;
}> = ({ name, action, placeholder }) => {
  const t = useT();
  const form = useFormContext();
  const { fields, append, remove } = useFieldArray({
    control: form.control,
    name,
  });
  const values: { value: string }[] =
    useWatch({ control: form.control, name }) || [];
  const errors = (form.formState.errors as any)?.[name];

  return (
    <div className="flex flex-col gap-[10px]">
      {fields.map((field, index) => {
        const length = values[index]?.value?.length || 0;
        const error = errors?.[index]?.value?.message;
        return (
          <div key={field.id} className="flex flex-col gap-[4px]">
            <textarea
              {...form.register(`${name}.${index}.value`)}
              placeholder={placeholder}
              maxLength={action.maxLength}
              rows={3}
              aria-invalid={!!error}
              aria-label={t(
                'comment_automation_message_number',
                'Message {{number}}',
                {
                  number: index + 1,
                },
              )}
              className={clsx(
                modalTextareaClass,
                'min-h-[84px]',
                error && 'shadow-[inset_0_0_0_1px_var(--danger)]',
              )}
            />
            <div className="flex items-center gap-[8px] text-[12px]">
              <div className="min-w-0 flex-1">
                <ErrorLine message={error} />
              </div>
              {fields.length > 1 && (
                <button
                  type="button"
                  onClick={() => remove(index)}
                  className="text-pqMuted hover:text-pqText hover:underline"
                >
                  {t('remove', 'Remove')}
                </button>
              )}
              <span
                className={clsx(
                  'tabular-nums',
                  length > action.maxLength * 0.9
                    ? 'font-[600] text-pqText'
                    : 'text-pqSoft',
                )}
              >
                {length}/{action.maxLength}
              </span>
            </div>
          </div>
        );
      })}
      {fields.length < MAX_VARIATIONS && (
        <div className="flex flex-wrap items-center gap-[10px]">
          <button
            type="button"
            onClick={() => append({ value: '' })}
            className="h-[30px] rounded-pqSm bg-pqBtnSimple px-[12px] text-[12.5px] font-[600] text-pqText hover:bg-pqHover"
          >
            {t('comment_automation_add_variation', 'Add a variation')}
          </button>
          <Note>
            {t(
              'comment_automation_variations_help',
              'One is picked at random every time, so the answers do not all look the same.',
            )}
          </Note>
        </div>
      )}
    </div>
  );
};

// An action of the automation, turned on and off with its checkbox.
const ActionSection: FC<{
  name: AutomationActionType;
  action: AutomationActionInterface;
  title: string;
  description: string;
  placeholder: string;
  notes: string[];
}> = ({ name, action, title, description, placeholder, notes }) => {
  const form = useFormContext();
  const on = useWatch({ control: form.control, name: `${name}On` });

  return (
    <div className="flex flex-col gap-[10px] rounded-[10px] bg-pqInner p-[12px] shadow-[inset_0_0_0_1px_var(--border)]">
      <Checkbox
        name={`${name}On`}
        label={title}
        onChange={(event) => {
          if (event.target.value && !form.getValues(name)?.length) {
            form.setValue(name, [{ value: '' }]);
          }
          // the checkbox stores its value right after this call
          setTimeout(() => form.trigger('dmOn'));
        }}
      />
      <div className="ps-[28px]">
        <Note>{description}</Note>
      </div>
      {on && (
        <div className="flex flex-col gap-[8px] ps-[28px]">
          <Messages name={name} action={action} placeholder={placeholder} />
          {notes.map((note) => (
            <Note key={note}>{note}</Note>
          ))}
        </div>
      )}
    </div>
  );
};

export const AutomationModal: FC<{
  type: AutomationTypeInterface;
  automation?: AutomationInterface;
  draft?: AutomationDraft;
  // the list again; awaited, so `onSaved` can pick an id the list has
  reload: () => unknown;
  // the comment automation was saved, with its id
  onSaved?: (id: string) => void;
}> = ({ type, automation, draft, reload, onSaved }) => {
  const t = useT();
  const fetch = useFetch();
  const toaster = useToaster();
  const modal = useModals();
  const { data: integrations } = useIntegrationList();

  const reply = type.actions.find((p) => p.type === 'reply');
  const dm = type.actions.find((p) => p.type === 'dm');

  const schema = useMemo(() => {
    const messages = (action?: AutomationActionInterface) =>
      array().of(
        object({
          value: string()
            .trim()
            .required(
              t(
                'comment_automation_message_required',
                'A message can not be empty',
              ),
            )
            .max(
              action?.maxLength || 100000,
              t(
                'comment_automation_message_too_long',
                'Up to {{count}} characters',
                {
                  count: action?.maxLength,
                },
              ),
            ),
        }),
      );
    return object({
      name: string().trim().max(100),
      match: string().required(),
      keywords: array()
        .of(string())
        .when('match', {
          is: (match: string) => match !== 'any',
          then: (p) =>
            p.min(
              1,
              t('comment_automation_add_keyword', 'Add at least one keyword'),
            ),
        }),
      exclude: array().of(string()),
      scope: string().required(),
      channels: array()
        .of(string())
        .when('scope', {
          is: 'channels',
          then: (p) =>
            p.min(
              1,
              t('pick_at_least_one_channel', 'Pick at least one channel.'),
            ),
        }),
      replyOn: boolean(),
      dmOn: boolean().test(
        'one-action',
        t(
          'comment_automation_one_action',
          'Add a public reply, a private message or both',
        ),
        (value, context) => !!value || !!context.parent?.replyOn,
      ),
      reply: array().when('replyOn', {
        is: true,
        then: () => messages(reply),
      }),
      dm: array().when('dmOn', {
        is: true,
        then: () => messages(dm),
      }),
    });
  }, [dm, reply, t]);

  const start = {
    name: automation?.name || draft?.name || '',
    match: automation?.trigger?.match || draft?.match || 'word',
    keywords: automation?.trigger?.keywords || draft?.keywords || [],
    exclude: automation?.trigger?.exclude || draft?.exclude || [],
    reply: automation?.reply || draft?.reply || [],
    dm: automation?.dm || draft?.dm || [],
    channels: automation?.channels || draft?.channels || [],
  };
  // a copy keeps the actions it has, a new one starts with both
  const startsOn = (values: string[]) =>
    automation || draft?.reply || draft?.dm ? !!values.length : true;

  const form = useForm<any>({
    resolver: yupResolver(schema) as any,
    values: {
      ...start,
      scope: draft?.scope || (start.channels.length ? 'channels' : 'posts'),
      reply: (start.reply.length ? start.reply : ['']).map((value) => ({
        value,
      })),
      dm: (start.dm.length ? start.dm : ['']).map((value) => ({ value })),
      replyOn: !!reply && startsOn(start.reply),
      dmOn: !!dm && startsOn(start.dm),
    },
    mode: 'onTouched',
  });

  const match: AutomationMatch = useWatch({
    control: form.control,
    name: 'match',
  });
  const keywords: string[] =
    useWatch({ control: form.control, name: 'keywords' }) || [];
  const scope = useWatch({ control: form.control, name: 'scope' });
  const channels: string[] =
    useWatch({ control: form.control, name: 'channels' }) || [];
  const [showExclude, setShowExclude] = useState(!!start.exclude.length);

  const platformChannels = useMemo(
    () =>
      (integrations || []).filter(
        (p: any) => p.identifier === type.identifier && !p.disabled,
      ),
    [integrations, type.identifier],
  );

  const setChannels = useCallback(
    (next: string[]) =>
      form.setValue('channels', next, {
        shouldValidate: true,
        shouldDirty: true,
      }),
    [form],
  );

  // the name it gets when none is typed
  const automaticName = useCallback(
    (values: { match: AutomationMatch; keywords: string[] }) =>
      (values.match === 'any' || !values.keywords.length
        ? t('comment_automation_any_comment', 'Any comment')
        : t('comment_automation_with_keywords', 'Comments with {{keywords}}', {
            keywords: values.keywords.slice(0, 3).join(', '),
            interpolation: { escapeValue: false },
          })
      ).slice(0, 100),
    [t],
  );

  const [saving, setSaving] = useState<'live' | 'paused' | ''>('');
  const save = useCallback(
    async (activate: boolean, values: any) => {
      const response = await fetch(
        automation?.id ? `/automations/${automation.id}` : '/automations',
        {
          method: automation?.id ? 'PUT' : 'POST',
          body: JSON.stringify({
            name: values.name?.trim() || automaticName(values),
            platform: type.identifier,
            trigger: {
              match: values.match,
              keywords: values.match === 'any' ? [] : values.keywords,
              exclude: values.exclude,
            },
            reply: values.replyOn
              ? (values.reply || []).map((p: any) => p.value)
              : [],
            dm: values.dmOn ? (values.dm || []).map((p: any) => p.value) : [],
            channels: values.scope === 'channels' ? values.channels : [],
            // a new one is saved live or paused at once, an edit keeps its
            // status
            ...(automation?.id ? {} : { activated: activate }),
          }),
        },
      );

      if (!response.ok) {
        const { message } = await response.json().catch(() => ({}));
        toaster.show(
          typeof message === 'string'
            ? message
            : t(
                'comment_automation_not_saved',
                'Could not save the comment automation',
              ),
          'warning',
        );
        return;
      }

      const saved = await response.json().catch(() => ({}));
      const id: string = automation?.id || saved?.id;
      toaster.show(
        automation?.id
          ? t('comment_automation_updated', 'Comment automation updated')
          : activate
            ? t(
                'comment_automation_created_live',
                'Comment automation created, it is live',
              )
            : t(
                'comment_automation_created_paused',
                'Comment automation saved, it is paused',
              ),
        'success',
      );
      await reload();
      if (id) {
        onSaved?.(id);
      }
      modal.closeCurrent();
    },
    [
      automaticName,
      automation?.id,
      fetch,
      modal,
      onSaved,
      reload,
      t,
      toaster,
      type.identifier,
    ],
  );

  const submit = useCallback(
    (activate: boolean) => async (values: any) => {
      setSaving(activate ? 'live' : 'paused');
      try {
        await save(activate, values);
      } finally {
        setSaving('');
      }
    },
    [save],
  );

  const errors = form.formState.errors as any;

  return (
    <FormProvider {...form}>
      <form
        onSubmit={form.handleSubmit(submit(true))}
        className="flex flex-col gap-[14px]"
      >
        <FormSection>
          <FormChoice
            name="scope"
            label={t('comment_automation_runs_on', 'Runs on')}
            layout="segment"
            options={[
              {
                value: 'posts',
                label: t(
                  'comment_automation_on_picked_posts',
                  'Posts you pick',
                ),
              },
              {
                value: 'channels',
                label: t(
                  'comment_automation_on_every_post',
                  'Every post of its channels',
                ),
              },
            ]}
          />
          {scope === 'channels' ? (
            <>
              <div className="overflow-hidden rounded-pqMd border border-pqBorder bg-pqInner">
                <ChannelPickList
                  integrations={platformChannels}
                  selectedIds={channels}
                  onToggle={(id) =>
                    setChannels(
                      channels.includes(id)
                        ? channels.filter((p) => p !== id)
                        : [...channels, id],
                    )
                  }
                  onSelectAll={(visible) =>
                    setChannels([
                      ...new Set([...channels, ...visible.map((p) => p.id)]),
                    ])
                  }
                  onClear={() => setChannels([])}
                />
              </div>
              <Note>
                {t(
                  'comment_automation_channels_note',
                  'Also posts published outside PostQueen. A post with its own comment automation uses that one.',
                )}
              </Note>
            </>
          ) : (
            <Note>
              {t(
                'comment_automation_posts_note',
                'Pick it on a post in the composer when you schedule it.',
              )}
            </Note>
          )}
          <ErrorLine message={errors?.channels?.message} />
        </FormSection>

        <FormSection
          title={t('comment_automation_when', 'When someone comments')}
        >
          <Select
            label={t('comment_automation_match', 'The comment')}
            name="match"
            hideErrors={true}
          >
            <option value="word">
              {t(
                'comment_automation_match_word',
                'Has a keyword as a whole word',
              )}
            </option>
            <option value="contains">
              {t('comment_automation_match_contains', 'Has a keyword anywhere')}
            </option>
            <option value="exact">
              {t('comment_automation_match_exact', 'Is exactly a keyword')}
            </option>
            <option value="any">
              {t('comment_automation_any_comment', 'Any comment')}
            </option>
          </Select>
          {match !== 'any' && (
            <WordsInput
              name="keywords"
              label={t('comment_automation_keywords', 'Keywords')}
              placeholder={t(
                'comment_automation_keywords_placeholder',
                'Type a keyword like LINK and press Enter',
              )}
            />
          )}
          <ErrorLine message={errors?.keywords?.message} />
          {showExclude ? (
            <WordsInput
              name="exclude"
              label={t(
                'comment_automation_exclude',
                'Ignore comments with these words',
              )}
              placeholder={t(
                'comment_automation_exclude_placeholder',
                'spam, scam',
              )}
            />
          ) : (
            <button
              type="button"
              onClick={() => setShowExclude(true)}
              className="h-[30px] self-start rounded-pqSm bg-pqBtnSimple px-[12px] text-[12.5px] font-[600] text-pqText hover:bg-pqHover"
            >
              {t(
                'comment_automation_exclude',
                'Ignore comments with these words',
              )}
            </button>
          )}
          <Note>
            {t(
              'comment_automation_matching_help',
              'Upper and lower case do not matter. A person gets it once a day at most.',
            )}
          </Note>
        </FormSection>

        <FormSection title={t('comment_automation_then', 'Then they get')}>
          {!!reply && (
            <ActionSection
              name="reply"
              action={reply}
              title={t('comment_automation_sends_reply', 'Public reply')}
              description={t(
                'comment_automation_reply_description',
                'A reply under the comment, everyone can see it.',
              )}
              placeholder={t(
                'comment_automation_reply_placeholder',
                'Thank you! Check your messages',
              )}
              notes={
                !reply.linksClickable
                  ? [
                      t(
                        'comment_automation_links_not_clickable',
                        'Links in replies are not clickable on this platform. Send the link in the private message.',
                      ),
                    ]
                  : []
              }
            />
          )}
          {!!dm && (
            <ActionSection
              name="dm"
              action={dm}
              title={t('comment_automation_sends_dm', 'Private message')}
              description={t(
                'comment_automation_dm_description',
                'Sent to the person who commented.',
              )}
              placeholder={t(
                'comment_automation_dm_placeholder',
                'Hi! Here is the link you asked for: https://',
              )}
              notes={[
                t(
                  'comment_automation_dm_note',
                  'Sent once per comment, within 7 days of it. People can answer STOP to get no more of them.',
                ),
              ]}
            />
          )}
          <ErrorLine message={errors?.dmOn?.message} />
        </FormSection>

        <Input
          label={t('name', 'Name')}
          name="name"
          placeholder={automaticName({ match, keywords })}
        />

        <ModalFormActions onCancel={() => modal.closeCurrent()}>
          {automation ? (
            <Button
              type="submit"
              loading={!!saving}
              className="h-[40px] shrink-0 rounded-[10px] px-[18px] text-[13.5px] font-[600]"
            >
              {t('save', 'Save')}
            </Button>
          ) : (
            <>
              <Button
                variant="outline"
                loading={saving === 'paused'}
                disabled={!!saving}
                onClick={form.handleSubmit(submit(false))}
                className="h-[40px] shrink-0 rounded-[10px] px-[18px] text-[13.5px] font-[600]"
              >
                {t('comment_automation_save_paused', 'Save as paused')}
              </Button>
              <Button
                type="submit"
                loading={saving === 'live'}
                disabled={!!saving}
                className="h-[40px] shrink-0 rounded-[10px] px-[18px] text-[13.5px] font-[600]"
              >
                {t('comment_automation_save_live', 'Save and turn on')}
              </Button>
            </>
          )}
        </ModalFormActions>
      </form>
    </FormProvider>
  );
};
