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

// A yes or a no, or nothing for any other value
const consentAnswer = (value: unknown) =>
  value === '1' || value === '0' ? value : undefined;

// The visitor's answer on ads measurement, from the first place that has
// one: the request's own `ads_consent`, the app's `pq_ads_consent` cookie,
// then the marketing choice in the website's `pq_consent` cookie
// (`v=<n>&marketing=1&analytics=0`). No answer at all is a no: the server
// sends the ads platforms nothing, and keeps nothing for them, without a yes.
export const adsConsent = (
  req: { body?: any; cookies?: Record<string, any> },
  body: { ads_consent?: unknown } | undefined = req?.body
): '1' | '0' => {
  const site =
    typeof req?.cookies?.pq_consent === 'string'
      ? new URLSearchParams(req.cookies.pq_consent).get('marketing')
      : undefined;
  return (
    consentAnswer(body?.ads_consent) ||
    consentAnswer(req?.cookies?.pq_ads_consent) ||
    consentAnswer(site) ||
    '0'
  );
};
