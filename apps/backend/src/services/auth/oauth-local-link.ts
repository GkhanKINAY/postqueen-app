import { emailsMatch } from '@gitroom/helpers/auth/account-security';

/** `emailVerified`: the provider says it verified `email` (getUser). */
export type OauthIdentity = {
  id: string;
  email?: string | null;
  emailVerified?: boolean;
};

export type LinkableUser = {
  id: string;
  email: string;
  activated: boolean;
  providerId?: string | null;
  appleProviderId?: string | null;
  emailVerifiedAt?: Date | null;
};

export type OauthUserStore<T extends LinkableUser = LinkableUser> = {
  getUserByProvider: (
    providerId: string,
    provider: string,
  ) => Promise<T | null>;
  getUserByEmail: (email: string) => Promise<T | null>;
  attachProviderId: (userId: string, providerId: string) => Promise<unknown>;
  attachAppleProviderId?: (
    userId: string,
    appleProviderId: string,
  ) => Promise<unknown>;
  activateUser: (userId: string) => Promise<unknown>;
  /**
   * The sign-in found `user` by its address and proved its inbox: an
   * account nobody had proven loses the sign-ins someone else could have set
   * on it first (UsersService.proveEmail). Resolves to the account as it is
   * after that.
   */
  proveEmail: (user: T, provider: 'GOOGLE' | 'APPLE') => Promise<T>;
  /** The sign-in named the address of an account it already belonged to. */
  markEmailVerified: (userId: string) => Promise<unknown>;
};

// Google userinfo and Apple's identity token are a verified inbox when they
// say the address is verified (`emailVerified`), and only then does the
// address find an account. Password login keeps providerName LOCAL.
export const shouldLinkOauthToLocalEmail = (
  provider: string,
  identity: Pick<OauthIdentity, 'email' | 'emailVerified'>,
) =>
  (provider === 'GOOGLE' || provider === 'APPLE') &&
  !!identity.email &&
  identity.emailVerified === true;

/** The provider vouches for the very address the account has. */
export const provesAccountEmail = (
  identity: Pick<OauthIdentity, 'email' | 'emailVerified'>,
  accountEmail?: string | null,
) =>
  identity.emailVerified === true &&
  !!identity.email &&
  !!accountEmail &&
  emailsMatch(identity.email, accountEmail);

export const shouldLinkGoogleToLocalEmail = (
  provider: string,
  email?: string | null,
) => provider === 'GOOGLE' && !!email;

export const shouldAttachGoogleId = (
  existingProviderId?: string | null,
  googleId?: string,
) => !existingProviderId || existingProviderId === googleId;

export const shouldAttachAppleId = (
  existingAppleId?: string | null,
  appleId?: string,
) => !existingAppleId || existingAppleId === appleId;

// OTP / password-register: any existing row with this inbox is the account.
export const existingAccountForEmail = <T>(
  local: T | null,
  anyProvider: T | null,
): T | null => local ?? anyProvider;

export const shouldBlockLocalRegister = (anyProvider: unknown) => !!anyProvider;

/** Google and Apple already proved the inbox. Do not ask for a company name. */
export const shouldCompleteOauthWithoutOrgForm = (provider: string) =>
  provider === 'GOOGLE' || provider === 'APPLE';

export const oauthWorkspaceName = (email: string) => {
  const prefix = email.split('@')[0] || '';
  return prefix.length >= 3 ? prefix.slice(0, 64) : 'Workspace';
};

export async function linkLocalGoogleAccount<T extends LinkableUser>(
  local: T,
  googleId: string,
  users: OauthUserStore<T>,
): Promise<T> {
  if (shouldAttachGoogleId(local.providerId, googleId)) {
    await users.attachProviderId(local.id, googleId);
    local.providerId = googleId;
  }

  // Same as OTP: proving the inbox activates a LOCAL account waiting on email.
  if (!local.activated) {
    await users.activateUser(local.id);
    local.activated = true;
  }

  return local;
}

export async function linkLocalAppleAccount<T extends LinkableUser>(
  local: T,
  appleId: string,
  users: OauthUserStore<T>,
): Promise<T> {
  if (
    shouldAttachAppleId(local.appleProviderId, appleId) &&
    users.attachAppleProviderId
  ) {
    await users.attachAppleProviderId(local.id, appleId);
    local.appleProviderId = appleId;
  }

  if (!local.activated) {
    await users.activateUser(local.id);
    local.activated = true;
  }

  return local;
}

export async function findExistingOauthUser<T extends LinkableUser>(
  provider: string,
  identity: OauthIdentity,
  users: OauthUserStore<T>,
): Promise<T | null> {
  // Email-first: a leftover GOOGLE/APPLE row must not win over LOCAL with the
  // same inbox. That is the duplicate this product must not keep creating.
  if (shouldLinkOauthToLocalEmail(provider, identity)) {
    const found = await users.getUserByEmail(identity.email!);
    if (found) {
      // Proven before this sign-in is attached, so only what someone else
      // could have set on the account goes, never the sign-in in hand.
      const local = await users.proveEmail(found, provider as 'GOOGLE' | 'APPLE');
      if (provider === 'APPLE') {
        return linkLocalAppleAccount(local, identity.id, users);
      }
      return linkLocalGoogleAccount(local, identity.id, users);
    }
  }

  // Found by the provider's own id, the sign-in already belongs to the
  // account: one that names the account's own address as verified proves
  // that inbox (a GitHub account, a Google one linked in Settings).
  const user = await users.getUserByProvider(identity.id, provider);
  if (user && !user.emailVerifiedAt && provesAccountEmail(identity, user.email)) {
    await users.markEmailVerified(user.id);
  }
  return user;
}
