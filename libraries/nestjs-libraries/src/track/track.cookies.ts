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
