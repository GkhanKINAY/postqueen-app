import { TrackEnum } from '@gitroom/nestjs-libraries/user/track.enum';
import { useUser } from '@gitroom/frontend/components/layout/user.context';
import { useFetch } from '@gitroom/helpers/utils/custom.fetch';
import { FC, useCallback, useEffect } from 'react';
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
  identifyTikTokUser,
  readTikTokIds,
  useTikTokPixelEvent,
} from '@gitroom/frontend/components/layout/tiktok.pixel.component';
import {
  matchFacebookUser,
  readFacebookIds,
  useFacebookPixelEvent,
} from '@gitroom/frontend/components/layout/facebook.component';
import {
  adsConsentValue,
  readAdsConsent,
  useAdsConsent,
} from '@gitroom/frontend/components/layout/ads.consent';
import {
  readGoogleClickIds,
  sha256Hex,
} from '@gitroom/frontend/components/layout/gtm.component';

// Who an event is about, for the tags that match by it: Meta (Advanced
// Matching), X (email_address) and TikTok (identify)
interface PixelUser {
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

// The ad click and browser ids this browser holds (Meta _fbc / _fbp, X
// _twclid, LinkedIn li_fat_id, TikTok ttclid / _ttp, Google Ads gclid /
// wbraid / gbraid), for the server events
// of a sign-up or a checkout, which also say the visitor's answer
// (ads_consent, adsConsentValue). None without the visitor's consent. Read
// when the request is sent.
export const useAdIds = () => {
  const { facebookPixel, xPixel, linkedinPixel, tiktokPixel, googleAdsId } =
    useVariables();
  return useCallback((): Record<string, string> => {
    if (!readAdsConsent().marketing) {
      return {};
    }
    const ids: Record<string, string | undefined> = {
      ...(facebookPixel ? readFacebookIds() : {}),
      twclid: xPixel ? readXClickId() : undefined,
      li_fat_id: linkedinPixel ? readLinkedInClickId() : undefined,
      ...(tiktokPixel ? readTikTokIds() : {}),
      ...(googleAdsId ? readGoogleClickIds() : {}),
    };
    return Object.fromEntries(
      Object.entries(ids).filter(([, value]) => !!value)
    ) as Record<string, string>;
  }, [facebookPixel, xPixel, linkedinPixel, tiktokPixel, googleAdsId]);
};

// Fires the event on the browser pixels with the id the server event got, so
// every platform keeps one of the two copies. A refusal given on the site
// since the page loaded stops it.
export const usePixelEvent = () => {
  const facebookPixelEvent = useFacebookPixelEvent();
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
      facebookPixelEvent(track, additional, eventId, user);
      xPixelEvent(track, additional, eventId, user);
      linkedinPixelEvent(track, additional, eventId);
      tiktokPixelEvent(track, additional, eventId, user);
    },
    [facebookPixelEvent, xPixelEvent, linkedinPixelEvent, tiktokPixelEvent]
  );
};

// A sign-up whose page is left before its pixels can fire: Google and Apple
// (/auth/oauth/:provider/exists), the emailed code (/auth/otp/verify) and the
// sign-up form without an activation step all navigate away as they succeed.
// The event id the server answered waits in session storage, and the
// signed-in app fires the event (PixelsUserData).
const SIGNUP_EVENT_KEY = 'pq-signup-event';
export const rememberSignupEvent = (eventId?: unknown) => {
  if (typeof eventId !== 'string' || !eventId) {
    return;
  }
  try {
    sessionStorage.setItem(SIGNUP_EVENT_KEY, eventId);
  } catch (err) {}
};
const takeSignupEvent = () => {
  try {
    const eventId = sessionStorage.getItem(SIGNUP_EVENT_KEY);
    sessionStorage.removeItem(SIGNUP_EVENT_KEY);
    return eventId || undefined;
  } catch (err) {
    return undefined;
  }
};

// As the server hashes the email and the account id it sends with its copy
// of an event: SHA-256 of the trimmed, lowercased value
export const hashLikeServer = (value?: string | null) => {
  const text = (value || '').trim().toLowerCase();
  return text ? sha256Hex(text).catch(() => '') : Promise.resolve('');
};

// In the signed-in app, once per person: who they are for the tags that
// match by it (Meta Advanced Matching, TikTok identify), with the same
// hashed account id and email as the server's copy of each event, and then
// a sign-up event that was waiting.
export const PixelsUserData: FC = () => {
  const user = useUser();
  const consent = useAdsConsent();
  const { facebookPixel, tiktokPixel } = useVariables();
  const pixelEvent = usePixelEvent();
  const userId = user?.id;
  const email = user?.email;

  useEffect(() => {
    if (!consent?.marketing || !userId || !user) {
      return;
    }
    let left = false;
    Promise.all([hashLikeServer(userId), hashLikeServer(email)]).then(
      ([externalId, hashedEmail]) => {
        if (left) {
          return;
        }
        if (externalId) {
          matchFacebookUser(facebookPixel, user, externalId);
        }
        identifyTikTokUser(tiktokPixel, {
          email: hashedEmail,
          external_id: externalId,
        });
        const signup = takeSignupEvent();
        if (signup) {
          pixelEvent(TrackEnum.CompleteRegistration, undefined, signup, user);
        }
      }
    );
    return () => {
      left = true;
    };
    // The person, not the object ContextWrapper rebuilds on every render:
    // TikTok would be told again on every page.
  }, [userId, email, consent?.marketing, facebookPixel, tiktokPixel]);

  return null;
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
            ads_consent: adsConsentValue(),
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
