'use client';

import EventEmitter from 'events';
import { useEffect, useRef } from 'react';
import { useRouter } from 'next/navigation';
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
  /**
   * The server handed it over minutes after it was made (its Redis was away):
   * the dot, but no toast. The server decides, so a browser clock that is off
   * changes nothing.
   */
  late?: boolean;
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
/**
 * The server pings every 25 s. A stream that says nothing for this long is
 * dead (a laptop woke up, a proxy dropped it without closing): open another.
 */
const SILENT_MS = 60_000;
/**
 * A stream reopened this soon after the server's `bye` missed nothing worth a
 * re-read of the dot: only a reopen after an error, a back-off or a hidden
 * tab asks for one.
 */
const QUIET_REOPEN_MS = 2_000;

const liveEmitter = new EventEmitter();

/**
 * The bell listens here: `notification` for each one pushed, `resync` when
 * notices may have been missed (the stream came back after a gap, or the
 * server lost its Redis for a while).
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
 * `GET /notifications/stream`, one stream per tab while it is visible; the
 * server ends each after about a minute (`bye`) so it is signed in again, and
 * the next one opens at once. Opening the bell is what marks them read.
 *
 * When the stream cannot be had (no EventSource, the backend down, a proxy
 * that drops it), nothing breaks: it tries again, waiting longer each time,
 * and the bell still loads the list when it opens.
 */
export const NotificationsLiveBridge = (): null => {
  const { backendUrl } = useVariables();
  const router = useRouter();
  // Read when a toast shows: a language change or a new router must not
  // reconnect the stream.
  const t = useT();
  const tRef = useRef(t);
  const routerRef = useRef(router);
  useEffect(() => {
    tRef.current = t;
    routerRef.current = router;
  }, [t, router]);

  useEffect(() => {
    if (typeof window === 'undefined' || !('EventSource' in window)) {
      return;
    }
    let source: EventSource | null = null;
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    let hiddenTimer: ReturnType<typeof setTimeout> | undefined;
    let failures = 0;
    let openedAt = 0;
    let heardAt = 0;
    // When the last stream ended with the server's `bye`; 0 when it ended any
    // other way.
    let byeAt = 0;
    let connectedOnce = false;
    // A tab left in the background past HIDDEN_KEEP_MS: no stream, and no
    // retry opens one, until it is seen again.
    let backgrounded = false;
    let stopped = false;
    const toasted = new Set<string>();

    const onNotification = (event: MessageEvent) => {
      heardAt = Date.now();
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

      if (document.visibilityState !== 'visible' || notification.late) {
        return;
      }
      // The stored content as it is, as the bell reads it: a link inside its
      // HTML is what gives some notices their button.
      const split = splitNotificationContent(
        String(notification.content || ''),
        notification.link
      );
      if (!split.text) {
        return;
      }
      showToast(split.text, {
        kind:
          split.kind === 'fail' || split.kind === 'warning'
            ? 'warning'
            : split.kind === 'success'
            ? 'success'
            : 'info',
        href: split.url || undefined,
        action: (split.url && actionLabel(split.action, tRef.current)) || undefined,
        // As the bell's rows: a page of the app opens here, a post on the
        // network (or a preview) in a new tab.
        ...(split.url && !split.external
          ? { navigate: (href: string) => routerRef.current.push(href) }
          : {}),
      });
    };

    const close = () => {
      source?.close();
      source = null;
    };

    const retry = (wait: number) => {
      clearTimeout(retryTimer);
      retryTimer = setTimeout(connect, wait);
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
      heardAt = Date.now();
      const heard = () => {
        heardAt = Date.now();
      };
      opened.addEventListener('notification', onNotification as EventListener);
      opened.addEventListener('ping', heard);
      opened.addEventListener('resync', () => {
        heard();
        liveEmitter.emit('resync');
      });
      // The server ends a stream after its minute so it is signed in again:
      // open the next one now, not after a failure's wait.
      opened.addEventListener('bye', () => {
        if (source !== opened) {
          return;
        }
        close();
        failures = 0;
        byeAt = Date.now();
        retry(Math.random() * 500);
      });
      opened.onopen = () => {
        heard();
        openedAt = Date.now();
        const quietReopen = !!byeAt && openedAt - byeAt < QUIET_REOPEN_MS;
        byeAt = 0;
        if (connectedOnce && !quietReopen) {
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
        byeAt = 0;
        // A stream that stayed up a while starts the waits again; one that
        // drops as soon as it opens keeps backing off.
        if (openedAt && Date.now() - openedAt > RETRY_MAX_MS) {
          failures = 0;
        }
        openedAt = 0;
        const wait = Math.min(RETRY_MAX_MS, RETRY_FIRST_MS * 2 ** failures);
        failures += 1;
        retry(wait / 2 + Math.random() * (wait / 2));
      };
    };

    // A stream that went silent is dead even if the browser has not noticed.
    const watchdog = setInterval(() => {
      if (source && Date.now() - heardAt > SILENT_MS) {
        source.onerror?.(new Event('error'));
      }
    }, 15_000);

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
        byeAt = 0;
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
      clearInterval(watchdog);
      document.removeEventListener('visibilitychange', onVisibility);
      close();
    };
  }, [backendUrl]);

  return null;
};
