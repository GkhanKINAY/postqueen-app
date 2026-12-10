'use client';

import { FC, useCallback, useEffect, useRef } from 'react';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import useSWR from 'swr';
import { useToaster } from '@gitroom/react/toaster/toaster';
import { useT } from '@gitroom/react/translation/get.transation.service.client';
import { useFetch } from '@gitroom/helpers/utils/custom.fetch';
import { deleteDialog } from '@gitroom/react/helpers/delete.dialog';

/**
 * Says why opening an invite link joined nothing (InviteJoin hands the reason
 * on from /user/join-org as `?invite=`). Shown once, and the flag leaves the
 * address so a reload does not repeat it.
 */
export const InviteNotice: FC = () => {
  const searchParams = useSearchParams();
  const router = useRouter();
  const pathname = usePathname();
  const toaster = useToaster();
  const t = useT();
  const shown = useRef(false);
  const invite = searchParams.get('invite');

  useEffect(() => {
    const notice = new Map([
      [
        'other_email',
        t(
          'invite_for_other_email',
          'This invitation was sent to another email address. Sign in with that address to join the workspace.'
        ),
      ],
      [
        'expired',
        t(
          'invite_expired',
          'This invitation has expired or the link is not valid. Ask the workspace admin to send you a new one.'
        ),
      ],
      [
        'used',
        t(
          'invite_already_used',
          'This invitation was already used. Ask the workspace admin to send you a new one.'
        ),
      ],
      [
        'no_team_seats',
        t(
          'invite_no_team_seats',
          "This workspace's plan does not include team members, so you could not join it. Ask the workspace admin to upgrade the plan."
        ),
      ],
    ]).get(invite || '');
    if (!notice || shown.current) {
      return;
    }
    shown.current = true;
    toaster.show(notice, { kind: 'warning', duration: 12000 });
    const params = new URLSearchParams(searchParams.toString());
    params.delete('invite');
    const rest = params.toString();
    router.replace(rest ? `${pathname}?${rest}` : pathname);
  }, [invite, pathname, router, searchParams, t, toaster]);

  return null;
};

/**
 * What an invite link names (POST /user/invite-preview): its workspace and the
 * admin who made it, or why joining with it would be refused. Asked once per
 * link; a failure leaves the question without the names.
 */
const useInvitePreview = (join: string | null) => {
  const fetch = useFetch();
  const load = useCallback(async () => {
    // As the join below: the selected workspace plays no part.
    const response = await fetch('/user/invite-preview', {
      method: 'POST',
      body: JSON.stringify({ org: join }),
      headers: { showorg: '' },
    });
    if (!response.ok) {
      throw new Error(`invite preview ${response.status}`);
    }
    return (await response.json()) as {
      organization?: string;
      inviter?: string;
      reason?: string;
    };
  }, [fetch, join]);
  return useSWR(join ? `invite-preview:${join}` : null, load, {
    revalidateOnFocus: false,
    revalidateOnReconnect: false,
    revalidateIfStale: false,
    shouldRetryOnError: false,
  });
};

/**
 * Asks before joining the workspace an invite link names (proxy.ts hands the
 * link on as `?join=`, for someone signed in, and after a sign-in with a
 * copied link): opening a link joins nothing by itself. The question names
 * the workspace and the admin who made the link. A link the join would
 * refuse is not asked about: its reason goes to InviteNotice as `?invite=`.
 * The join is POST /user/join-org from this page; it opens the workspace it
 * joined, and a refusal goes to InviteNotice too. The link leaves the address
 * whatever the answer, so a reload does not ask again.
 */
export const InviteJoin: FC = () => {
  const searchParams = useSearchParams();
  const router = useRouter();
  const pathname = usePathname();
  const fetch = useFetch();
  const toaster = useToaster();
  const t = useT();
  const asked = useRef(false);
  const join = searchParams.get('join');
  const { data: preview, isLoading } = useInvitePreview(join);

  useEffect(() => {
    if (!join || asked.current || isLoading) {
      return;
    }
    asked.current = true;
    const params = new URLSearchParams(searchParams.toString());
    params.delete('join');
    const leave = () => {
      const rest = params.toString();
      router.replace(rest ? `${pathname}?${rest}` : pathname);
    };

    (async () => {
      if (preview?.reason) {
        params.set('invite', preview.reason);
        leave();
        return;
      }
      // Names the inviter typed: React escapes them, so i18next must not.
      const workspace = preview?.organization;
      const inviter = preview?.inviter;
      const named = { workspace, inviter, interpolation: { escapeValue: false } };
      if (
        !(await deleteDialog(
          workspace && inviter
            ? t(
                'invite_join_description_named',
                '{{inviter}} invited you to the {{workspace}} workspace on PostQueen. Join it only if you expected this invitation.',
                named
              )
            : t(
                'invite_join_description',
                'You opened an invitation to a PostQueen workspace. Join it only if you expected this invitation.'
              ),
          t('invite_join_confirm', 'Join'),
          workspace
            ? t('invite_join_title_named', 'Join {{workspace}}?', named)
            : t('invite_join_title', 'Join this workspace?'),
          t('cancel', 'Cancel'),
          false
        ))
      ) {
        leave();
        return;
      }

      // Joining doesn't depend on the selected workspace: a copy of it this
      // page keeps (NOT_SECURED) is left out, as the proxy's join left it.
      const response = await fetch('/user/join-org', {
        method: 'POST',
        body: JSON.stringify({ org: join }),
        headers: { showorg: '' },
      });
      if (!response.ok) {
        // The server says why when it refuses (while impersonating, say).
        const { message } = await response
          .json()
          .catch(() => ({ message: '' }));
        toaster.show(
          (typeof message === 'string' && message) ||
            t('something_went_wrong', 'Something went wrong'),
          'warning'
        );
        leave();
        return;
      }
      const { id, reason } = await response.json();
      if (id) {
        await fetch('/user/change-org', {
          method: 'POST',
          body: JSON.stringify({ id }),
        });
        window.location.href = '/';
        return;
      }
      if (reason) {
        params.set('invite', reason);
      }
      leave();
    })();
  }, [join, isLoading, preview, fetch, pathname, router, searchParams, t, toaster]);

  return null;
};
