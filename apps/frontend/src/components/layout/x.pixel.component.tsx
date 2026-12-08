'use client';

import Script from 'next/script';
import { useCallback, useEffect } from 'react';
import { getCookie, setCookie } from 'react-use-cookie';
import { useVariables } from '@gitroom/react/helpers/variable.context';
import { TrackEnum } from '@gitroom/nestjs-libraries/user/track.enum';
import { useTrackingAllowed } from '@gitroom/frontend/components/layout/untracked.pages';

// X's script installs itself on window; nothing in the app declares it.
declare global {
  interface Window {
    twq?: (...args: any[]) => void;
  }
}

// The X pixel keeps the ad click in the _twclid cookie as JSON ({"twclid": ...})
const readXClickId = () => {
  try {
    const twclid = JSON.parse(getCookie('_twclid', '{}'))?.twclid;
    return typeof twclid === 'string' ? twclid : undefined;
  } catch (err) {
    return undefined;
  }
};

// X's script turns the ad click in the url (?twclid=, which X adds to the
// links of its ads) into the _twclid cookie, but an adblocker stops the
// script. The app writes the same cookie itself, in X's format, on the widest
// domain of its own address (FRONTEND_URL) the browser accepts, which is the
// root domain the API writes its visitor cookies on (app.example.com and
// api.example.com share .example.com), so the backend gets it too. The
// browser refuses public suffixes (.co.uk), and localhost keeps it on the
// host.
const saveXClickIdFromUrl = (frontEndUrl: string) => {
  try {
    const twclid = new URLSearchParams(window.location.search).get('twclid');
    if (!twclid || twclid.length > 500 || twclid === readXClickId()) {
      return;
    }

    const value = JSON.stringify({
      timestamp: Date.now().toString(),
      twclid,
      source: 1,
    });
    const options = {
      days: 390,
      SameSite: 'Lax' as const,
      Secure: window.location.protocol === 'https:',
    };
    let host = window.location.hostname;
    try {
      host = new URL(frontEndUrl).hostname || host;
    } catch (err) {}
    const labels = host.split('.');
    for (let i = 2; i <= labels.length; i++) {
      setCookie('_twclid', value, {
        ...options,
        domain: `.${labels.slice(-i).join('.')}`,
      });
      if (readXClickId() === twclid) {
        return;
      }
    }

    // localhost, or a page served from another host than FRONTEND_URL
    setCookie('_twclid', value, options);
  } catch (err) {}
};

// The automatic features read the page (button texts, every input for an
// email / phone / name, the GTM dataLayer, time on page), and the app's pages
// hold private data, so they are off. The switches aren't documented by X,
// they are read from uwt.js and only work with the string 'false' and the
// pixel id. hide_page_location blanks the page's address and the referrer
// in everything the pixel sends, what it sends on its own once configured
// and the conversions the app fires. It does not load at all on a page whose
// address carries a secret (untracked.pages.ts).
export const XPixelComponent = () => {
  const { xPixel, frontEndUrl } = useVariables();
  const trackingAllowed = useTrackingAllowed();

  useEffect(() => {
    if (xPixel && trackingAllowed) {
      saveXClickIdFromUrl(frontEndUrl);
    }
  }, [xPixel, frontEndUrl, trackingAllowed]);

  if (!xPixel || !trackingAllowed) {
    return null;
  }

  const pixel = JSON.stringify(xPixel);
  return (
    <Script strategy="afterInteractive" id="x-pixel">
      {`!function(e,t,n,s,u,a){e.twq||(s=e.twq=function(){s.exe?s.exe.apply(s,arguments):s.queue.push(arguments);
},s.version='1.1',s.queue=[],u=t.createElement(n),u.async=!0,u.src='/x.js',
u.onerror=function(){var c=t.createElement(n);c.async=!0;c.src='https://static.ads-twitter.com/uwt.js';t.head.appendChild(c)},
a=t.getElementsByTagName(n)[0],a.parentNode.insertBefore(u,a))}(window,document,'script');
twq('set','autoConfig','false',${pixel});
twq('set','autoAdvancedMatching','false',${pixel});
twq('set','dataLayerTracking','false',${pixel});
twq('set','autoDwellTracking','false',${pixel});
twq('config',${pixel},{hide_page_location:true});
`}
    </Script>
  );
};

// Fires the conversion on the X pixel with the id the server event got, so X
// keeps one of the two. NEXT_PUBLIC_X_PIXEL_EVENTS maps the events to the ids
// X Events Manager gave them ("CompleteRegistration:o8z2x,Purchase:o8z31").
export const useXPixelEvent = () => {
  const { xPixel, xPixelEvents } = useVariables();

  return useCallback(
    (
      track: TrackEnum,
      additional: Record<string, any> | undefined,
      conversionId: string
    ) => {
      if (!xPixel || !window.twq) {
        return;
      }

      try {
        const eventId = (xPixelEvents || '')
          .split(',')
          .map((p) => p.split(':').map((s) => s.trim()))
          .find(([name]) => name === TrackEnum[track])?.[1]
          ?.split('-')
          .pop();
        if (!eventId) {
          return;
        }

        window.twq('event', `tw-${xPixel}-${eventId}`, {
          ...(additional || {}),
          conversion_id: conversionId,
        });
      } catch (err) {
        console.log(err);
      }
    },
    [xPixel, xPixelEvents]
  );
};

export const useXClickId = () => {
  const { xPixel } = useVariables();
  if (!xPixel) return undefined;

  return readXClickId();
};
