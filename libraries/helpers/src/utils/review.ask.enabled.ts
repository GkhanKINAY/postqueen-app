/**
 * The review page this installation asks its users to review it on, from
 * REVIEW_ASK_URL, or undefined: unset, empty, or anything but an https
 * address. Undefined switches the review ask off everywhere: no banner above
 * the calendar, no block in the digest email, and its routes answer nothing.
 *
 * Its own switch on purpose, never billing or IS_GENERAL: a self-hosted
 * install that runs its own Stripe has both, and must never send its users to
 * PostQueen's review page. Read by the backend (UsersService) and by the
 * frontend layout, which leaves the banner unmounted while this is off.
 */
export const reviewAskUrl = (setting = process.env.REVIEW_ASK_URL) => {
  const value = setting?.trim();
  if (!value) {
    return undefined;
  }
  try {
    const url = new URL(value);
    return url.protocol === 'https:' &&
      !!url.hostname &&
      !url.username &&
      !url.password
      ? url.href
      : undefined;
  } catch {
    return undefined;
  }
};

export const isReviewAskEnabled = () => !!reviewAskUrl();

// Review sites by a label of their host, so country hosts match too
// (uk.trustpilot.com, capterra.co.uk).
const REVIEW_SITES: Record<string, string> = {
  trustpilot: 'Trustpilot',
  g2: 'G2',
  capterra: 'Capterra',
  getapp: 'GetApp',
  softwareadvice: 'Software Advice',
  trustradius: 'TrustRadius',
  producthunt: 'Product Hunt',
  saashub: 'SaaSHub',
  alternativeto: 'AlternativeTo',
};

/**
 * The name the copy gives the review site, read from the URL's host. Null for
 * a host it does not know, and the copy then names no site.
 */
export const reviewAskPlatform = (url: string) => {
  try {
    const labels = new URL(url).hostname.toLowerCase().split('.');
    const site = labels.find((label) =>
      Object.prototype.hasOwnProperty.call(REVIEW_SITES, label),
    );
    return site ? REVIEW_SITES[site] : null;
  } catch {
    return null;
  }
};
