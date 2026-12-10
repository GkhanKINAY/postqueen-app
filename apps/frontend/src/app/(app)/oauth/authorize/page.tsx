'use client';

import { useCallback, useEffect, useState } from 'react';
import { useSearchParams } from 'next/navigation';
import { useFetch } from '@gitroom/helpers/utils/custom.fetch';
import { Logo } from '@gitroom/frontend/components/new-layout/logo';
import { Spinner } from '@gitroom/react/ui/spinner';
import { useT } from '@gitroom/react/translation/get.transation.service.client';
import { Skeleton } from '@gitroom/react/ui/skeleton';
import useSWR from 'swr';
import { consentRedirect } from '@gitroom/helpers/auth/browser-schemes';

// The signed-in person and their active workspace: the grant goes to it
const useConsentUser = () => {
  const fetch = useFetch();
  const load = useCallback(async (path: string) => {
    return await (await fetch(path)).json();
  }, [fetch]);
  return useSWR<{ orgId?: string; orgName?: string }>('/user/self', load, {
    revalidateOnFocus: false,
  });
};

// Same key and options as `organization.selector`, so they share one entry
const useOrganizations = () => {
  const fetch = useFetch();
  const load = useCallback(async () => {
    return await (await fetch('/user/organizations')).json();
  }, [fetch]);
  return useSWR('organizations', load, {
    revalidateIfStale: false,
    revalidateOnFocus: false,
    refreshWhenOffline: false,
    refreshWhenHidden: false,
    revalidateOnReconnect: false,
  });
};

export default function OAuthAuthorizePage() {
  const t = useT();
  const searchParams = useSearchParams();
  const fetch = useFetch();
  const [appInfo, setAppInfo] = useState<any>(null);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);
  const [submitting, setSubmitting] = useState(false);

  const clientId = searchParams.get('client_id');
  const responseType = searchParams.get('response_type');
  const state = searchParams.get('state');
  const redirectUri = searchParams.get('redirect_uri');
  const codeChallenge = searchParams.get('code_challenge');
  const codeChallengeMethod = searchParams.get('code_challenge_method');

  const { data: user, isLoading: userLoading } = useConsentUser();
  const { data: organizations } = useOrganizations();
  const workspaceId = user?.orgId;
  const severalWorkspaces =
    Array.isArray(organizations) && organizations.length > 1;

  useEffect(() => {
    if (!clientId || !responseType) {
      setError('Missing required parameters (client_id, response_type)');
      setLoading(false);
      return;
    }
    if (responseType !== 'code') {
      setError('Only response_type=code is supported');
      setLoading(false);
      return;
    }

    const params = new URLSearchParams({
      client_id: clientId,
      response_type: responseType,
      ...(state ? { state } : {}),
      ...(redirectUri ? { redirect_uri: redirectUri } : {}),
      ...(codeChallenge ? { code_challenge: codeChallenge } : {}),
      ...(codeChallengeMethod
        ? { code_challenge_method: codeChallengeMethod }
        : {}),
    });

    fetch(`/oauth/authorize?${params}`)
      .then((r) => r.json())
      .then((data) => {
        if (data.statusCode && data.statusCode >= 400) {
          setError(data.message || 'Invalid OAuth request');
        } else {
          setAppInfo(data);
        }
        setLoading(false);
      })
      .catch(() => {
        setError('Failed to validate OAuth request');
        setLoading(false);
      });
  }, [clientId, responseType, state, redirectUri, codeChallenge, codeChallengeMethod]);

  const handleAction = useCallback(
    async (action: 'approve' | 'deny') => {
      setSubmitting(true);
      try {
        const result = await (
          await fetch('/oauth/authorize', {
            method: 'POST',
            body: JSON.stringify({
              client_id: clientId,
              state,
              action,
              ...(workspaceId ? { organization_id: workspaceId } : {}),
              ...(redirectUri ? { redirect_uri: redirectUri } : {}),
              ...(codeChallenge ? { code_challenge: codeChallenge } : {}),
              ...(codeChallengeMethod
                ? { code_challenge_method: codeChallengeMethod }
                : {}),
            }),
          })
        ).json();

        const redirect = consentRedirect(result.redirect);
        if (redirect) {
          window.location.href = redirect;
        } else {
          setError(result.message || 'Failed to process authorization');
          setSubmitting(false);
        }
      } catch {
        setError('Failed to process authorization');
        setSubmitting(false);
      }
    },
    [
      clientId,
      state,
      redirectUri,
      codeChallenge,
      codeChallengeMethod,
      workspaceId,
    ]
  );

  if (loading) {
    return (
      <div className="flex flex-1 items-center justify-center text-pqText relative overflow-hidden">
        <div className="absolute inset-0 opacity-30">
          <div className="absolute top-[20%] left-[10%] w-[300px] h-[300px] bg-pqBrand rounded-full blur-[120px]" />
          <div className="absolute bottom-[20%] right-[10%] w-[250px] h-[250px] bg-pqPink rounded-full blur-[120px]" />
        </div>
        <div className="relative z-10 text-center">
          <div className="flex justify-center mb-[24px]">
            <Logo />
          </div>
          <div className="text-[16px] text-pqMuted">
            Please wait...
          </div>
          <div className="mt-[32px] flex justify-center text-btnPrimary">
            <Spinner
              width={48}
              height={48}
              borderWidth={3}
              label={t('loading', 'Loading')}
            />
          </div>
        </div>
      </div>
    );
  }

  if (error) {
    return (
      <div className="flex flex-1 items-center justify-center text-pqText relative overflow-hidden">
        <div className="absolute inset-0 opacity-30">
          <div className="absolute top-[20%] left-[10%] w-[300px] h-[300px] bg-pqBrand rounded-full blur-[120px]" />
          <div className="absolute bottom-[20%] right-[10%] w-[250px] h-[250px] bg-pqPink rounded-full blur-[120px]" />
        </div>
        <div className="relative z-10 text-center">
          <div className="flex justify-center mb-[24px]">
            <Logo />
          </div>
          <div className="w-[80px] h-[80px] mx-auto mb-[24px] rounded-full bg-pqWarnSoft flex items-center justify-center">
            <svg
              className="w-[40px] h-[40px] text-pqWarn"
              fill="currentColor"
              viewBox="0 0 20 20"
            >
              <path
                fillRule="evenodd"
                d="M4.293 4.293a1 1 0 011.414 0L10 8.586l4.293-4.293a1 1 0 111.414 1.414L11.414 10l4.293 4.293a1 1 0 01-1.414 1.414L10 11.414l-4.293 4.293a1 1 0 01-1.414-1.414L8.586 10 4.293 5.707a1 1 0 010-1.414z"
                clipRule="evenodd"
              />
            </svg>
          </div>
          <div className="text-[28px] font-semibold mb-[12px]">
            Authorization Error
          </div>
          <div className="text-[16px] text-pqMuted max-w-[400px]">
            {error}
          </div>
        </div>
      </div>
    );
  }

  if (!appInfo) {
    return null;
  }

  return (
    <div className="flex flex-1 items-center justify-center text-pqText relative overflow-hidden">
      <div className="absolute inset-0 opacity-30">
        <div className="absolute top-[20%] left-[10%] w-[300px] h-[300px] bg-pqBrand rounded-full blur-[120px]" />
        <div className="absolute bottom-[20%] right-[10%] w-[250px] h-[250px] bg-pqPink rounded-full blur-[120px]" />
      </div>

      <div className="relative z-10 w-full max-w-[500px] mx-auto px-[20px]">
        <div className="flex justify-center mb-[32px]">
          <Logo />
        </div>

        <div className="bg-pqPop rounded-[16px] p-[32px] flex flex-col gap-[24px] shadow-[inset_0_0_0_1px_var(--border)]">
          <div className="flex flex-col items-center gap-[16px]">
            {appInfo.app.picture?.path ? (
              <img
                src={appInfo.app.picture.path}
                alt={appInfo.app.name}
                className="w-[64px] h-[64px] rounded-full object-cover"
              />
            ) : (
              <div className="w-[64px] h-[64px] rounded-full bg-pqLine flex items-center justify-center text-[24px] text-pqMuted">
                {appInfo.app.name?.[0]?.toUpperCase() || '?'}
              </div>
            )}
            <h2 className="text-[24px] font-semibold text-center">
              {appInfo.app.name}
            </h2>
            {appInfo.app.description && (
              <div className="text-pqMuted text-center text-[14px]">
                {appInfo.app.description}
              </div>
            )}
          </div>

          {/* Only the apps this install connects itself had their name
              checked; any other chose the name above, whether it
              registered itself or a workspace admin created it. Where the
              answer goes is the part it cannot make up */}
          {!appInfo.app.firstParty && appInfo.app.redirectHost && (
            <div className="rounded-[8px] bg-pqInner shadow-[inset_0_0_0_1px_var(--border)] px-[16px] py-[12px] flex flex-col gap-[4px]">
              <div className="text-[13px] text-pqMuted">
                {t(
                  'oauth_consent_redirect_to',
                  'After you choose, you will be sent to'
                )}
              </div>
              <div className="text-[15px] font-semibold break-all">
                <bdi>{appInfo.app.redirectHost}</bdi>
              </div>
              <div className="text-[13px] text-pqMuted">
                {appInfo.app.dynamic
                  ? t(
                      'oauth_consent_self_registered',
                      'This app registered itself, so PostQueen has not checked its name. Continue only if you started this connection and recognize this address.'
                    )
                  : t(
                      'oauth_consent_unverified_app',
                      'PostQueen has not checked this app or its name. Continue only if you started this connection and recognize this address.'
                    )}
              </div>
            </div>
          )}

          <div className="border-t border-newBorder pt-[16px]">
            <div className="text-[14px] text-pqMuted mb-[12px]">
              This application is requesting access to your PostQueen account. It
              will be able to:
            </div>
            <ul className="text-[14px] list-disc list-inside space-y-[4px]">
              <li>Access your integrations and channels</li>
              <li>Create and schedule posts on your behalf</li>
              <li>Read your post analytics</li>
            </ul>
          </div>

          {/* Without a workspace to name (the read failed), the approval
              goes to the active workspace as it did before this block */}
          {(userLoading || user?.orgName) && (
            <div className="rounded-[8px] bg-pqInner shadow-[inset_0_0_0_1px_var(--border)] px-[16px] py-[12px] flex flex-col gap-[4px]">
              <div className="text-[13px] text-pqMuted">
                {t(
                  'oauth_consent_workspace',
                  'Access will be granted to this workspace'
                )}
              </div>
              {user?.orgName ? (
                <div className="text-[15px] font-semibold break-words">
                  {user.orgName}
                </div>
              ) : (
                <Skeleton className="h-[20px] w-[160px] rounded-[4px]" />
              )}
              {severalWorkspaces && (
                <div className="text-[13px] text-pqMuted">
                  {t(
                    'oauth_consent_workspace_switch',
                    'To connect another workspace, switch to it in PostQueen and open this page again.'
                  )}
                </div>
              )}
            </div>
          )}

          <div className="flex flex-col gap-[12px] sm:flex-row">
            <button
              onClick={() => handleAction('approve')}
              disabled={submitting || userLoading}
              className="flex-1 min-h-[44px] bg-btnPrimary hover:opacity-90 disabled:opacity-50 text-white rounded-[8px] py-[10px] px-[16px] text-[14px] font-semibold transition-opacity"
            >
              Authorize
            </button>
            <button
              onClick={() => handleAction('deny')}
              disabled={submitting}
              className="flex-1 min-h-[44px] bg-btnSimple hover:opacity-90 disabled:opacity-50 text-btnText rounded-[8px] py-[10px] px-[16px] text-[14px] font-semibold transition-opacity"
            >
              Deny
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
