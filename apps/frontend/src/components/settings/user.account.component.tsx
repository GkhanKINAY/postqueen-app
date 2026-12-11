'use client';

import React, {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { useT } from '@gitroom/react/translation/get.transation.service.client';
import {
  browserTimezone,
  isTimezone,
  setUserTimezone,
} from '@gitroom/frontend/components/layout/set.timezone';
import { useFetch } from '@gitroom/helpers/utils/custom.fetch';
import { useUser, useRevalidateIdentity } from '@gitroom/frontend/components/layout/user.context';
import { useToaster } from '@gitroom/react/toaster/toaster';
import useSWR from 'swr';
import { Button } from '@gitroom/react/form/button';
import { deleteDialog } from '@gitroom/react/helpers/delete.dialog';
import { useVariables } from '@gitroom/react/helpers/variable.context';
import { useSearchParams } from 'next/navigation';
import DeleteAccountComponent from '@gitroom/frontend/components/settings/delete-account.component';
import { Skeleton } from '@gitroom/react/ui/skeleton';
import { isLinkOauthState } from '@gitroom/frontend/components/auth/google-login-return';
import { adsConsentValue } from '@gitroom/frontend/components/layout/ads.consent';
import { modalFieldClass } from '@gitroom/frontend/components/layout/new-modal';
import clsx from 'clsx';

const quietBtn =
  'h-[32px] shrink-0 rounded-pqSm px-[13px] text-[12.5px] font-[500] text-pqText shadow-[inset_0_0_0_1px_var(--border)] transition-colors hover:bg-pqHover';

const ghostBtn =
  'h-[40px] shrink-0 rounded-[10px] px-[13px] text-[12.5px] font-[500] text-pqMuted transition-colors hover:bg-pqHover hover:text-pqText';

const PencilIcon = () => (
  <svg
    viewBox="0 0 24 24"
    width="15"
    height="15"
    fill="none"
    aria-hidden="true"
  >
    <path
      d="M12 20h9M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4 12.5-12.5Z"
      stroke="currentColor"
      strokeWidth="1.7"
      strokeLinecap="round"
      strokeLinejoin="round"
    />
  </svg>
);

const SIGN_INS_WITHOUT_EMAIL = ['FARCASTER', 'WALLET', 'GENERIC'];

type IdentityProvider = {
  provider: string;
  enabled: boolean;
  linked: boolean;
};

type IdentitiesResponse = {
  email?: string;
  name?: string | null;
  hasPassword: boolean;
  canUnlink: boolean;
  providers: IdentityProvider[];
};

const providerLabel = (
  provider: string,
  t: (key: string, fallback: string) => string,
  oauthDisplayName?: string
) => {
  switch (provider) {
    case 'GOOGLE':
      return t('google', 'Google');
    case 'GITHUB':
      return t('github', 'GitHub');
    case 'APPLE':
      return t('apple', 'Apple');
    case 'GENERIC':
      return oauthDisplayName || t('oidc', 'OIDC');
    case 'FARCASTER':
      return t('farcaster', 'Farcaster');
    case 'WALLET':
      return t('wallet', 'Wallet');
    default:
      return provider;
  }
};

// Every IANA zone the browser knows, with its offset right now. Chrome's list
// has no UTC, so it is added. The saved one is kept even when this browser
// does not list it, so the select can show it.
const timezoneOptions = (saved: string) => {
  const intl = Intl as typeof Intl & {
    supportedValuesOf?: (key: 'timeZone') => string[];
  };
  const listed = intl.supportedValuesOf?.('timeZone') || [];
  const zones = listed.includes('UTC') ? listed : ['UTC', ...listed];
  const all =
    saved && !zones.includes(saved) && isTimezone(saved)
      ? [saved, ...zones]
      : zones;
  const now = Date.now();
  return all.map((zone) => {
    const offset = new Intl.DateTimeFormat('en-US', {
      timeZone: zone,
      timeZoneName: 'shortOffset',
    })
      .formatToParts(now)
      .find((part) => part.type === 'timeZoneName')?.value;
    return { zone, label: offset ? `${zone} (${offset})` : zone };
  });
};

const useIdentities = () => {
  const fetch = useFetch();
  const load = useCallback(async () => {
    const res = await fetch('/user/identities');
    if (!res.ok) {
      throw new Error('Failed to load identities');
    }
    return (await res.json()) as IdentitiesResponse;
  }, [fetch]);
  return useSWR('user-identities', load, {
    revalidateOnFocus: false,
    revalidateOnReconnect: false,
  });
};

// Takes the one-time value a link or a sign-in handed this page (setPassword,
// confirmEmail, code) off the address. Not with router.replace: that is a
// navigation, and /settings is also the intercepted `@modal/(.)settings`, so
// it opened a second Settings over this one, without the value. The set
// password form people could see was that one, and it could not use the
// link. The state is null on purpose, as when the calendar drops `now`
// (calendar.context.tsx): Next then moves its search params along, so the
// value cannot come back. writeSettingsSearch hands Next's own state back,
// which Next leaves alone. The tab is kept as it is now, since another can
// be picked while a request is answered, and a request that answers after
// the person closed Settings leaves the page they went to alone.
const leaveOneTimeLink = () => {
  if (window.location.pathname !== '/settings') {
    return;
  }
  const tab = new URLSearchParams(window.location.search).get('tab');
  const params = new URLSearchParams(tab ? { tab } : {});
  const q = params.toString();
  window.history.replaceState(null, '', q ? `/settings?${q}` : '/settings');
};

/**
 * Personal account: name, email, password, sign out of all devices,
 * connected accounts, timezone, delete. The timezone is
 * `User.timezoneName` (IANA); empty is the browser's.
 */
export const UserAccountComponent = () => {
  const t = useT();
  const fetch = useFetch();
  const user = useUser();
  const toaster = useToaster();
  const revalidateIdentity = useRevalidateIdentity();
  const { data, mutate, isLoading, error } = useIdentities();
  const { oauthDisplayName, isGeneral, genericOauth } = useVariables();
  const search = useSearchParams();
  const detectedTz = useMemo(() => browserTimezone(), []);
  // The zone being saved; the select shows the stored one otherwise.
  const [pendingTimezone, setPendingTimezone] = useState<string | null>(null);
  const zones = useMemo(
    () => timezoneOptions(user?.timezoneName || ''),
    [user?.timezoneName]
  );

  const [name, setName] = useState(user?.name || '');
  const [nameOpen, setNameOpen] = useState(false);
  const [savingName, setSavingName] = useState(false);
  const [emailOpen, setEmailOpen] = useState(false);
  const [nextEmail, setNextEmail] = useState('');
  const [emailPassword, setEmailPassword] = useState('');
  const [passwordOpen, setPasswordOpen] = useState(false);
  const [currentPassword, setCurrentPassword] = useState('');
  const [password, setPassword] = useState('');
  const [repeatPassword, setRepeatPassword] = useState('');
  const [setPasswordToken, setSetPasswordToken] = useState('');
  const [savingAuth, setSavingAuth] = useState(false);
  // The email token and the sign-in code each work once. The effects below
  // run again whenever a dependency changes, which can happen before
  // leaveOneTimeLink takes them off the address, so each value is sent once.
  const confirmedFor = useRef<string | null>(null);
  const linkedFor = useRef<string | null>(null);

  useEffect(() => {
    setName(user?.name || '');
  }, [user?.name]);

  useEffect(() => {
    const confirmEmail = search.get('confirmEmail');
    const setPasswordParam = search.get('setPassword');
    if (confirmEmail && confirmedFor.current !== confirmEmail) {
      confirmedFor.current = confirmEmail;
      (async () => {
        const res = await fetch('/user/email/confirm', {
          method: 'POST',
          body: JSON.stringify({ token: confirmEmail }),
        });
        if (res.ok) {
          toaster.show(t('email_updated', 'Email updated'), 'success');
          await revalidateIdentity();
          await mutate();
        } else {
          const { message } = await res.json().catch(() => ({ message: '' }));
          toaster.show(
            message || t('email_update_failed', 'Could not update email'),
            'warning'
          );
        }
        leaveOneTimeLink();
      })();
    }
    if (setPasswordParam) {
      setSetPasswordToken(setPasswordParam);
      setPasswordOpen(true);
      leaveOneTimeLink();
    }
  }, [search, fetch, toaster, t, revalidateIdentity, mutate]);

  useEffect(() => {
    const code = search.get('code');
    const state = search.get('state');
    if (!code || !isLinkOauthState(state) || linkedFor.current === code) {
      return;
    }
    linkedFor.current = code;
    const provider = (
      search.get('provider') ||
      (genericOauth ? 'GENERIC' : isGeneral ? 'GOOGLE' : 'GITHUB')
    ).toUpperCase();
    (async () => {
      const res = await fetch(`/auth/oauth/${provider}/exists`, {
        method: 'POST',
        // the answer on ads measurement, as every route that reads it is
        // told, so a stale cookie cannot stand in for it
        body: JSON.stringify({ code, state, ads_consent: adsConsentValue() }),
      });
      if (res.ok) {
        toaster.show(
          t('account_linked', 'Account connected'),
          'success'
        );
        await mutate();
      } else {
        const message = await res.text();
        toaster.show(
          message || t('account_link_failed', 'Could not connect this account'),
          'warning'
        );
      }
      leaveOneTimeLink();
    })();
  }, [search, fetch, genericOauth, isGeneral, toaster, t, mutate]);

  const saveName = useCallback(async () => {
    const fullname = name.trim();
    if (fullname === (user?.name || '').trim()) {
      setNameOpen(false);
      return;
    }
    if (fullname.length < 3) {
      toaster.show(
        t('name_too_short', 'Name must be at least 3 characters'),
        'warning'
      );
      return;
    }
    setSavingName(true);
    try {
      const res = await fetch('/user/personal', {
        method: 'POST',
        body: JSON.stringify({ fullname }),
      });
      if (!res.ok) {
        toaster.show(t('could_not_save', 'Could not save'), 'warning');
        return;
      }
      await revalidateIdentity({ name: fullname });
      toaster.show(t('settings_updated', 'Settings updated'), 'success');
      setNameOpen(false);
    } finally {
      setSavingName(false);
    }
  }, [name, user?.name, fetch, toaster, t, revalidateIdentity]);

  const saveTimezone = useCallback(
    async (value: string) => {
      setPendingTimezone(value);
      const res = await fetch('/user/timezone', {
        method: 'POST',
        body: JSON.stringify({ timezoneName: value || null }),
      }).catch((): null => null);
      if (!res?.ok) {
        setPendingTimezone(null);
        toaster.show(
          t('could_not_save_timezone', 'Could not save the timezone'),
          'warning'
        );
        return;
      }
      // Everything on screen was rendered in the previous timezone. Stored
      // first, so the reload starts in the new one.
      setUserTimezone(value || null);
      window.location.reload();
    },
    [fetch, toaster, t]
  );

  const requestEmail = useCallback(async () => {
    setSavingAuth(true);
    try {
      const res = await fetch('/user/email/request', {
        method: 'POST',
        body: JSON.stringify({
          email: nextEmail,
          password: emailPassword || undefined,
        }),
      });
      if (!res.ok) {
        const { message } = await res.json().catch(() => ({ message: '' }));
        toaster.show(
          message || t('email_update_failed', 'Could not update email'),
          'warning'
        );
        return;
      }
      toaster.show(
        t(
          'email_confirm_sent',
          'Check the new inbox to confirm the change'
        ),
        'success'
      );
      setEmailOpen(false);
      setNextEmail('');
      setEmailPassword('');
    } finally {
      setSavingAuth(false);
    }
  }, [fetch, nextEmail, emailPassword, toaster, t]);

  const hasPassword = data?.hasPassword ?? false;

  const savePassword = useCallback(async () => {
    if (password.length < 8) {
      toaster.show(
        t('password_too_short', 'Password must be at least 8 characters'),
        'warning'
      );
      return;
    }
    if (password !== repeatPassword) {
      toaster.show(t('passwords_do_not_match', 'Passwords do not match'), 'warning');
      return;
    }
    setSavingAuth(true);
    try {
      const res = await fetch('/user/password', {
        method: 'POST',
        body: JSON.stringify({
          currentPassword: currentPassword || undefined,
          password,
          repeatPassword,
          token: hasPassword ? undefined : setPasswordToken || undefined,
        }),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) {
        toaster.show(
          body.message ||
            t('password_update_failed', 'Could not update password'),
          'warning'
        );
        return;
      }
      if (body.emailed) {
        toaster.show(
          t(
            'password_confirm_sent',
            'Check your email to confirm the new password'
          ),
          'success'
        );
      } else {
        toaster.show(
          t(
            'other_sessions_signed_out',
            'Password updated. Other sessions were signed out.'
          ),
          'success'
        );
      }
      setPasswordOpen(false);
      setCurrentPassword('');
      setPassword('');
      setRepeatPassword('');
      setSetPasswordToken('');
      await mutate();
    } finally {
      setSavingAuth(false);
    }
  }, [
    password,
    repeatPassword,
    currentPassword,
    setPasswordToken,
    hasPassword,
    fetch,
    toaster,
    t,
    mutate,
  ]);

  const connectProvider = useCallback(
    async (provider: string) => {
      const res = await fetch(`/user/identities/${provider}/link`, {
        method: 'POST',
      });
      if (!res.ok) {
        const { message } = await res.json().catch(() => ({ message: '' }));
        toaster.show(
          message || t('account_link_failed', 'Could not connect this account'),
          'warning'
        );
        return;
      }
      const { url } = await res.json();
      if (!url || !String(url).startsWith('http')) {
        toaster.show(
          t('account_link_failed', 'Could not connect this account'),
          'warning'
        );
        return;
      }
      window.location.href = url;
    },
    [fetch, toaster, t]
  );

  const unlinkProvider = useCallback(
    async (provider: string) => {
      if (
        !(await deleteDialog(
          t(
            'unlink_account_confirm',
            'Unlink this sign-in method from your account?'
          ),
          t('unlink', 'Unlink')
        ))
      ) {
        return;
      }
      const res = await fetch(`/user/identities/${provider}`, {
        method: 'DELETE',
      });
      if (!res.ok) {
        const { message } = await res.json().catch(() => ({ message: '' }));
        toaster.show(
          message || t('account_unlink_failed', 'Could not unlink this account'),
          'warning'
        );
        return;
      }
      toaster.show(t('account_unlinked', 'Account unlinked'), 'success');
      await mutate();
    },
    [fetch, toaster, t, mutate]
  );

  // Every other session ends; the answer carries a new one for this browser,
  // so nothing here reloads.
  const signOutAll = useCallback(async () => {
    if (
      !(await deleteDialog(
        t(
          'sign_out_all_devices_confirm',
          'Sign out on every other browser and device? You stay signed in here.'
        ),
        t('sign_out', 'Sign out')
      ))
    ) {
      return;
    }
    const res = await fetch('/user/logout-all', { method: 'POST' });
    if (!res.ok) {
      const { message } = await res.json().catch(() => ({ message: '' }));
      toaster.show(
        message ||
          t('sign_out_all_devices_failed', 'Could not sign out the other devices'),
        'warning'
      );
      return;
    }
    toaster.show(
      t(
        'signed_out_all_devices',
        'Signed out on every other browser and device.'
      ),
      'success'
    );
  }, [fetch, toaster, t]);

  const providers = (data?.providers || []).filter((row) => row.enabled);

  if (isLoading && !data) {
    return (
      <div className="mt-[18px] flex flex-col gap-[10px]">
        {[0, 1, 2].map((i) => (
          <div
            key={i}
            className="rounded-pqMd bg-pqPop p-[15px_16px] shadow-[inset_0_0_0_1px_var(--border)]"
          >
            <Skeleton className="h-[13px] w-[28%]" />
            <Skeleton className="mt-[8px] h-[11px] w-[54%]" />
            <Skeleton className="mt-[12px] h-[40px] w-full rounded-[10px]" />
          </div>
        ))}
      </div>
    );
  }

  if (error && !data) {
    return (
      <div className="mt-[18px] rounded-pqMd bg-pqPop p-[15px_16px] shadow-[inset_0_0_0_1px_var(--border)]">
        <div className="text-[13.5px] font-[600] text-pqText">
          {t('account', 'Account')}
        </div>
        <div className="mt-[6px] text-[12.5px] text-pqMuted">
          {t('account_load_failed', 'Could not load your account settings.')}
        </div>
        <button
          type="button"
          onClick={() => mutate()}
          className="mt-[12px] h-[32px] rounded-pqSm px-[13px] text-[12.5px] font-[500] text-pqText shadow-[inset_0_0_0_1px_var(--border)] hover:bg-pqHover"
        >
          {t('retry', 'Retry')}
        </button>
      </div>
    );
  }

  const nameDirty = name.trim() !== (user?.name || '').trim();
  // Farcaster, Wallet and single sign-on accounts may have no real email, so
  // they get their user ID to give support when they need their account found.
  const signsInWithoutEmail = SIGN_INS_WITHOUT_EMAIL.includes(
    user?.providerName || ''
  );

  return (
    <div data-pq="account-settings" className="mt-[18px] flex flex-col gap-[10px]">
      <div className="rounded-pqMd bg-pqPop p-[15px_16px] shadow-[inset_0_0_0_1px_var(--border)]">
        <div className="text-[13.5px] font-[600] text-pqText">
          {t('profile', 'Profile')}
        </div>
        <div className="mt-[2px] text-[12px] text-pqMuted">
          {t('profile_description', 'Your name as it appears to your team.')}
        </div>
        {!nameOpen ? (
          <div
            data-pq="account-name"
            className="mt-[14px] flex items-center gap-[10px]"
          >
            <div className="min-w-0 flex-1 truncate text-[15px] font-[600] text-pqText">
              {user?.name || t('name', 'Name')}
            </div>
            <button
              type="button"
              aria-label={t('edit', 'Edit')}
              onClick={() => {
                setName(user?.name || '');
                setNameOpen(true);
              }}
              className="grid size-[32px] shrink-0 place-items-center rounded-[8px] text-pqMuted transition-colors hover:bg-pqHover hover:text-pqText"
            >
              <PencilIcon />
            </button>
          </div>
        ) : (
          <div data-pq="account-name-edit" className="mt-[14px] flex flex-col gap-[10px]">
            <input
              value={name}
              autoFocus
              onChange={(event) => setName(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === 'Enter') {
                  event.preventDefault();
                  void saveName();
                }
                if (event.key === 'Escape') {
                  setName(user?.name || '');
                  setNameOpen(false);
                }
              }}
              className={modalFieldClass}
            />
            <div className="flex flex-wrap items-center justify-end gap-[8px]">
              <Button
                loading={savingName}
                disabled={!nameDirty}
                onClick={saveName}
                className="h-[40px] shrink-0 rounded-[10px] px-[18px] text-[13.5px] font-[600]"
              >
                {t('save', 'Save')}
              </Button>
              <button
                type="button"
                onClick={() => {
                  setName(user?.name || '');
                  setNameOpen(false);
                }}
                className={ghostBtn}
              >
                {t('cancel', 'Cancel')}
              </button>
            </div>
          </div>
        )}

        <div className="mt-[16px] border-t border-pqLine pt-[16px]">
          <div className="flex items-start justify-between gap-[12px]">
            <div className="min-w-0">
              <div className="text-[13px] font-[500] text-pqMuted">
                {t('email', 'Email')}
              </div>
              <div className="mt-[4px] truncate text-[14px] font-[600] text-pqText">
                {user?.email}
              </div>
            </div>
            {!emailOpen && (
              <button
                type="button"
                onClick={() => setEmailOpen(true)}
                className={quietBtn}
              >
                {t('change', 'Change')}
              </button>
            )}
          </div>
          {emailOpen && (
            <div className="mt-[12px] flex flex-col gap-[10px]">
              <input
                type="email"
                value={nextEmail}
                onChange={(event) => setNextEmail(event.target.value)}
                placeholder={t('new_email', 'New email')}
                className={modalFieldClass}
                autoComplete="email"
              />
              {hasPassword && (
                <input
                  type="password"
                  value={emailPassword}
                  onChange={(event) => setEmailPassword(event.target.value)}
                  placeholder={t('current_password', 'Current password')}
                  className={modalFieldClass}
                  autoComplete="current-password"
                />
              )}
              <div className="flex flex-wrap items-center justify-end gap-[8px]">
                <Button
                  loading={savingAuth}
                  onClick={requestEmail}
                  className="h-[40px] shrink-0 rounded-[10px] px-[18px] text-[13.5px] font-[600]"
                >
                  {t('send_confirmation', 'Send confirmation')}
                </Button>
                <button
                  type="button"
                  onClick={() => {
                    setEmailOpen(false);
                    setNextEmail('');
                    setEmailPassword('');
                  }}
                  className={ghostBtn}
                >
                  {t('cancel', 'Cancel')}
                </button>
              </div>
            </div>
          )}
        </div>

        {signsInWithoutEmail && (
          <div
            data-pq="account-user-id"
            className="mt-[16px] border-t border-pqLine pt-[16px]"
          >
            <div className="text-[13px] font-[500] text-pqMuted">
              {t('user_id', 'User ID')}
            </div>
            <div className="mt-[4px] select-all break-all font-mono text-[13px] text-pqText">
              {user?.id}
            </div>
          </div>
        )}
      </div>

      <div className="rounded-pqMd bg-pqPop p-[15px_16px] shadow-[inset_0_0_0_1px_var(--border)]">
        <div className="flex items-start justify-between gap-[12px]">
          <div className="min-w-0">
            <div className="text-[13.5px] font-[600] text-pqText">
              {t('password', 'Password')}
            </div>
            <div className="mt-[2px] text-[12px] leading-[1.45] text-pqMuted">
              {hasPassword
                ? t(
                    'change_password_description',
                    'Changing your password signs out other sessions.'
                  )
                : t(
                    'set_password_description',
                    'Add a password so you can sign in with email as well.'
                  )}
            </div>
          </div>
          {!passwordOpen && (
            <button
              type="button"
              onClick={() => setPasswordOpen(true)}
              className={quietBtn}
            >
              {hasPassword ? t('change', 'Change') : t('set_password', 'Set password')}
            </button>
          )}
        </div>
        {passwordOpen && (
          <div className="mt-[12px] flex flex-col gap-[10px]">
            {hasPassword && (
              <input
                type="password"
                value={currentPassword}
                onChange={(event) => setCurrentPassword(event.target.value)}
                placeholder={t('current_password', 'Current password')}
                className={modalFieldClass}
                autoComplete="current-password"
              />
            )}
            <input
              type="password"
              value={password}
              onChange={(event) => setPassword(event.target.value)}
              placeholder={t('new_password', 'New password')}
              className={modalFieldClass}
              autoComplete="new-password"
            />
            <input
              type="password"
              value={repeatPassword}
              onChange={(event) => setRepeatPassword(event.target.value)}
              placeholder={t('repeat_password', 'Repeat password')}
              className={modalFieldClass}
              autoComplete="new-password"
            />
            <div className="flex flex-wrap items-center justify-end gap-[8px]">
              <Button
                loading={savingAuth}
                onClick={savePassword}
                className="h-[40px] shrink-0 rounded-[10px] px-[18px] text-[13.5px] font-[600]"
              >
                {t('save', 'Save')}
              </Button>
              <button
                type="button"
                onClick={() => {
                  setPasswordOpen(false);
                  setCurrentPassword('');
                  setPassword('');
                  setRepeatPassword('');
                }}
                className={ghostBtn}
              >
                {t('cancel', 'Cancel')}
              </button>
            </div>
          </div>
        )}
      </div>

      <div
        data-pq="account-sign-out-all"
        className="rounded-pqMd bg-pqPop p-[15px_16px] shadow-[inset_0_0_0_1px_var(--border)]"
      >
        <div className="flex items-start justify-between gap-[12px]">
          <div className="min-w-0">
            <div className="text-[13.5px] font-[600] text-pqText">
              {t('sign_out_all_devices', 'Sign out of all devices')}
            </div>
            <div className="mt-[2px] text-[12px] leading-[1.45] text-pqMuted">
              {t(
                'sign_out_all_devices_description',
                'Signs you out on every other browser and device. You stay signed in here.'
              )}{' '}
              {/* Not sessions, so not ended (UsersController.logoutAll).
                  Both are rows of this Account group in the sub-nav; the
                  tabs switch by the settings page's own state, which a pane
                  cannot reach, so they are named rather than linked. */}
              {t(
                'sign_out_all_devices_apps_keep_working',
                'Apps you connected and API keys keep working: revoke apps under Approved Apps, rotate the key under API Keys.'
              )}
            </div>
          </div>
          <button type="button" onClick={signOutAll} className={quietBtn}>
            {t('sign_out', 'Sign out')}
          </button>
        </div>
      </div>

      {providers.length > 0 && (
        <div className="rounded-pqMd bg-pqPop p-[15px_16px] shadow-[inset_0_0_0_1px_var(--border)]">
          <div className="text-[13.5px] font-[600] text-pqText">
            {t('connected_accounts', 'Connected accounts')}
          </div>
          <div className="mt-[2px] text-[12px] leading-[1.45] text-pqMuted">
            {t(
              'connected_accounts_description',
              'Link a sign-in method. You cannot unlink the last one unless a password is set.'
            )}
          </div>
          <div className="mt-[12px] flex flex-col">
            {providers.map((row) => {
              const label = providerLabel(row.provider, t, oauthDisplayName);
              return (
                <div
                  key={row.provider}
                  className="flex items-center gap-[12px] border-b border-pqLine py-[10px] last:border-b-0"
                >
                  <span className="grid size-[36px] shrink-0 place-items-center rounded-[10px] bg-pqSettings text-[13px] font-[700] text-pqText">
                    {label.charAt(0)}
                  </span>
                  <div className="min-w-0 flex-1">
                    <div className="text-[13.5px] font-[600] text-pqText">
                      {label}
                    </div>
                    <div
                      className={clsx(
                        'mt-[1px] text-[12px]',
                        row.linked ? 'text-pqMuted' : 'text-pqSoft'
                      )}
                    >
                      {row.linked
                        ? t('linked', 'Linked')
                        : t('not_connected', 'Not connected')}
                    </div>
                  </div>
                  {row.linked ? (
                    <button
                      type="button"
                      onClick={() => unlinkProvider(row.provider)}
                      disabled={!data?.canUnlink}
                      className="h-[32px] shrink-0 rounded-pqSm px-[13px] text-[12.5px] font-[500] text-pqDanger shadow-[inset_0_0_0_1px_var(--dangerLine)] transition-colors hover:bg-pqDangerSoft disabled:cursor-not-allowed disabled:opacity-40"
                    >
                      {t('unlink', 'Unlink')}
                    </button>
                  ) : (
                    <button
                      type="button"
                      onClick={() => connectProvider(row.provider)}
                      className="h-[32px] shrink-0 rounded-pqSm bg-pqBrand px-[13px] text-[12.5px] font-[600] text-pqOnBrand hover:bg-pqBrandHover"
                    >
                      {t('connect', 'Connect')}
                    </button>
                  )}
                </div>
              );
            })}
          </div>
        </div>
      )}

      <div
        data-pq="account-timezone"
        className="rounded-pqMd bg-pqPop p-[15px_16px] shadow-[inset_0_0_0_1px_var(--border)]"
      >
        <div className="text-[13.5px] font-[600] text-pqText">
          {t('timezone', 'Timezone')}
        </div>
        <div className="mt-[2px] text-[12px] leading-[1.45] text-pqMuted">
          {t(
            'timezone_display_description',
            'How dates and times are shown in the app. Posting times already set for a channel stay at the same moment.'
          )}
        </div>
        <select
          aria-label={t('timezone', 'Timezone')}
          value={pendingTimezone ?? (user?.timezoneName || '')}
          disabled={pendingTimezone !== null}
          onChange={(event) => void saveTimezone(event.target.value)}
          className={clsx(modalFieldClass, 'mt-[12px] disabled:opacity-60')}
        >
          <option value="">
            {t('automatic_timezone', 'Automatic ({{timezone}})', {
              timezone: detectedTz,
              interpolation: { escapeValue: false },
            })}
          </option>
          {/* A zone name and its offset read left to right in he/ar too. */}
          {zones.map(({ zone, label }) => (
            <option key={zone} value={zone} dir="ltr">
              {label}
            </option>
          ))}
        </select>
      </div>

      <DeleteAccountComponent />
    </div>
  );
};
