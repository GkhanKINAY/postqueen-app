import { Metadata } from 'next';
import { redirect } from 'next/navigation';

export const metadata: Metadata = {
  title: 'Calendar',
};

// The app home is the calendar, on the view it was left on. Dates / “today”
// scroll are applied client-side from `now` (same as the header logo).
export default async function Page() {
  return redirect(`/launches?now=${Date.now()}`);
}
