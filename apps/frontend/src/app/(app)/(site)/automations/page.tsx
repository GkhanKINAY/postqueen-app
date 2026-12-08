import { Automations } from '@gitroom/frontend/components/automations/automations';
import { automationsEnabled } from '@gitroom/helpers/utils/automations.enabled';
import { redirect } from 'next/navigation';
export const dynamic = 'force-dynamic';
import { Metadata } from 'next';
export const metadata: Metadata = {
  title: 'Comment automations',
};
export default async function Index() {
  // Reached from Channels only while comment automations are on; off (or
  // only answering the webhooks) the page does not exist for anyone.
  if (!automationsEnabled()) {
    return redirect('/launches');
  }
  return <Automations />;
}
