'use client';

import Script from 'next/script';
import { FC, useCallback, useEffect, useRef } from 'react';
import { usePathname } from 'next/navigation';
import { useVariables } from '@gitroom/react/helpers/variable.context';
import { TrackEnum } from '@gitroom/nestjs-libraries/user/track.enum';
import { useTrackingAllowed } from '@gitroom/frontend/components/layout/untracked.pages';
import { useAdsConsent } from '@gitroom/frontend/components/layout/ads.consent';
import { useUser } from '@gitroom/frontend/components/layout/user.context';
import {
  readCookie,
  setRootDomainCookie,
} from '@gitroom/frontend/components/layout/root.domain.cookie';

// TikTok's script installs itself on window; nothing in the app declares it.
declare global {
  interface Window {
    ttq?: {
      page: () => void;
      track: (
        event: string,
        params?: Record<string, any>,
        options?: { event_id?: string },
      ) => void;
      identify: (data: Record<string, string>) => void;
      grantConsent: () => void;
      revokeConsent: () => void;
    };
  }
}

// TikTok's standard events (Pixel > Supported Pixel events,
// https://business-api.tiktok.com/portal/docs/supported-pixel-events/v1.3,
// read 2026-12-10) carry the app's own names, so an event goes under its name.
// Keyed by name rather than TrackEnum value: an event the app does not fire
// in the browser yet is still mapped.
const TIKTOK_EVENTS: Record<string, string> = {
  ViewContent: 'ViewContent',
  CompleteRegistration: 'CompleteRegistration',
  InitiateCheckout: 'InitiateCheckout',
  StartTrial: 'StartTrial',
  Subscribe: 'Subscribe',
  Purchase: 'Purchase',
};

// TikTok's pixel keeps the ad click in the ttclid cookie of the site
// (https://business-api.tiktok.com/portal/docs/send-tiktok-click-id-ttclid/v1.3)
const readTikTokClickId = () => readCookie('ttclid') || undefined;

// TikTok's script turns the ad click in the url (?ttclid=, which TikTok adds
// to the landing page of its ads) into the ttclid cookie, but an adblocker
// stops the script. The app writes the same cookie itself, as TikTok's guide
// for storing it without the pixel says (the latest click, 28 days or more:
// the server keeps it for 30), on the root domain (setRootDomainCookie), so
// the backend gets it too. A click id can be 1000 characters long.
export const saveTikTokClickIdFromUrl = (frontEndUrl: string) => {
  try {
    const ttclid = new URLSearchParams(window.location.search).get('ttclid');
    if (!ttclid || ttclid.length > 1000 || ttclid === readTikTokClickId()) {
      return;
    }
    setRootDomainCookie('ttclid', ttclid, 30, frontEndUrl);
  } catch (err) {}
};

// Advanced Matching, as TikTok's guide gives it
// (https://business-api.tiktok.com/portal/docs/advanced-matching/v1.3): the
// email trimmed and lowercased and the account id as it is, in plain text,
// which the pixel hashes (SHA-256) in the browser before anything is sent,
// as the server hashes its copy. The app keeps no phone number, and TikTok
// asks for an empty string over a missing field.
export const tiktokUserData = (user?: {
  email?: string | null;
  id?: string | null;
}) => {
  const email = (user?.email || '').trim().toLowerCase();
  return {
    email: email.includes('@') ? email : '',
    phone_number: '',
    external_id: (user?.id || '').trim(),
  };
};

const identify = (user?: { email?: string | null; id?: string | null }) => {
  const data = tiktokUserData(user);
  if (window.ttq && (data.email || data.external_id)) {
    window.ttq.identify(data);
  }
};

// In the signed-in app: who the person is, for the events of every page.
export const TikTokUserData: FC = () => {
  const { tiktokPixel } = useVariables();
  const user = useUser();
  const consent = useAdsConsent();

  useEffect(() => {
    if (tiktokPixel && consent?.marketing && user?.id) {
      identify(user);
    }
  }, [tiktokPixel, user, consent?.marketing]);

  return null;
};

// TikTok's base code with its consent mode
// (https://business-api.tiktok.com/portal/docs/pixel-cookie-consent-mode/v1.3):
// events wait (holdConsent) until the answer is given, and the answer is
// given at once, as the pixel loads only with the visitor's consent
// (ads.consent.ts). A later refusal on the site stops it (revokeConsent,
// which also has TikTok delete what it collected of the visitor). Its own
// history observer is off: it counts a change of the query alone as a page
// view, so each page is reported here instead. Loaded from /t.js
// (downloaded like f.js) or TikTok's CDN, never on a page whose address
// carries a secret (untracked.pages.ts).
export const TikTokPixelComponent = () => {
  const { tiktokPixel, frontEndUrl } = useVariables();
  const trackingAllowed = useTrackingAllowed();
  const consent = useAdsConsent();
  const pathname = usePathname();
  const allowed = !!tiktokPixel && trackingAllowed && !!consent?.marketing;
  const reported = useRef<string | null>(null);
  const decided = useRef<boolean | undefined>(undefined);

  useEffect(() => {
    if (allowed) {
      saveTikTokClickIdFromUrl(frontEndUrl);
    }
  }, [allowed, frontEndUrl]);

  // An answer changed on the site (in another tab) stops or resumes a pixel
  // that already runs on this page
  useEffect(() => {
    if (!consent) {
      return;
    }
    if (
      decided.current !== undefined &&
      decided.current !== consent.marketing &&
      window.ttq
    ) {
      if (consent.marketing) {
        window.ttq.grantConsent();
      } else {
        window.ttq.revokeConsent();
      }
    }
    decided.current = consent.marketing;
  }, [consent]);

  // The base code reports the page the pixel loads on, this every page after
  useEffect(() => {
    if (!allowed) {
      return;
    }
    if (reported.current === null) {
      reported.current = pathname;
      return;
    }
    if (reported.current !== pathname) {
      reported.current = pathname;
      window.ttq?.page();
    }
  }, [allowed, pathname]);

  if (!allowed) {
    return null;
  }

  const pixel = JSON.stringify(tiktokPixel);
  return (
    <Script strategy="afterInteractive" id="tiktok-pixel">
      {`!function (w, d, t) {
w.TiktokAnalyticsObject=t;var ttq=w[t]=w[t]||[];ttq.methods=["page","track","identify","instances","debug","on","off","once","ready","alias","group","enableCookie","disableCookie","holdConsent","revokeConsent","grantConsent"],ttq.setAndDefer=function(t,e){t[e]=function(){t.push([e].concat(Array.prototype.slice.call(arguments,0)))}};for(var i=0;i<ttq.methods.length;i++)ttq.setAndDefer(ttq,ttq.methods[i]);ttq.instance=function(t){for(var e=ttq._i[t]||[],n=0;n<ttq.methods.length;n++)ttq.setAndDefer(e,ttq.methods[n]);return e},ttq.load=function(e,n){var i="https://analytics.tiktok.com/i18n/pixel/events.js";ttq._i=ttq._i||{},ttq._i[e]=[],ttq._i[e]._u=i,ttq._t=ttq._t||{},ttq._t[e]=+new Date,ttq._o=ttq._o||{},ttq._o[e]=n||{};var o=d.createElement("script");o.type="text/javascript",o.async=!0,o.src="/t.js?sdkid="+e+"&lib="+t;o.onerror=function(){var c=d.createElement("script");c.type="text/javascript";c.async=!0;c.src=i+"?sdkid="+e+"&lib="+t;d.head.appendChild(c)};var a=d.getElementsByTagName("script")[0];a.parentNode.insertBefore(o,a)};
ttq.holdConsent();
ttq.load(${pixel}, {historyObserver: false});
ttq.page();
ttq.grantConsent();
}(window, document, 'ttq');
`}
    </Script>
  );
};

// Fires the event on the TikTok pixel with the id the server event got, so
// TikTok keeps one of the two (it deduplicates by pixel, event name and
// event_id, https://business-api.tiktok.com/portal/docs/event-deduplication/v1.3).
// The person, when known, is identified right before the event, as TikTok's
// guide asks.
export const useTikTokPixelEvent = () => {
  const { tiktokPixel } = useVariables();

  return useCallback(
    (
      track: TrackEnum,
      additional: Record<string, any> | undefined,
      eventId: string,
      user?: { email?: string | null; id?: string | null },
    ) => {
      const event = TIKTOK_EVENTS[TrackEnum[track]];
      if (!tiktokPixel || !window.ttq || !event) {
        return;
      }

      try {
        identify(user);
        window.ttq.track(
          event,
          Number(additional?.value) > 0
            ? {
                value: Number(additional?.value),
                currency: (additional?.currency || 'USD').toUpperCase(),
              }
            : {},
          { event_id: eventId },
        );
      } catch (err) {
        console.log(err);
      }
    },
    [tiktokPixel],
  );
};

// The ad click and the browser id (the pixel's _ttp cookie), for the server
// events of a sign-up or a checkout
export const readTikTokIds = () => ({
  ttclid: readTikTokClickId(),
  ttp: readCookie('_ttp') || undefined,
});
