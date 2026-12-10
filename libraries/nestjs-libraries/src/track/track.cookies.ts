import { getCookieUrlFromDomain } from '@gitroom/helpers/subdomain/subdomain.management';
import { areCookiesSecured } from '@gitroom/helpers/utils/cookies.secured';

const DAY = 1000 * 60 * 60 * 24;

// The visitor cookies live on the root domain of FRONTEND_URL, so the app and
// the API share them (app.example.com and api.example.com both get
// .example.com; localhost keeps them on the host).
export const trackCookieOptions = (
  expiresInDays: number,
  httpOnly: boolean
) => ({
  domain: getCookieUrlFromDomain(process.env.FRONTEND_URL!),
  ...(areCookiesSecured()
    ? {
        secure: true,
        httpOnly,
        sameSite: 'none' as const,
      }
    : {}),
  expires: new Date(Date.now() + DAY * expiresInDays),
});

// The same cookie, expired: a browser removes a cookie only for the domain
// and path it was written with
export const expiredTrackCookieOptions = (httpOnly: boolean) => ({
  ...trackCookieOptions(0, httpOnly),
  expires: new Date(0),
  maxAge: -1,
});

// A yes or a no, or nothing for any other value
const consentAnswer = (value: unknown) =>
  value === '1' || value === '0' ? value : undefined;

// The website's consent version (CONSENT_VERSION on postqueen.ai). An answer
// given under an older version was given to other wording, and counts as none.
export const SITE_CONSENT_VERSION = 4;

// The visitor's answer on ads measurement, from the first place that has
// one: the request's own `ads_consent`, the app's `pq_ads_consent` cookie,
// then the marketing choice in the website's `pq_consent` cookie
// (`v=<n>&marketing=1&analytics=0`, from SITE_CONSENT_VERSION on). No answer
// at all is a no: the server sends the ads platforms nothing, and keeps
// nothing for them, without a yes.
export const adsConsent = (
  req: { body?: any; cookies?: Record<string, any> },
  body: { ads_consent?: unknown } | undefined = req?.body
): '1' | '0' => {
  const site =
    typeof req?.cookies?.pq_consent === 'string'
      ? new URLSearchParams(req.cookies.pq_consent)
      : undefined;
  const marketing =
    Number(site?.get('v')) >= SITE_CONSENT_VERSION
      ? site?.get('marketing')
      : undefined;
  return (
    consentAnswer(body?.ads_consent) ||
    consentAnswer(req?.cookies?.pq_ads_consent) ||
    consentAnswer(marketing) ||
    '0'
  );
};
