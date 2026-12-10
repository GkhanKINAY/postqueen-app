'use client';

import { FC, useEffect, useState } from 'react';
import { useVariables } from '@gitroom/react/helpers/variable.context';
import { useFetch } from '@gitroom/helpers/utils/custom.fetch';
import {
  clearRootDomainCookie,
  readCookie,
  setRootDomainCookie,
} from '@gitroom/frontend/components/layout/root.domain.cookie';

// The answer on cookies the visitor gave on the marketing site. Its consent
// dialog writes it into this cookie on the shared root domain
// (.postqueen.ai) as v=<version>&marketing=1|0&analytics=1|0, so the app
// follows the same answer and never asks again (owner, 2026-12-10).
// Marketing covers the ads tags (Meta, X, LinkedIn, TikTok, Google),
// analytics DataFast and Google's analytics_storage.
const SITE_CONSENT_COOKIE = 'pq_consent';

// The first version of the site's consent dialog whose answer covers the app
// (its CONSENT_VERSION 4). An older answer is no answer, as for the server.
const SITE_CONSENT_MIN_VERSION = 4;

// The decision the app took, for the server: '1' or '0', on the same root
// domain, rewritten when it changes. The server reads it for a request that
// does not say ads_consent in its body.
const ADS_CONSENT_COOKIE = 'pq_ads_consent';

export interface AdsConsent {
  marketing: boolean;
  analytics: boolean;
}

const YES = ['1', 'true', 'granted', 'yes'];
const NO = ['0', 'false', 'denied', 'no'];

const flag = (value: unknown) => {
  const text = String(value ?? '')
    .trim()
    .toLowerCase();
  if (YES.includes(text)) {
    return true;
  }
  if (NO.includes(text)) {
    return false;
  }
  return undefined;
};

// The site's cookie, read defensively: the query string the site writes
// (v=4&marketing=1&analytics=0), or JSON ({"v":4,"marketing":true}), either
// of them URI-encoded once more or not. Without a marketing answer it counts
// as no answer at all, and so is one given to a dialog older than version 4;
// an analytics answer that is missing is a no.
export const parseConsentCookie = (raw?: string | null): AdsConsent | null => {
  let text = (raw || '').trim();
  for (let i = 0; i < 2 && /%[0-9a-f]{2}/i.test(text); i++) {
    try {
      text = decodeURIComponent(text);
    } catch (err) {
      return null;
    }
  }
  if (!text) {
    return null;
  }

  let values: Record<string, unknown> = {};
  if (text.startsWith('{')) {
    try {
      const parsed = JSON.parse(text);
      values = parsed && typeof parsed === 'object' ? parsed : {};
    } catch (err) {
      return null;
    }
  } else {
    values = Object.fromEntries(new URLSearchParams(text));
  }

  const version = Number(values.v ?? values.version);
  const marketing = flag(values.marketing);
  if (
    !Number.isFinite(version) ||
    version < SITE_CONSENT_MIN_VERSION ||
    marketing === undefined
  ) {
    return null;
  }
  return { marketing, analytics: flag(values.analytics) === true };
};

// Time zones of the EU/EEA, the UK, Switzerland and Türkiye (the countries
// the site asks first, with their territories) that are not under Europe/:
// Cyprus (Asia/Nicosia), the islands, Ceuta, the French overseas regions,
// Greenland, and older names of the same places.
const EUROPEAN_ZONES_ELSEWHERE = [
  'Africa/Ceuta',
  'America/Cayenne',
  'America/Danmarkshavn',
  'America/Godthab',
  'America/Guadeloupe',
  'America/Marigot',
  'America/Martinique',
  'America/Nuuk',
  'America/Scoresbysund',
  'America/Thule',
  'Arctic/Longyearbyen',
  'Asia/Famagusta',
  'Asia/Istanbul',
  'Asia/Nicosia',
  'Atlantic/Azores',
  'Atlantic/Canary',
  'Atlantic/Faeroe',
  'Atlantic/Faroe',
  'Atlantic/Jan_Mayen',
  'Atlantic/Madeira',
  'Atlantic/Reykjavik',
  'Indian/Mayotte',
  'Indian/Reunion',
];

// Where a visitor who never saw the site's dialog is asked first. The
// browser's time zone stands in for the country the site reads from its
// host; one the browser does not give counts as Europe, the safe side.
export const isEuropeanTimeZone = (timeZone?: string | null) =>
  !timeZone ||
  timeZone.startsWith('Europe/') ||
  EUROPEAN_ZONES_ELSEWHERE.includes(timeZone);

// What the app may do, as the site's cookie policy says. Nothing for a
// browser that sends Global Privacy Control (the site writes marketing=0 for
// it). Else the ads tags (marketing) follow the site's answer, and without
// one stay off in Europe and run elsewhere; DataFast (analytics) runs only
// with the site's yes, never without an answer.
export const decideAdsConsent = ({
  cookie,
  timeZone,
  globalPrivacyControl,
}: {
  cookie?: string | null;
  timeZone?: string | null;
  globalPrivacyControl?: boolean;
}): AdsConsent => {
  if (globalPrivacyControl) {
    return { marketing: false, analytics: false };
  }
  const answer = parseConsentCookie(cookie);
  if (answer) {
    return answer;
  }
  return { marketing: !isEuropeanTimeZone(timeZone), analytics: false };
};

// The decision for this browser, now. Read when it is needed (a request body,
// an event), not from a value that may be from before the answer changed.
export const readAdsConsent = (): AdsConsent => {
  let cookie = '';
  let timeZone = '';
  let globalPrivacyControl = false;
  try {
    cookie = readCookie(SITE_CONSENT_COOKIE);
  } catch (err) {}
  try {
    timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone || '';
  } catch (err) {}
  try {
    globalPrivacyControl =
      (navigator as Navigator & { globalPrivacyControl?: boolean })
        .globalPrivacyControl === true;
  } catch (err) {}
  return decideAdsConsent({ cookie, timeZone, globalPrivacyControl });
};

// What the register and checkout bodies say, for the server events: '0'
// sends nothing of them to the ads platforms.
export const adsConsentValue = (): '1' | '0' =>
  readAdsConsent().marketing ? '1' : '0';

// For the ads tags: undefined until the page runs in the browser (the server
// render has no cookie jar or time zone of the visitor's), then the
// decision. Read again when the tab comes back into view, as the answer can
// be changed on the site in another tab.
export const useAdsConsent = () => {
  const [consent, setConsent] = useState<AdsConsent | undefined>(undefined);

  useEffect(() => {
    const read = () => {
      const next = readAdsConsent();
      setConsent((current) =>
        current?.marketing === next.marketing &&
        current?.analytics === next.analytics
          ? current
          : next,
      );
    };
    read();
    const onVisible = () => {
      if (document.visibilityState === 'visible') {
        read();
      }
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => document.removeEventListener('visibilitychange', onVisible);
  }, []);

  return consent;
};

// Which of the tags that follow the site's answer this install sets up: an
// ads tag (Meta, X, LinkedIn, TikTok, Google) or DataFast
export const useConsentTags = () => {
  const {
    facebookPixel,
    xPixel,
    linkedinPixel,
    tiktokPixel,
    googleAdsId,
    dataFastWebsiteId,
  } = useVariables();
  return {
    ads:
      !!facebookPixel ||
      !!xPixel ||
      !!linkedinPixel ||
      !!tiktokPixel ||
      !!googleAdsId,
    analytics: !!dataFastWebsiteId,
  };
};

// The ad clicks and the browser id the app (or the server) keeps on the root
// domain: Meta's, TikTok's, X's, LinkedIn's and Google Ads'
const APP_AD_COOKIES = [
  '_fbc',
  '_fbp',
  'ttclid',
  '_twclid',
  'li_fat_id',
  'gclid',
  'wbraid',
  'gbraid',
];

// A no the server has not been told yet (/t, see AdsConsentSaver), told
// again on the next page until it is
const FORGET_PENDING_KEY = 'pq-ads-forget-pending';
const isForgetPending = () => {
  try {
    return localStorage.getItem(FORGET_PENDING_KEY) === '1';
  } catch (err) {
    return false;
  }
};
const keepForgetPending = (pending: boolean) => {
  try {
    if (pending) {
      localStorage.setItem(FORGET_PENDING_KEY, '1');
    } else {
      localStorage.removeItem(FORGET_PENDING_KEY);
    }
  } catch (err) {}
};

// Keeps pq_ads_consent in step with the decision, while an ads tag is set up
// on this install (the server has nothing to send otherwise): written for 12
// months, again whenever the decision changes. A no also removes the ad
// clicks the app kept, and tells the server (/t), which removes the visitor
// id it keeps out of the page's reach: once, and again on the next page while
// a request failed (offline, the hourly cap). The no is kept in
// pq_ads_consent all the while.
export const AdsConsentSaver: FC = () => {
  const { frontEndUrl } = useVariables();
  const { ads } = useConsentTags();
  const consent = useAdsConsent();
  const fetch = useFetch();

  useEffect(() => {
    if (!consent || !ads) {
      return;
    }
    const value = consent.marketing ? '1' : '0';
    const changed = readCookie(ADS_CONSENT_COOKIE) !== value;
    if (changed) {
      setRootDomainCookie(ADS_CONSENT_COOKIE, value, 365, frontEndUrl);
    }
    if (value === '1') {
      return;
    }
    if (changed) {
      APP_AD_COOKIES.forEach((name) =>
        clearRootDomainCookie(name, frontEndUrl),
      );
    } else if (!isForgetPending()) {
      return;
    }
    fetch('/public/t', {
      method: 'POST',
      credentials: 'include',
      body: JSON.stringify({ ads_consent: '0' }),
    })
      .then((response) => response.ok)
      .catch(() => false)
      .then((told) => keepForgetPending(!told));
  }, [consent, ads, frontEndUrl, fetch]);

  return null;
};
