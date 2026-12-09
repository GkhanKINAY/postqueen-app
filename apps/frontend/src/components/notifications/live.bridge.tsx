'use client';

import EventEmitter from 'events';
import { useEffect, useRef } from 'react';
import { useVariables } from '@gitroom/react/helpers/variable.context';
import { showToast } from '@gitroom/react/toaster/toaster';
import { useT } from '@gitroom/react/translation/get.transation.service.client';
import {
  actionLabel,
  splitNotificationContent,
} from '@gitroom/frontend/components/notifications/notification.look';

export type LiveNotification = {
  id: string;
  createdAt: string;
  content: string;
  link?: string | null;
};

/** First wait before connecting again after the stream fails; doubled on each failure. */
const RETRY_FIRST_MS = 1_000;
const RETRY_MAX_MS = 60_000;
/**
 * How long a hidden tab keeps its stream. A quick switch away and back keeps
 * it; a tab left in the background lets it go, so a browser's many tabs do not
 * each hold a connection (over HTTP/1.1 a browser opens six to one server,
 * and every other request to it would wait).
 */
const HIDDEN_KEEP_MS = 60_000;

const liveEmitter = new EventEmitter();

/**
 * The bell listens here: `notification` for each one pushed, `resync` when the
 * stream connects again after a gap, in which anything may have been missed.
 */
export const useLiveNotificationListener = (listener: {
  onNotification: (notification: LiveNotification) => void;
  onResync: () => void;
}) => {
  const { onNotification, onResync } = listener;
  useEffect(() => {
    liveEmitter.on('notification', onNotification);
    liveEmitter.on('resync', onResync);
    return () => {
      liveEmitter.off('notification', onNotification);
      liveEmitter.off('resync', onResync);
    };
  }, [onNotification, onResync]);
};

/**
 * Each notification the moment the server creates it (a post published by
 * the orchestrator, a payment, a channel that needs a reconnect): a toast at
 * the bottom end, and the bell's dot. Server-sent events from
 * `GET /notifications/stream`, one stream per tab while it is visible. Opening
 * the bell is what marks them read.
 *
 * When the stream cannot be had (no EventSource, the backend down, a proxy
 * that drops it), nothing breaks: it tries again, waiting longer each time,
 * and the bell still loads the list when it opens.
 */
export const NotificationsLiveBridge = (): null => {
  const { backendUrl } = useVariables();
  // Read when a toast shows: a language change must not reconnect the stream.
  const t = useT();
  const tRef = useRef(t);
  useEffect(() => {
    tRef.current = t;
  }, [t]);

  useEffect(() => {
    if (typeof window === 'undefined' || !('EventSource' in window)) {
      return;
    }
    let source: EventSource | null = null;
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    let hiddenTimer: ReturnType<typeof setTimeout> | undefined;
    let failures = 0;
    let openedAt = 0;
    let connectedOnce = false;
    // A tab left in the background past HIDDEN_KEEP_MS: no stream, and no
    // retry opens one, until it is seen again.
    let backgrounded = false;
    let stopped = false;
    const toasted = new Set<string>();

    const onNotification = (event: MessageEvent) => {
      let notification: LiveNotification;
      try {
        notification = JSON.parse(event.data);
      } catch (err) {
        return;
      }
      if (!notification?.id || toasted.has(notification.id)) {
        return;
      }
      if (toasted.size > 500) {
        toasted.clear();
      }
      toasted.add(notification.id);
      liveEmitter.emit('notification', notification);

      const stripped = String(notification.content || '')
        .replace(/<[^>]+>/g, '')
        .trim();
      if (!stripped || document.visibilityState !== 'visible') {
        return;
      }
      const split = splitNotificationContent(stripped, notification.link);
      showToast(split.text, {
        kind:
          split.kind === 'fail' || split.kind === 'warning'
            ? 'warning'
            : split.kind === 'success'
            ? 'success'
            : 'info',
        href: split.url || undefined,
        action: (split.url && actionLabel(split.action, tRef.current)) || undefined,
      });
    };

    const close = () => {
      source?.close();
      source = null;
    };

    const connect = () => {
      clearTimeout(retryTimer);
      if (stopped || backgrounded || source) {
        return;
      }
      const opened = new EventSource(`${backendUrl}/notifications/stream`, {
        withCredentials: true,
      });
      source = opened;
      opened.addEventListener('notification', onNotification as EventListener);
      opened.onopen = () => {
        openedAt = Date.now();
        if (connectedOnce) {
          liveEmitter.emit('resync');
        }
        connectedOnce = true;
      };
      // The browser's own retry has no back-off and gives up for good on an
      // error status, so the stream is closed and opened again from here.
      opened.onerror = () => {
        if (source !== opened) {
          return;
        }
        close();
        // A stream that stayed up a while starts the waits again; one that
        // drops as soon as it opens keeps backing off.
        if (openedAt && Date.now() - openedAt > RETRY_MAX_MS) {
          failures = 0;
        }
        openedAt = 0;
        const wait = Math.min(RETRY_MAX_MS, RETRY_FIRST_MS * 2 ** failures);
        failures += 1;
        retryTimer = setTimeout(connect, wait / 2 + Math.random() * (wait / 2));
      };
    };

    const onVisibility = () => {
      if (document.visibilityState === 'visible') {
        clearTimeout(hiddenTimer);
        if (backgrounded) {
          backgrounded = false;
          failures = 0;
          connect();
        }
        return;
      }
      clearTimeout(hiddenTimer);
      hiddenTimer = setTimeout(() => {
        backgrounded = true;
        clearTimeout(retryTimer);
        close();
      }, HIDDEN_KEEP_MS);
    };

    // A tab opened in the background connects when it is first seen.
    backgrounded = document.visibilityState !== 'visible';
    connect();
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      stopped = true;
      clearTimeout(retryTimer);
      clearTimeout(hiddenTimer);
      document.removeEventListener('visibilitychange', onVisibility);
      close();
    };
  }, [backendUrl]);

  return null;
};
