import type { Metadata } from 'next';
import Link from 'next/link';
import { LogoTextComponent } from '@gitroom/frontend/components/ui/logo-text.component';
import { ReviewAskClient } from '@gitroom/frontend/components/preview/review.ask.client';
import { isReviewAskEnabled } from '@gitroom/helpers/utils/review.ask.enabled';
export const dynamic = 'force-dynamic';

export const metadata: Metadata = {
  title: 'Review',
  robots: { index: false, follow: false },
};

const one = (value?: string | string[]) =>
  (Array.isArray(value) ? value[0] : value) || '';

// Where the links of the review ask in a digest email land, signed in or not.
// The signature in the link is the only credential, and the page sends it
// rather than the link doing anything itself: mail scanners open every link.
// While the ask is off, every link says at once that it no longer works.
export default async function ReviewAsk(props: {
  params: Promise<{ action: string }>;
  searchParams: Promise<{ user?: string | string[]; sig?: string | string[] }>;
}) {
  const { action } = await props.params;
  const searchParams = await props.searchParams;

  return (
    <div className="min-h-dvh bg-pqBg text-pqText pt-[env(safe-area-inset-top)] pb-[env(safe-area-inset-bottom)]">
      <div className="mx-auto flex w-full max-w-[640px] flex-col gap-[20px] px-[16px] py-[20px] md:px-[24px] md:py-[28px]">
        <header className="border-b border-pqBorder pb-[16px]">
          <Link
            href="/"
            className="flex items-center gap-[10px] text-[20px] text-pqText"
          >
            <LogoTextComponent />
          </Link>
        </header>

        <main className="flex flex-col gap-[14px] rounded-[14px] border border-pqBorder bg-pqInner p-[18px] md:p-[20px]">
          <ReviewAskClient
            action={
              isReviewAskEnabled() && (action === 'review' || action === 'stop')
                ? action
                : null
            }
            user={one(searchParams.user)}
            sig={one(searchParams.sig)}
          />
        </main>
      </div>
    </div>
  );
}
