'use client';

import Script from 'next/script';
import { FC, useEffect, useRef } from 'react';
import { useUser } from '@gitroom/frontend/components/layout/user.context';
import { useVariables } from '@gitroom/react/helpers/variable.context';
import { useTrackingAllowed } from '@gitroom/frontend/components/layout/untracked.pages';
import {
  readAdsConsent,
  useAdsConsent,
} from '@gitroom/frontend/components/layout/ads.consent';
import {
  readCookie,
  setRootDomainCookie,
} from '@gitroom/frontend/components/layout/root.domain.cookie';

// Google's tag installs itself on window (the inline script below declares
// it); nothing in the app types it.
declare global {
  interface Window {
    gtag?: (...args: any[]) => void;
  }
}

// A Google Ads conversion is sent to the Ads account id (AW-123456789) with
// the conversion's label. NEXT_PUBLIC_GTM_ID loads the tag either way, but a
// container (GTM-...) or GA4 id (G-...) is no conversion target, so the
// conversions below need an AW- id there.
export const isGoogleAdsId = (id?: string) => /^AW-\d+$/.test((id || '').trim());

// The email as Google's enhanced conversions match it: trimmed and
// lowercased, and for gmail.com and googlemail.com without the dots of the
// name before the @
// (https://support.google.com/google-ads/answer/13262500, "Normalize and hash").
export const normalizeGoogleEmail = (email?: string | null) => {
  const value = (email || '').trim().toLowerCase();
  const at = value.lastIndexOf('@');
  if (at < 1) {
    return '';
  }
  const name = value.slice(0, at);
  const domain = value.slice(at + 1);
  return ['gmail.com', 'googlemail.com'].includes(domain)
    ? `${name.replace(/\./g, '')}@${domain}`
    : value;
};

// SHA-256 as lowercase hex, which Google takes as sha256_email_address
export const sha256Hex = async (value: string) => {
  const digest = await crypto.subtle.digest(
    'SHA-256',
    new TextEncoder().encode(value)
  );
  return Array.from(new Uint8Array(digest))
    .map((byte) => byte.toString(16).padStart(2, '0'))
    .join('');
};

// What the checkout was worth, written when it starts and read when the
// payment returns to the app, so the Google conversion carries its value: the
// gross price (prices include VAT), in USD as on the plans. Session storage,
// so it is gone with the tab; the id is the conversion's reference for a
// credits pack. Only while Google's tag runs on the page with the visitor's
// consent, as nothing else reads it.
const CHECKOUT_VALUE_KEY = 'pq-checkout-value';
export const rememberCheckoutValue = (value: number) => {
  if (!window.gtag || !readAdsConsent().marketing) {
    return;
  }
  try {
    sessionStorage.setItem(
      CHECKOUT_VALUE_KEY,
      JSON.stringify({
        value,
        currency: 'USD',
        id: `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`,
      })
    );
  } catch (err) {}
};
const takeCheckoutValue = () => {
  try {
    const stored = JSON.parse(sessionStorage.getItem(CHECKOUT_VALUE_KEY) || '');
    sessionStorage.removeItem(CHECKOUT_VALUE_KEY);
    return Number(stored?.value) > 0
      ? {
          value: Number(stored.value),
          currency: String(stored.currency || 'USD'),
          id: String(stored.id || ''),
        }
      : undefined;
  } catch (err) {
    return undefined;
  }
};

// The conversion a page opened after a payment stands for: Stripe returns a
// plan's checkout with trialStart (true with a trial, false when the first
// month was paid) and a credits pack's with credits=purchased.
export const checkoutConversion = (search: URLSearchParams) => {
  if (search.get('credits') === 'purchased') {
    return 'purchase' as const;
  }
  if (search.get('trialStart') === 'true') {
    return 'trial' as const;
  }
  if (search.get('trialStart') === 'false' && search.get('check')) {
    return 'subscribe' as const;
  }
  return undefined;
};

// Sends the Google Ads conversion of a payment, once: a started trial
// (NEXT_PUBLIC_TRACKING_TRIAL), a plan paid at once
// (NEXT_PUBLIC_TRACKING_SUBSCRIBE) or a credits pack
// (NEXT_PUBLIC_TRACKING_PURCHASE), each only when its label is set. Its value
// is what the checkout was worth, and the person's email goes with it hashed
// (enhanced conversions).
export const TrialTracker: FC = () => {
  const user = useUser();
  const {
    googleAdsId,
    googleAdsTrialTracking,
    googleAdsSubscribeTracking,
    googleAdsPurchaseTracking,
  } = useVariables();
  useEffect(() => {
    if (
      typeof window === 'undefined' ||
      !user?.id ||
      !window.gtag ||
      !isGoogleAdsId(googleAdsId) ||
      // a refusal on the site since the tag loaded
      !readAdsConsent().marketing
    )
      return;
    const kind = checkoutConversion(new URLSearchParams(window.location.search));
    const label =
      kind === 'trial'
        ? googleAdsTrialTracking
        : kind === 'subscribe'
        ? googleAdsSubscribeTracking
        : kind === 'purchase'
        ? googleAdsPurchaseTracking
        : undefined;
    if (!kind || !label) return;

    const checkout = takeCheckoutValue();
    // A plan's conversion counts once per person; a credits pack once per
    // checkout, and without the one this tab started there is nothing to
    // tell it from a reload.
    const key =
      kind === 'trial'
        ? `gtm_start_trial_${user.id}`
        : kind === 'subscribe'
        ? `gtm_subscribe_${user.id}`
        : '';
    if (kind === 'purchase' ? !checkout?.id : localStorage.getItem(key)) return;
    if (key) localStorage.setItem(key, '1');

    const gtag = window.gtag;
    const email = normalizeGoogleEmail(user.email);
    (email ? sha256Hex(email) : Promise.resolve(''))
      .catch(() => '')
      .then((hashed) => {
        if (hashed) {
          gtag('set', 'user_data', { sha256_email_address: hashed });
        }
        gtag('event', 'conversion', {
          send_to: `${googleAdsId!.trim()}/${label}`,
          transaction_id: kind === 'purchase' ? checkout!.id : user.id,
          ...(checkout
            ? { value: checkout.value, currency: checkout.currency }
            : {}),
        });
      });
  }, [
    user,
    googleAdsId,
    googleAdsTrialTracking,
    googleAdsSubscribeTracking,
    googleAdsPurchaseTracking,
  ]);
  return null;
};

// Where Google's consent mode starts denied (the EU/EEA, the UK and
// Switzerland), as Google asks for these regions. The tag only loads with
// the visitor's consent anyway, and the update right after says so; the
// region default covers the moment in between.
// prettier-ignore
const CONSENT_DENIED_REGIONS = [
  'AT', 'BE', 'BG', 'HR', 'CY', 'CZ', 'DK', 'EE', 'FI', 'FR', 'DE', 'GR', 'HU',
  'IE', 'IT', 'LV', 'LT', 'LU', 'MT', 'NL', 'PL', 'PT', 'RO', 'SK', 'SI', 'ES',
  'SE', 'IS', 'LI', 'NO', 'GB', 'CH',
];

const consentState = (consent: { marketing: boolean; analytics: boolean }) => {
  const ads = consent.marketing ? 'granted' : 'denied';
  return {
    ad_storage: ads,
    ad_user_data: ads,
    ad_personalization: ads,
    analytics_storage: consent.analytics ? 'granted' : 'denied',
  };
};

// The Google Ads clicks: gclid, and wbraid / gbraid from Apple devices
const GOOGLE_CLICK_IDS = ['gclid', 'wbraid', 'gbraid'];

// Google's tag keeps an ad click in its own _gcl_ cookies, which hold more
// than the click. The app keeps the clicks of the url itself, each in a
// cookie of its name, for 90 days on the root domain (setRootDomainCookie),
// so a sign-up or a checkout can hand them to the server; one longer than a
// Stripe metadata value (500) would be dropped there, so it is not kept.
export const saveGoogleClickIdsFromUrl = (frontEndUrl: string) => {
  try {
    const search = new URLSearchParams(window.location.search);
    for (const name of GOOGLE_CLICK_IDS) {
      const value = search.get(name);
      if (value && value.length <= 500 && value !== readCookie(name)) {
        setRootDomainCookie(name, value, 90, frontEndUrl);
      }
    }
  } catch (err) {}
};

// The Google Ads clicks the app kept, for the server events of a sign-up or a
// checkout
export const readGoogleClickIds = () =>
  Object.fromEntries(
    GOOGLE_CLICK_IDS.map((name) => [name, readCookie(name) || undefined])
  ) as { gclid?: string; wbraid?: string; gbraid?: string };

// Google's basic consent mode: the tag loads only with the visitor's consent
// (ads.consent.ts), never on a page whose address carries a secret
// (untracked.pages.ts), and tells Google the answer before anything else.
export const GoogleTagManagerComponent: FC<{ gtmId?: string }> = ({
  gtmId,
}) => {
  const { frontEndUrl } = useVariables();
  const trackingAllowed = useTrackingAllowed();
  const consent = useAdsConsent();
  const allowed = !!gtmId && trackingAllowed && !!consent?.marketing;
  const applied = useRef<string | null>(null);

  useEffect(() => {
    if (allowed) {
      saveGoogleClickIdsFromUrl(frontEndUrl);
    }
  }, [allowed, frontEndUrl]);

  // An answer changed on the site (in another tab) reaches a tag that already
  // runs on this page. The answer is noted even before the tag runs, so a
  // refusal after it loads is never missed.
  useEffect(() => {
    if (!consent) {
      return;
    }
    const state = JSON.stringify(consentState(consent));
    if (applied.current !== null && applied.current !== state && window.gtag) {
      window.gtag('consent', 'update', consentState(consent));
    }
    applied.current = state;
  }, [consent]);

  if (!allowed) {
    return null;
  }
  return (
    <>
      <Script id="google-ads-gtag" strategy="afterInteractive">
        {`
    window.dataLayer = window.dataLayer || [];
    function gtag(){dataLayer.push(arguments);}
    gtag('consent', 'default', ${JSON.stringify({
      ...consentState({ marketing: false, analytics: false }),
      region: CONSENT_DENIED_REGIONS,
      wait_for_update: 500,
    })});
    gtag('consent', 'default', ${JSON.stringify(
      consentState({ marketing: true, analytics: true })
    )});
    gtag('consent', 'update', ${JSON.stringify(consentState(consent))});
    gtag('js', new Date());
    gtag('config', '${gtmId}');
  `}
      </Script>

      <Script
        src="/g.js"
        strategy="afterInteractive"
        // g.js is downloaded on build, when that failed load it from Google
        onError={() => {
          const script = document.createElement('script');
          script.async = true;
          script.src = `https://www.googletagmanager.com/gtm.js?id=${encodeURIComponent(
            gtmId
          )}`;
          document.head.appendChild(script);
        }}
      />
    </>
  );
};
