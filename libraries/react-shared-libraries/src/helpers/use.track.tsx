import { TrackEnum } from '@gitroom/nestjs-libraries/user/track.enum';
import { useUser } from '@gitroom/frontend/components/layout/user.context';
import { useFetch } from '@gitroom/helpers/utils/custom.fetch';
import { useCallback } from 'react';
import { useVariables } from '@gitroom/react/helpers/variable.context';
import {
  readXClickId,
  useXPixelEvent,
} from '@gitroom/frontend/components/layout/x.pixel.component';
import {
  readLinkedInClickId,
  useLinkedInPixelEvent,
} from '@gitroom/frontend/components/layout/linkedin.pixel.component';
import {
  readTikTokIds,
  useTikTokPixelEvent,
} from '@gitroom/frontend/components/layout/tiktok.pixel.component';
import {
  facebookUserData,
  initFacebookUserData,
} from '@gitroom/frontend/components/layout/facebook.component';
import {
  adsConsentValue,
  readAdsConsent,
} from '@gitroom/frontend/components/layout/ads.consent';
import { readCookie } from '@gitroom/frontend/components/layout/root.domain.cookie';

// Who an event is about, for the tags that match by it: Meta (Advanced
// Matching), X (email_address) and TikTok (identify)
export interface PixelUser {
  email?: string | null;
  id?: string | null;
  name?: string | null;
  lastName?: string | null;
}

export const usePixelsEnabled = () => {
  const { facebookPixel, xPixel, linkedinPixel, tiktokPixel } = useVariables();
  return !!facebookPixel || !!xPixel || !!linkedinPixel || !!tiktokPixel;
};

// The ad clicks in this page's address (a link from an ad or from the site
// straight to sign-up), for the server, which keeps each platform's in its
// cookie: the cookies the app writes may not be there yet, or an adblocker
// removed them. Only with the visitor's consent.
export const readClickIdsFromUrl = (): Record<string, string> => {
  if (!readAdsConsent().marketing) {
    return {};
  }
  try {
    const search = new URLSearchParams(window.location.search);
    return Object.fromEntries(
      ['fbclid', 'twclid', 'li_fat_id', 'ttclid']
        .map((name) => [name, search.get(name) || ''])
        .filter(([, value]) => !!value && value.length <= 500)
    );
  } catch (err) {
    return {};
  }
};

// What a sign-up or a checkout tells the server for the ads events its
// webhooks send: the ad click and browser ids this browser holds (Meta _fbc /
// _fbp, X _twclid, LinkedIn li_fat_id, TikTok ttclid / _ttp) and the
// visitor's answer on ads measurement (ads_consent), which alone goes when
// it is no. Read when the request is sent.
export const useAdIds = () => {
  const { xPixel, linkedinPixel, tiktokPixel } = useVariables();
  return useCallback((): Record<string, string> => {
    const ads_consent = adsConsentValue();
    if (ads_consent === '0') {
      return { ads_consent };
    }
    const tiktok: { ttclid?: string; ttp?: string } = tiktokPixel
      ? readTikTokIds()
      : {};
    const ids: Record<string, string | undefined> = {
      fbc: readCookie('_fbc'),
      fbp: readCookie('_fbp'),
      twclid: xPixel ? readXClickId() : undefined,
      li_fat_id: linkedinPixel ? readLinkedInClickId() : undefined,
      ttclid: tiktok.ttclid,
      ttp: tiktok.ttp,
    };
    return {
      ...(Object.fromEntries(
        Object.entries(ids).filter(([, value]) => !!value)
      ) as Record<string, string>),
      ads_consent,
    };
  }, [xPixel, linkedinPixel, tiktokPixel]);
};

// Fires the event on the browser pixels with the id the server event got, so
// every platform keeps one of the two copies. A refusal given on the site
// since the page loaded stops it.
export const usePixelEvent = () => {
  const { facebookPixel } = useVariables();
  const xPixelEvent = useXPixelEvent();
  const linkedinPixelEvent = useLinkedInPixelEvent();
  const tiktokPixelEvent = useTikTokPixelEvent();
  return useCallback(
    (
      track: TrackEnum,
      additional: Record<string, any> | undefined,
      eventId: string,
      user?: PixelUser
    ) => {
      if (!readAdsConsent().marketing) {
        return;
      }
      try {
        if (window.fbq) {
          // the person's details, while the pixel has none yet
          initFacebookUserData(facebookPixel, facebookUserData(user));
          window.fbq('track', TrackEnum[track], additional, {
            eventID: eventId,
          });
        }
      } catch (e) {
        console.log(e);
      }
      xPixelEvent(track, additional, eventId, user);
      linkedinPixelEvent(track, additional, eventId);
      tiktokPixelEvent(track, additional, eventId, user);
    },
    [facebookPixel, xPixelEvent, linkedinPixelEvent, tiktokPixelEvent]
  );
};

export const useTrack = () => {
  const user = useUser();
  const fetch = useFetch();
  const pixelsEnabled = usePixelsEnabled();
  const pixelEvent = usePixelEvent();
  return useCallback(
    async (track: TrackEnum, additional?: Record<string, any>) => {
      // without consent the server is not told either
      if (!pixelsEnabled || !readAdsConsent().marketing) {
        return;
      }
      try {
        const response = await fetch(user ? `/user/t` : `/public/t`, {
          method: 'POST',
          credentials: 'include',
          headers: {
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            tt: track,
            ...readClickIdsFromUrl(),
            ...(additional
              ? {
                  additional,
                }
              : {}),
          }),
        });
        // A refused event (the hourly cap's 429, a server error) has no id,
        // and the server sent nothing: the pixels would count an event of
        // their own with no id to match it to.
        if (!response.ok) {
          return;
        }
        // the id of this one event, which the server sent with it
        const { track: uq } = await response.json();
        if (!uq) {
          return;
        }
        pixelEvent(track, additional, uq, user);
      } catch (e) {
        console.log(e);
      }
    },
    [user, pixelsEnabled, pixelEvent]
  );
};
