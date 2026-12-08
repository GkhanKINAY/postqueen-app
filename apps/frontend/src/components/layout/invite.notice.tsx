'use client';

import { FC, useEffect, useRef } from 'react';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import { useToaster } from '@gitroom/react/toaster/toaster';
import { useT } from '@gitroom/react/translation/get.transation.service.client';

/**
 * Says why opening an invite link joined nothing: it was emailed to another
 * address (proxy.ts hands `?invite=other_email` on from /user/join-org).
 * Shown once, and the flag leaves the address so a reload does not repeat it.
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
    if (invite !== 'other_email' || shown.current) {
      return;
    }
    shown.current = true;
    toaster.show(
      t(
        'invite_for_other_email',
        'This invitation was sent to another email address. Sign in with that address to join the workspace.'
      ),
      { kind: 'warning', duration: 12000 }
    );
    const params = new URLSearchParams(searchParams.toString());
    params.delete('invite');
    const rest = params.toString();
    router.replace(rest ? `${pathname}?${rest}` : pathname);
  }, [invite, pathname, router, searchParams, t, toaster]);

  return null;
};
