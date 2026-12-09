'use client';

import { FC, useEffect, useRef } from 'react';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import { useToaster } from '@gitroom/react/toaster/toaster';
import { useT } from '@gitroom/react/translation/get.transation.service.client';

/**
 * Says why opening an invite link joined nothing (proxy.ts hands the reason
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
