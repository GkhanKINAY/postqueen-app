import { usePathname, useSearchParams } from 'next/navigation';

// Pages whose address carries a secret. No ads tag (Meta, X, LinkedIn,
// TikTok, Google Tag Manager) and no DataFast loads on them, so the address never
// reaches a third party: a tag reads the page's address, and LinkedIn's and
// DataFast's send it with every page view. A tag left out here loads on the
// next ordinary page the visitor opens. These pages are reached from an
// email, a shared link or another site, so they are entered with a full page
// load, before any tag ran.
const UNTRACKED_PATHS = [
  // /auth/forgot/[token], the password reset link
  '/auth/forgot/',
  // /auth/activate/[code], the activation link
  '/auth/activate/',
  // /integrations/connect/[token] and the channels' OAuth callbacks
  // (/integrations/social/[provider]?code=&state=)
  '/integrations/',
  // the OAuth consent page: client, redirect, state and PKCE challenge
  '/oauth/',
  // /data-deletion/[code], the status page Meta links to
  '/data-deletion/',
  // the emailed agency approve / decline links
  '/agencies/action/',
  // /unsubscribe?token=
  '/unsubscribe',
  // /review-ask/[action]?user=&sig=, the review ask links of the digest email
  '/review-ask/',
  // /p/[id], a post preview anyone with the link can open
  '/p/',
];

// Query parameters that carry a secret on whatever page they land: OAuth
// returns (sign-in, sign-up, linking an account), the invite, the email
// change and set password links, the OAuth return address of the sign-in
// page, and Stripe's redirect back from a payment check.
const SECRET_PARAMS = [
  'code',
  'state',
  'token',
  'org',
  // the same invite, handed on to the app page that asks about it (proxy.ts)
  'join',
  'returnUrl',
  'confirmEmail',
  'setPassword',
  'payment_intent_client_secret',
  'setup_intent_client_secret',
];

export const isUntrackedPage = (
  pathname: string,
  search?: { has: (name: string) => boolean } | null
) =>
  UNTRACKED_PATHS.some((path) => pathname.startsWith(path)) ||
  SECRET_PARAMS.some((param) => !!search?.has(param));

// For the ads tags and DataFast: false on a page whose address carries a
// secret.
export const useTrackingAllowed = () => {
  const pathname = usePathname();
  const search = useSearchParams();
  return !isUntrackedPage(pathname || '', search);
};
