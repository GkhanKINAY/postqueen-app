'use client';

import Script from 'next/script';
import { useCallback, useEffect, useRef } from 'react';
import { useVariables } from '@gitroom/react/helpers/variable.context';
import { useTrackingAllowed } from '@gitroom/frontend/components/layout/untracked.pages';
import { useAdsConsent } from '@gitroom/frontend/components/layout/ads.consent';
import { TrackEnum } from '@gitroom/nestjs-libraries/user/track.enum';
import {
  readCookie,
  setRootDomainCookie,
} from '@gitroom/frontend/components/layout/root.domain.cookie';

// Meta's script installs itself on window; nothing in the app declares it.
declare global {
  interface Window {
    fbq?: (...args: any[]) => void;
  }
}

// The Meta pixel keeps the ad click in the _fbc cookie, as
// fb.1.<creation time in ms>.<fbclid>
// (https://developers.facebook.com/docs/marketing-api/conversions-api/parameters/fbp-and-fbc)
const readFacebookClickId = () => readCookie('_fbc') || undefined;

// Meta's script turns the ad click in the url (?fbclid=, which Meta adds to
// the links of its ads) into the _fbc cookie, but an adblocker stops the
// script, and the server writes it only once an event is sent. The app
// writes the same cookie itself, in Meta's format, for the 90 days Meta keeps
// it, on the root domain (setRootDomainCookie), so the backend gets it too. A
// new click replaces the old one, the same click keeps its creation time.
export const saveFacebookClickIdFromUrl = (frontEndUrl: string) => {
  try {
    const fbclid = new URLSearchParams(window.location.search).get('fbclid');
    if (
      !fbclid ||
      fbclid.length > 500 ||
      readFacebookClickId()?.endsWith(`.${fbclid}`)
    ) {
      return;
    }
    setRootDomainCookie(
      '_fbc',
      `fb.1.${Date.now()}.${fbclid}`,
      90,
      frontEndUrl
    );
  } catch (err) {}
};

// Advanced Matching takes the person's details with the pixel's init.
// fbevents.js applies them on a second fbq('init') of the same pixel only
// while the first one had none (it reports a duplicate pixel id otherwise),
// so they go once per page: from the sign-up form or from the signed-in app,
// whichever comes first.
let matched = false;
const initFacebookUserData = (
  pixel: string,
  userData: Record<string, string | undefined>
) => {
  if (matched || !pixel || !window.fbq) {
    return;
  }
  const data = Object.fromEntries(
    Object.entries(userData).filter(([, value]) => !!value)
  );
  if (!data.em) {
    return;
  }
  matched = true;
  try {
    window.fbq('init', pixel, data);
  } catch (err) {}
};

// The person's details as Meta matches them. The email, first and last name
// go in plain text, trimmed and lowercased, and the pixel hashes them. The
// account id goes as the server sends it, SHA-256 of the lowercased id
// (hashedExternalId), which the pixel passes on as it is, so both copies of
// an event carry the same one. The account keeps one full name: its first
// word is the first name and its last word the last name, unless a last name
// of its own is set.
export const facebookUserData = (
  user?: {
    email?: string | null;
    name?: string | null;
    lastName?: string | null;
  },
  hashedExternalId?: string
) => {
  const email = (user?.email || '').trim().toLowerCase();
  const words = (user?.name || '').trim().toLowerCase().split(/\s+/);
  const lastName = (user?.lastName || '').trim().toLowerCase();
  return {
    em: email.includes('@') ? email : undefined,
    external_id: hashedExternalId || undefined,
    fn: words[0] || undefined,
    ln: lastName || (words.length > 1 ? words[words.length - 1] : undefined),
  };
};

// The signed-in person, for the pixel's Advanced Matching
export const matchFacebookUser = (
  pixel: string,
  user: { email?: string | null; name?: string | null; lastName?: string | null },
  hashedExternalId: string
) => initFacebookUserData(pixel, facebookUserData(user, hashedExternalId));

// Postiz's base code (init with Meta's automatic events on), plus the first
// PageView: Meta counts the later pages of the app itself, as fbevents.js
// reports a PageView on every history change of a page whose first PageView
// was sent. It loads only with the visitor's consent (ads.consent.ts), and
// never on a page whose address carries a secret (untracked.pages.ts).
export const FacebookComponent = () => {
  // From context, not process.env: this is a client component, so NEXT_PUBLIC_*
  // is inlined when the image is built and is undefined in every published
  // build. The pixel therefore never loaded for anyone, including us.
  const { facebookPixel, frontEndUrl } = useVariables();
  const trackingAllowed = useTrackingAllowed();
  const consent = useAdsConsent();
  const allowed = !!facebookPixel && trackingAllowed && !!consent?.marketing;
  const decided = useRef<boolean | undefined>(undefined);

  useEffect(() => {
    if (allowed) {
      saveFacebookClickIdFromUrl(frontEndUrl);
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
      window.fbq
    ) {
      window.fbq('consent', consent.marketing ? 'grant' : 'revoke');
    }
    decided.current = consent.marketing;
  }, [consent]);

  if (!allowed) {
    return null;
  }
  return (
    <Script strategy="afterInteractive" id="fb-pixel">
      {`!function(f,b,e,v,n,t,s)
{if(f.fbq)return;n=f.fbq=function(){n.callMethod?
n.callMethod.apply(n,arguments):n.queue.push(arguments)};
if(!f._fbq)f._fbq=n;n.push=n;n.loaded=!0;n.version='2.0';
n.queue=[];t=b.createElement(e);t.async=!0;
t.src=v;t.onerror=function(){var c=b.createElement(e);c.async=!0;c.src='https://connect.facebook.net/en_US/fbevents.js';b.head.appendChild(c)};
s=b.getElementsByTagName(e)[0];
s.parentNode.insertBefore(t,s)}(window, document,'script',
'/f.js');
fbq('init', '${facebookPixel}');
fbq('track', 'PageView');
`}
    </Script>
  );
};

// Fires the event on the Meta pixel with the id the server event got, so
// Meta keeps one of the two. On the sign-up form, where nobody is signed in
// yet, the email goes first for Advanced Matching; the signed-in app gives
// the pixel the person's details on its own (PixelsUserData).
export const useFacebookPixelEvent = () => {
  const { facebookPixel } = useVariables();

  return useCallback(
    (
      track: TrackEnum,
      additional: Record<string, any> | undefined,
      eventId: string,
      user?: { email?: string | null; id?: string | null }
    ) => {
      if (!facebookPixel || !window.fbq) {
        return;
      }

      try {
        if (!user?.id) {
          initFacebookUserData(facebookPixel, facebookUserData(user));
        }
        window.fbq('track', TrackEnum[track], additional, {
          eventID: eventId,
        });
      } catch (err) {
        console.log(err);
      }
    },
    [facebookPixel]
  );
};

// The ad click and the browser id, for the server events of a sign-up or a
// checkout
export const readFacebookIds = () => ({
  fbc: readFacebookClickId(),
  fbp: readCookie('_fbp') || undefined,
});
