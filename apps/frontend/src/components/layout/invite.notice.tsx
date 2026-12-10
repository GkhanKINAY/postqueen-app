'use client';

import { FC, useEffect, useRef } from 'react';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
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
 * Asks before joining the workspace an invite link names, for someone already
 * signed in (proxy.ts hands the link on as `?join=`): opening a link joins
 * nothing by itself. The join is POST /user/join-org from this page; it opens
 * the workspace it joined, and a refusal goes to InviteNotice as `?invite=`.
 * The link leaves the address whatever the answer, so a reload does not ask
 * again.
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

  useEffect(() => {
    if (!join || asked.current) {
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
      if (
        !(await deleteDialog(
          t(
            'invite_join_description',
            'You opened an invitation to a PostQueen workspace. Join it only if you expected this invitation.'
          ),
          t('invite_join_confirm', 'Join'),
          t('invite_join_title', 'Join this workspace?'),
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
  }, [join, fetch, pathname, router, searchParams, t, toaster]);

  return null;
};
