import { useIntegration } from '@gitroom/frontend/components/launches/helpers/use.integration';
import { useMediaDirectory } from '@gitroom/react/helpers/use.media.directory';
import clsx from 'clsx';
import {
  PreviewMediaFrame,
  PreviewMediaMosaic,
} from '@gitroom/frontend/components/new-launch/preview-media';
import {
  FEED_PREVIEW_FALLBACK_WH,
  FEED_PREVIEW_MAX_WH,
  FEED_PREVIEW_MIN_WH,
  X_PAIR_MOSAIC_WH,
  firstPreviewableMedia,
} from '@gitroom/frontend/components/new-launch/preview-media-aspect';
import { FC } from 'react';
import { textSlicer } from '@gitroom/helpers/utils/count.length';
import { formatChannelHandle } from '@gitroom/frontend/components/channels/channel-handle';
import { useLaunchStore } from '@gitroom/frontend/components/new-launch/store';
import { previewText } from '@gitroom/helpers/utils/strip.html.validation';
import { escape } from 'lodash';
import { sanitizePreviewHtml } from '@gitroom/helpers/utils/sanitize.post.content';
import { ChannelAvatar } from '@gitroom/frontend/components/new-launch/channel.avatar';

export const GeneralPreviewComponent: FC<{
  maximumCharacters?: number;
}> = (props) => {
  const { value: topValue, integration } = useIntegration();
  const current = useLaunchStore((state) => state.current);
  const mediaDir = useMediaDirectory();

  const renderContent = topValue.map((p) => {
    const newContent = previewText(
      p.content.replace(
        /<span.*?data-mention-id="([.\s\S]*?)"[.\s\S]*?>([.\s\S]*?)<\/span>/gi,
        (match, match1, match2) => {
          return `[[[${match2}]]]`;
        }
      )
    );

    const { start, end } = textSlicer(
      integration?.identifier || '',
      props.maximumCharacters || 10000,
      newContent
    );

    const finalValue =
      escape(newContent.slice(start, end)).replace(
        /\[\[\[([.\s\S]*?)]]]/,
        (match, match1) => {
          return `<span class="font-bold font-[arial]" style="color: #ae8afc">${match1}</span>`;
        }
      ) +
      `<mark class="bg-red-500" data-tooltip-id="tooltip" data-tooltip-content="This text will be cropped">` +
      escape(newContent.slice(end)).replace(
        /\[\[\[([.\s\S]*?)]]]/,
        (match, match1) => {
          return `<span class="font-bold font-[arial]" style="color: #ae8afc">${match1}</span>`;
        }
      ) +
      `</mark>`;

    return {
      text: finalValue,
      images: (p.image || []).filter((image) => firstPreviewableMedia([image])),
    };
  });

  return (
    <div className={clsx('w-full p-[15px]')}>
      <div className="w-full h-full relative flex flex-col">
        {renderContent.map((value, index) => (
          <div
            key={`tweet_${index}`}
            className="flex gap-[8px]"
          >
            <div className="relative flex w-[40px] shrink-0 flex-col items-center self-stretch">
              <span className="relative z-[2] shrink-0 rounded-full bg-pqInner">
                <ChannelAvatar
                  integration={
                    integration || {
                      identifier: 'x',
                    }
                  }
                  size={40}
                  rounded="full"
                  badge={!!integration?.identifier}
                  badgeSize={16}
                />
              </span>
              {index !== renderContent.length - 1 && (
                <div
                  data-pq="preview-thread-stem"
                  className="mt-[4px] w-[2px] min-h-[12px] flex-1 rounded-full bg-pqLine"
                />
              )}
            </div>
            <div
              className={clsx(
                'flex min-w-0 flex-1 flex-col gap-[4px]',
                index === renderContent.length - 1 ? 'pb-[12px]' : 'pb-[24px]'
              )}
            >
              <div className="flex">
                <div className="h-[22px] text-[15px] font-[700]">
                  {integration?.name ||
                    (current === 'global' ? 'Global' : '')}
                </div>
                {!!integration?.name && (
                  <div className="text-[15px] text-customColor26 mt-[1px] ms-[2px]">
                    <svg
                      viewBox="0 0 22 22"
                      aria-label="Verified account"
                      role="img"
                      className="max-w-[20px] max-h-[20px] fill-current h-[1.25em]"
                      data-testid="icon-verified"
                    >
                      <g>
                        <path d="M20.396 11c-.018-.646-.215-1.275-.57-1.816-.354-.54-.852-.972-1.438-1.246.223-.607.27-1.264.14-1.897-.131-.634-.437-1.218-.882-1.687-.47-.445-1.053-.75-1.687-.882-.633-.13-1.29-.083-1.897.14-.273-.587-.704-1.086-1.245-1.44S11.647 1.62 11 1.604c-.646.017-1.273.213-1.813.568s-.969.854-1.24 1.44c-.608-.223-1.267-.272-1.902-.14-.635.13-1.22.436-1.69.882-.445.47-.749 1.055-.878 1.688-.13.633-.08 1.29.144 1.896-.587.274-1.087.705-1.443 1.245-.356.54-.555 1.17-.574 1.817.02.647.218 1.276.574 1.817.356.54.856.972 1.443 1.245-.224.606-.274 1.263-.144 1.896.13.634.433 1.218.877 1.688.47.443 1.054.747 1.687.878.633.132 1.29.084 1.897-.136.274.586.705 1.084 1.246 1.439.54.354 1.17.551 1.816.569.647-.016 1.276-.213 1.817-.567s.972-.854 1.245-1.44c.604.239 1.266.296 1.903.164.636-.132 1.22-.447 1.68-.907.46-.46.776-1.044.908-1.681s.075-1.299-.165-1.903c.586-.274 1.084-.705 1.439-1.246.354-.54.551-1.17.569-1.816zM9.662 14.85l-3.429-3.428 1.293-1.302 2.072 2.072 4.4-4.794 1.347 1.246z"></path>
                      </g>
                    </svg>
                  </div>
                )}
                <div className="text-[15px] font-[400] text-customColor27 ms-[4px]">
                  {formatChannelHandle(integration?.display) ||
                    (integration?.name ? '@username' : '')}
                </div>
              </div>
              <div
                dir="auto"
                // `whitespace-pre` plus `text-wrap` reads as "keep the
                // breaks, wrap the lines", but Chrome treats `white-space:
                // pre` as a shorthand that also sets `text-wrap-mode:
                // nowrap`, and it is emitted after `.text-wrap`, so a long
                // line ran off the card. `pre-wrap` is that intent in one
                // property.
                className={clsx('whitespace-pre-wrap', 'preview')}
                dangerouslySetInnerHTML={{
                  __html: sanitizePreviewHtml(value.text),
                }}
              />
              {!!value?.images?.length &&
                (value.images.length === 1 ? (
                  <PreviewMediaFrame
                    className="mt-[12px] rounded-[16px]"
                    src={mediaDir.set(value.images[0].path)}
                    poster={
                      value.images[0].thumbnail
                        ? mediaDir.set(value.images[0].thumbnail)
                        : undefined
                    }
                    minWH={FEED_PREVIEW_MIN_WH}
                    maxWH={FEED_PREVIEW_MAX_WH}
                    fallbackWH={FEED_PREVIEW_FALLBACK_WH}
                  />
                ) : (
                  <PreviewMediaMosaic
                    className="mt-[12px] rounded-[16px]"
                    pairWH={X_PAIR_MOSAIC_WH}
                    gridWH={X_PAIR_MOSAIC_WH}
                    srcs={value.images.map((image) => mediaDir.set(image.path))}
                  />
                ))}
            </div>
          </div>
        ))}
      </div>
    </div>
  );
};
