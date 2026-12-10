export const LINKABLE_PROVIDERS = [
  'GOOGLE',
  'GITHUB',
  'APPLE',
  'GENERIC',
  'FARCASTER',
  'WALLET',
] as const;

export type LinkableProvider = (typeof LINKABLE_PROVIDERS)[number];

export const isLinkableProvider = (provider: string): provider is LinkableProvider =>
  (LINKABLE_PROVIDERS as readonly string[]).includes(provider.toUpperCase());

export const hasPasswordHash = (password?: string | null) =>
  !!password && password.startsWith('$2');

/** Remaining login methods after dropping one identity must still be > 0. */
export const canUnlinkIdentity = (
  hasPassword: boolean,
  identityCount: number
) => (hasPassword ? 1 : 0) + identityCount > 1;

export type LinkIdentityDecision =
  | { ok: true; reason: 'create' | 'already' }
  | { ok: false; reason: 'taken' | 'provider_taken' };

/**
 * Link this provider account onto currentUserId.
 * taken: another user already owns (provider, accountId).
 * provider_taken: this user already has a different account for the provider.
 */
export const decideLinkIdentity = (args: {
  currentUserId: string;
  existingOwnerId?: string | null;
  currentProviderOwnerId?: string | null;
}): LinkIdentityDecision => {
  if (args.existingOwnerId && args.existingOwnerId !== args.currentUserId) {
    return { ok: false, reason: 'taken' };
  }
  if (
    args.currentProviderOwnerId &&
    args.currentProviderOwnerId !== args.currentUserId
  ) {
    return { ok: false, reason: 'taken' };
  }
  if (args.existingOwnerId === args.currentUserId) {
    return { ok: true, reason: 'already' };
  }
  if (args.currentProviderOwnerId === args.currentUserId) {
    return { ok: false, reason: 'provider_taken' };
  }
  return { ok: true, reason: 'create' };
};

export const normalizeEmail = (email: string) => email.trim().toLowerCase();

export const emailsMatch = (left: string, right: string) =>
  normalizeEmail(left) === normalizeEmail(right);

/**
 * An address for a case-insensitive Prisma `equals`, which Postgres runs as
 * ILIKE: there `_` stands for any one character and `%` for any run of them,
 * so an address holding either would also match addresses it is not.
 * Escaped, it matches itself and nothing else.
 */
export const exactEmail = (email: string) => email.replace(/[\\%_]/g, '\\$&');

/** Password login / forgot: LOCAL with a hash, else any provider with a hash. */
export const pickUserWithPassword = <
  T extends { providerName: string; password?: string | null }
>(
  rows: T[]
): T | null =>
  rows.find(
    (row) => row.providerName === 'LOCAL' && hasPasswordHash(row.password)
  ) ||
  rows.find((row) => hasPasswordHash(row.password)) ||
  null;

/**
 * The ways into an account that proving its address does not vouch for:
 * its password, and the sign-ins linked to it but the provider it was made
 * with (a LOCAL row also keeps a linked Google or Apple id on itself). On an
 * account nobody had proven the inbox of, any of them may have been set up
 * by someone other than the inbox's owner (UsersService.proveEmail).
 */
export const signInsBesidesInbox = <
  T extends { provider: string }
>(
  user: {
    providerName: string;
    password?: string | null;
    providerId?: string | null;
    appleProviderId?: string | null;
  },
  identities: T[]
) => {
  const password = hasPasswordHash(user.password);
  const linked = identities.filter((row) => row.provider !== user.providerName);
  const linkedIds =
    (user.providerName === 'LOCAL' && !!user.providerId) ||
    (user.providerName !== 'APPLE' && !!user.appleProviderId);
  const others = linked.length > 0 || linkedIds;
  return { password, identities: linked, others, any: password || others };
};

/**
 * The workspace name of a sign-up that never sees the company form (Google,
 * Apple, an emailed code): the email's local part, or "Workspace" when that
 * is too short to be one.
 */
export const oauthWorkspaceName = (email: string) => {
  const prefix = email.split('@')[0] || '';
  return prefix.length >= 3 ? prefix.slice(0, 64) : 'Workspace';
};

/**
 * What `/auth/oauth/:provider/exists` answers when Google or Apple did not
 * verify the address and no account is linked to that sign-in. The sign-up
 * page matches it to send the person to sign-in with
 * `?error=unverified_email`, never with the text itself, so a link cannot
 * put words on that page.
 */
export const UNVERIFIED_PROVIDER_EMAIL =
  'Your account has no verified email, please verify it with the provider and try again';

export const sessionsNotBeforeFrom = (nowMs = Date.now()) =>
  new Date(Math.floor(nowMs / 1000) * 1000);

/** A set-password email token must not skip current-password once a hash exists. */
export const canCompleteSetPasswordWithToken = (hasPassword: boolean) =>
  !hasPassword;

export const oauthLinkNonceFromState = (state?: string) =>
  !!state && state.startsWith('link-') && state.length > 5
    ? state.slice(5)
    : null;

export const oauthLinkTicketMatchesState = (
  nonce: string | undefined,
  state?: string
) => {
  const expected = oauthLinkNonceFromState(state);
  return !!nonce && !!expected && nonce === expected;
};

/**
 * After unlinking the native providerName, keep login working: LOCAL if a
 * password remains, otherwise the next remaining identity.
 */
export const nextProviderNameAfterUnlink = (args: {
  nativeProvider: string;
  unlinkedProvider: string;
  hasPassword: boolean;
  remainingProviders: string[];
}): string | null => {
  if (args.nativeProvider !== args.unlinkedProvider) {
    return null;
  }
  if (args.hasPassword) {
    return 'LOCAL';
  }
  return args.remainingProviders[0] || null;
};
