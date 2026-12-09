'use client';

import React, {
  FC,
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
} from 'react';
import { useForm, useWatch, FormProvider } from 'react-hook-form';
import { IsOptional } from 'class-validator';
import { classValidatorResolver } from '@hookform/resolvers/class-validator';
import { useLaunchStore } from '@gitroom/frontend/components/new-launch/store';
import { useShallow } from 'zustand/react/shallow';
import { GeneralPreviewComponent } from '@gitroom/frontend/components/launches/general.preview.component';
import { postHasPreview } from '@gitroom/frontend/components/new-launch/preview-media-aspect';
import { IntegrationContext } from '@gitroom/frontend/components/launches/helpers/use.integration';
import { useExistingData } from '@gitroom/frontend/components/launches/helpers/use.existing.data';
import { useT } from '@gitroom/react/translation/get.transation.service.client';
import { useFetch } from '@gitroom/helpers/utils/custom.fetch';
import useSWR from 'swr';
import { InternalChannels } from '@gitroom/frontend/components/launches/internal.channels';
import { AutomationSelect } from '@gitroom/frontend/components/launches/automation.select.component';
import { useAutomationTypes } from '@gitroom/frontend/components/automations/use.automations';
import { createPortal } from 'react-dom';
import clsx from 'clsx';
import { ChannelAvatar, channelPlatformLabel } from '@gitroom/frontend/components/new-launch/channel.avatar';
import { formatChannelHandle } from '@gitroom/frontend/components/channels/channel-handle';
import { ChevronDownIcon } from '@gitroom/frontend/components/ui/icons';
import { dropEmptyFollowUps } from '@gitroom/helpers/utils/strip.html.validation';

class Empty {
  @IsOptional()
  empty: string;
}

export { PostComment } from '@gitroom/frontend/components/new-launch/providers/post-comment.enum';
import { PostComment } from '@gitroom/frontend/components/new-launch/providers/post-comment.enum';

interface CharacterCondition {
  format: 'no-pictures' | 'with-pictures';
  type: 'post' | 'comment';
  maximumCharacters: number;
}

/** Same three values `/media/generate-image-with-prompt` accepts. */
export type ImageOrientation = 'square' | 'portrait' | 'landscape';

export const withProvider = function <T extends object>(params: {
  comments?: boolean | 'no-media';
  postComment: PostComment;
  minimumCharacters: CharacterCondition[];
  SettingsComponent: FC<{
    values?: any;
  }> | null;
  CustomPreviewComponent?: FC<{
    maximumCharacters?: number;
  }>;
  dto?: any;
  maximumCharacters?: number | ((settings: any) => number);
  /** The shape an AI image should be generated in for this platform's feed. */
  imageOrientation?: ImageOrientation;
  inlineImages?: boolean | ((values: any) => boolean);
  stripLinks?: boolean | ((values: any) => boolean);
}) {
  const {
    postComment,
    SettingsComponent,
    CustomPreviewComponent,
    dto,
    maximumCharacters,
    imageOrientation,
  } = params;

  const Wrapped = forwardRef((props: { id: string }, ref) => {
    const t = useT();
    const fetch = useFetch();
    const {
      current,
      selectedIntegration,
      setCurrent,
      internal,
      global,
      date,
      isGlobal,
      tab,
      setTotalChars,
      justCurrent,
      allIntegrations,
      setPostComment,
      setEditor,
      setInlineImages,
      setStripLinks,
      dummy,
      setChars,
      setComments,
    } = useLaunchStore(
      useShallow((state) => ({
        // A channel edited with the others of its post can have its own time.
        date: state.channelDates[props.id] || state.date,
        tab: state.tab,
        global: state.global,
        dummy: state.dummy,
        internal: state.internal.find((p) => p.integration.id === props.id),
        integrations: state.selectedIntegrations,
        allIntegrations: state.integrations,
        justCurrent: state.current,
        current: state.current === props.id,
        isGlobal: state.current === 'global',
        setCurrent: state.setCurrent,
        setComments: state.setComments,
        setTotalChars: state.setTotalChars,
        setPostComment: state.setPostComment,
        setEditor: state.setEditor,
        setInlineImages: state.setInlineImages,
        setStripLinks: state.setStripLinks,
        setChars: state.setChars,
        selectedIntegration: state.selectedIntegrations.find(
          (p) => p.integration.id === props.id
        ),
      }))
    );
    const [settingsOpen, setSettingsOpen] = useState(false);
    const showSettingsBody = !isGlobal || settingsOpen;
    const settingsCardRef = useRef<HTMLDivElement>(null);

    const revealSettingsCard = useCallback(() => {
      const card = settingsCardRef.current;
      const pane = document.querySelector('#social-content');
      if (!(card instanceof HTMLElement) || !(pane instanceof HTMLElement)) {
        return;
      }
      const paneRect = pane.getBoundingClientRect();
      const cardRect = card.getBoundingClientRect();
      if (cardRect.bottom > paneRect.bottom) {
        pane.scrollBy({ top: cardRect.bottom - paneRect.bottom + 16 });
      }
      const nextTop = card.getBoundingClientRect().top;
      if (nextTop < paneRect.top) {
        pane.scrollBy({ top: nextTop - paneRect.top - 8 });
      }
    }, []);

    const toggleSettings = useCallback(() => {
      setSettingsOpen((open) => {
        const next = !open;
        if (next) {
          requestAnimationFrame(() => {
            requestAnimationFrame(revealSettingsCard);
          });
        }
        return next;
      });
    }, [revealSettingsCard]);

    useEffect(() => {
      if (!setTotalChars) {
        return;
      }

      setChars(
        props.id,
        typeof maximumCharacters === 'number'
          ? maximumCharacters
          : maximumCharacters(
              JSON.parse(
                selectedIntegration.integration.additionalSettings || '[]'
              )
            )
      );

      if (isGlobal) {
        setComments(true);
        setPostComment(PostComment.ALL);
        setTotalChars(0);
        setEditor('normal');
        setInlineImages(false);
      }

      if (current) {
        // Two sources used to answer "can this channel take a comment": this
        // `params.comments` argument, written by hand in each provider's own
        // .tsx, and `!!provider.comment` on the server. They had drifted -
        // seven providers implement no `comment()` and never declared it here -
        // so the server's answer is authoritative for the boolean case now.
        //
        // `'no-media'` stays with the provider: it is a restriction on media
        // *within* a comment, and the server has no equivalent to contradict.
        setComments(
          selectedIntegration?.integration?.canComment === false
            ? false
            : typeof params.comments === 'undefined'
            ? true
            : params.comments
        );
        setEditor(selectedIntegration?.integration.editor);
        setPostComment(postComment);
        setTotalChars(
          typeof maximumCharacters === 'number'
            ? maximumCharacters
            : maximumCharacters(
                JSON.parse(
                  selectedIntegration.integration.additionalSettings || '[]'
                )
              )
        );
      }
      // `canComment` now feeds setComments, so the effect has to re-run when the
      // selected integration object changes rather than only when the tab does.
    }, [
      justCurrent,
      current,
      isGlobal,
      setTotalChars,
      selectedIntegration?.integration?.canComment,
    ]);

    const getInternalPlugs = useCallback(async () => {
      return (
        await fetch(
          `/integrations/${selectedIntegration.integration.identifier}/internal-plugs`
        )
      ).json();
    }, [selectedIntegration.integration.identifier]);
    const { data, isLoading } = useSWR(
      `internal-${selectedIntegration.integration.identifier}`,
      getInternalPlugs,
      {
        revalidateOnReconnect: true,
        // The channel identifier is the key, so switching channel tab inside
        // the composer re-keys. Without this the internal-plugs block vanishes
        // and the settings pane reflows on every tab change.
        keepPreviousData: true,
      }
    );

    // The platform can answer the comments of the post with a comment
    // automation. Never while comment automations are off: the types are
    // not loaded then.
    const { data: automationTypes } = useAutomationTypes();
    const hasAutomations = !!automationTypes?.some(
      (p) => p.identifier === selectedIntegration.integration.identifier
    );

    const value = useMemo(() => {
      if (internal?.integrationValue?.length) {
        return internal.integrationValue;
      }

      return global;
    }, [internal, global, isGlobal]);

    const form = useForm({
      resolver: classValidatorResolver(dto || Empty),
      ...(Object.keys(selectedIntegration.settings).length > 0
        ? { values: { ...selectedIntegration.settings } }
        : {}),
      mode: 'all',
      criteriaMode: 'all',
      reValidateMode: 'onChange',
    });

    useEffect(() => {
      if (Object.keys(form.formState.errors).length > 0) {
        setSettingsOpen(true);
      }
    }, [form.formState.errors]);

    // Media our generators made (an AI image, an AI video, the generator's
    // pictures) ticks this platform's own "Made with AI" label when it is
    // attached; the provider names the label's settings key. Never over the
    // person's choice: a box they clicked stays as they left it, and a post
    // opened for editing keeps what it was saved with for the media it
    // already had. Only media attached since then ticks it.
    const aiLabelSetting = selectedIntegration.integration.aiLabelSetting;
    const existingData = useExistingData();
    const aiMediaIds = useMemo(
      () =>
        value
          .flatMap((item) => item.media || [])
          .filter((media) => media.aiGenerated)
          .map((media) => media.id)
          .join(','),
      [value]
    );
    const aiMediaSeen = useRef<Set<string> | null>(null);
    useEffect(() => {
      const ids = aiMediaIds ? aiMediaIds.split(',') : [];
      if (!aiMediaSeen.current) {
        aiMediaSeen.current = new Set(existingData.integration ? ids : []);
      }
      const seen = aiMediaSeen.current;
      const fresh = ids.filter((id) => !seen.has(id));
      fresh.forEach((id) => seen.add(id));
      if (
        !aiLabelSetting ||
        !fresh.length ||
        form.getFieldState(aiLabelSetting).isTouched ||
        form.getValues(aiLabelSetting) === true
      ) {
        return;
      }
      form.setValue(aiLabelSetting, true, { shouldDirty: true });
    }, [aiMediaIds, aiLabelSetting, existingData.integration, form]);

    const revealChannel = () => {
      setCurrent(props.id);
    };

    // A save that failed on this channel's settings brings it into view, and
    // validates the form so the settings show what is wrong (upstream
    // 003a77eb).
    const fixChannel = () => {
      revealChannel();
      form.trigger();
    };

    // the post settings can turn inline images on, like an X article, and keep
    // the links a channel strips from its other posts
    const values = useWatch({
      control: form.control,
      disabled:
        typeof params.inlineImages !== 'function' &&
        typeof params.stripLinks !== 'function',
    });
    const inlineImages =
      typeof params.inlineImages === 'function'
        ? params.inlineImages(values)
        : !!params.inlineImages;
    useEffect(() => {
      if (current) {
        setInlineImages(inlineImages);
      }
    }, [current, inlineImages, setInlineImages]);

    // every channel tells if its links will be removed, the global editor
    // warns about all of them
    const stripLinks =
      !!selectedIntegration?.integration?.stripLinks &&
      (typeof params.stripLinks === 'function'
        ? params.stripLinks(values)
        : params.stripLinks ?? true);
    useEffect(() => {
      setStripLinks(props.id, stripLinks);
    }, [props.id, stripLinks, setStripLinks]);

    useImperativeHandle(
      ref,
      () => ({
        // manage.modal focus(id, 'fix'|'preview') reads these on the handle.
        // They used to live only on isValid()'s return, so validation toasts
        // never actually switched the editor to the failing channel.
        fix: fixChannel,
        preview: revealChannel,
        isValid: async () => {
          const settings = form.getValues();
          return {
            id: props.id,
            identifier: selectedIntegration.integration.identifier,
            integration: selectedIntegration.integration,
            valid: await form.trigger(),
            err: form.formState.errors,
            settings,
            values: value,
            maximumCharacters:
              typeof maximumCharacters === 'number'
                ? maximumCharacters
                : maximumCharacters(
                    JSON.parse(
                      selectedIntegration.integration.additionalSettings || '[]'
                    )
                  ),
            fix: fixChannel,
            preview: revealChannel,
          };
        },
        getValues: () => {
          return {
            id: props.id,
            identifier: selectedIntegration.integration.identifier,
            values: dropEmptyFollowUps(value),
            settings: form.getValues(),
          };
        },
        trigger: () => {
          return form.trigger();
        },
      }),
      [value, selectedIntegration, setCurrent]
    );

    const settingsIdentity = (
      <>
        <ChannelAvatar
          integration={selectedIntegration.integration}
          size={36}
          badgeSize={14}
          rounded="full"
        />
        <div className="min-w-0 flex-1">
          <div className="truncate text-[13px] font-[600] text-pqText">
            {selectedIntegration?.integration.name}
          </div>
          {!!formatChannelHandle(
            selectedIntegration?.integration.display
          ) && (
            <div className="truncate text-[12px] text-pqMuted">
              {formatChannelHandle(
                selectedIntegration?.integration.display
              )}
            </div>
          )}
        </div>
      </>
    );

    return (
      <IntegrationContext.Provider
        value={{
          date,
          integration: selectedIntegration.integration,
          allIntegrations,
          value: dropEmptyFollowUps(value).map((p) => ({
            id: p.id,
            content: p.content,
            image: p.media,
          })),
        }}
      >
        <FormProvider {...form}>
          <div
            className={clsx(
              // Platform preview is the only raised card. Dark already had no
              // wrapper chrome (`--preview-box-shadow: none`); light used to
              // paint a second white glass around Facebook / Instagram.
              !current && !isGlobal && 'hidden',
              isGlobal && 'mb-[16px] last:mb-0 snap-start'
            )}
            data-preview-channel={props.id}
          >
            {/* Keep identity + body mounted while this card is CSS-hidden
                (`!current && !isGlobal`). Unmounting refetch Instagram/Facebook
                avatars and they come back as a gray circle. */}
            {(tab === 0 ||
                (!SettingsComponent && !data?.internalPlugs?.length)) &&
              postHasPreview(value?.[0]) && (
                <div
                  data-pq="preview-channel-identity"
                  className="flex items-center gap-[10px] border-b border-pqLine py-[10px]"
                >
                  <div className="truncate text-[11px] font-[700] uppercase tracking-[0.06em] text-pqSoft">
                    {channelPlatformLabel(
                      selectedIntegration.integration.identifier
                    )}
                  </div>
                </div>
              )}
            {(current || isGlobal) &&
              (tab === 0 ||
                (!SettingsComponent && !data?.internalPlugs?.length)) &&
              !postHasPreview(value?.[0]) &&
              // Global stacks many channels — one empty hint lives on the parent
              // so we don't repeat "Start writing…" per selected channel.
              !isGlobal && (
                <div>
                  {t(
                    'start_writing_your_post',
                    'Start writing your post for a preview'
                  )}
                </div>
              )}
            {(tab === 0 ||
                (!SettingsComponent && !data?.internalPlugs?.length)) &&
              postHasPreview(value?.[0]) && (
                <div
                  data-pq="preview-channel-body"
                  className="pt-[8px]"
                >
              {CustomPreviewComponent ? (
                <div className="overflow-hidden rounded-[12px] shadow-previewShadow">
                <CustomPreviewComponent
                  maximumCharacters={
                    typeof maximumCharacters === 'number'
                      ? maximumCharacters
                      : maximumCharacters(
                          JSON.parse(
                            selectedIntegration.integration
                              .additionalSettings || '[]'
                          )
                        )
                  }
                />
                </div>
              ) : (
                <GeneralPreviewComponent
                  maximumCharacters={
                    typeof maximumCharacters === 'number'
                      ? maximumCharacters
                      : maximumCharacters(
                          JSON.parse(
                            selectedIntegration.integration
                              .additionalSettings || '[]'
                          )
                        )
                  }
                />
              )}
                </div>
              )}
            {(SettingsComponent ||
              !!data?.internalPlugs?.length ||
              hasAutomations) &&
              createPortal(
                current ? (
                  // Same FormProvider as the global cards. Switching the
                  // portal target (not remounting the form) is what keeps
                  // Post Type / carousel / etc. in sync when you leave a
                  // channel and go back to Global.
                  <div
                    data-id={props.id}
                    data-pq="composer-channel-settings"
                    className="flex flex-col gap-[16px] rounded-[14px] bg-pqInner p-[14px] shadow-[inset_0_0_0_1px_var(--border)]"
                  >
                    {SettingsComponent && <SettingsComponent />}
                    {hasAutomations && !dummy && <AutomationSelect />}
                    {!!data?.internalPlugs?.length && !dummy && (
                      <InternalChannels plugs={data?.internalPlugs} />
                    )}
                  </div>
                ) : (
                  <div
                    ref={settingsCardRef}
                    data-id={props.id}
                    data-pq="composer-channel-settings"
                    className={clsx(
                      isGlobal ? 'block' : 'hidden',
                      'min-w-0 overflow-hidden rounded-[14px] bg-pqInner',
                      showSettingsBody
                        ? 'shadow-[inset_0_0_0_1px_var(--brand)]'
                        : 'shadow-[inset_0_0_0_1px_var(--border)] focus-within:shadow-[inset_0_0_0_1px_var(--brand)]'
                    )}
                  >
                    {isGlobal && (
                      <style>{`#wrapper-settings {display: flex !important} #social-empty {display: block !important;}`}</style>
                    )}
                    <button
                      type="button"
                      aria-expanded={settingsOpen}
                      onClick={toggleSettings}
                      className="flex min-w-0 w-full items-center gap-[10px] px-[14px] py-[12px] text-start outline-none hover:bg-pqHover focus-visible:outline-none"
                    >
                      {settingsIdentity}
                      <ChevronDownIcon
                        rotated={settingsOpen}
                        size={16}
                        className="shrink-0 text-pqMuted"
                      />
                    </button>
                    <div
                      className={clsx(
                        'flex flex-col gap-[16px] px-[14px] pb-[16px]',
                        showSettingsBody && 'border-t border-pqLine pt-[16px]',
                        !showSettingsBody && 'hidden'
                      )}
                    >
                      {SettingsComponent && <SettingsComponent />}
                      {hasAutomations && !dummy && <AutomationSelect />}
                      {!!data?.internalPlugs?.length && !dummy && (
                        <InternalChannels plugs={data?.internalPlugs} />
                      )}
                    </div>
                  </div>
                ),
                document.querySelector(
                  current ? '#composer-quick-settings' : '#social-settings'
                ) || document.createElement('div')
              )}
            {current &&
              !SettingsComponent &&
              !hasAutomations &&
              createPortal(
                <style>{`#wrapper-settings {display: none !important;} #social-empty {display: block !important;}`}</style>,
                document.querySelector('#social-settings') ||
                  document.createElement('div')
              )}
          </div>
        </FormProvider>
      </IntegrationContext.Provider>
    );
  });

  // Expose the settings configuration as static metadata so the preview /
  // mobile settings page can render <SettingsComponent /> in isolation
  // without pulling the launch store + DOM portals.
  (Wrapped as any).__settings = {
    SettingsComponent,
    CustomPreviewComponent,
    dto,
    postComment,
    maximumCharacters,
    imageOrientation,
  };

  return Wrapped;
};

/** Pulls the settings metadata off a withProvider-wrapped component. */
export const getProviderSettingsMeta = (component: unknown) => {
  return (component as any)?.__settings as
    | {
        SettingsComponent: FC<{ values?: any }> | null;
        CustomPreviewComponent?: FC<{ maximumCharacters?: number }>;
        dto?: any;
        postComment: PostComment;
        maximumCharacters?: number | ((settings: any) => number);
        imageOrientation?: ImageOrientation;
      }
    | undefined;
};
