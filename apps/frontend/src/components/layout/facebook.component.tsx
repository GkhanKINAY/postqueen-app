'use client';

import Script from 'next/script';
import { useVariables } from '@gitroom/react/helpers/variable.context';
import { useTrackingAllowed } from '@gitroom/frontend/components/layout/untracked.pages';

export const FacebookComponent = () => {
  // From context, not process.env: this is a client component, so NEXT_PUBLIC_*
  // is inlined when the image is built and is undefined in every published
  // build. The pixel therefore never loaded for anyone, including us.
  const { facebookPixel } = useVariables();
  const trackingAllowed = useTrackingAllowed();

  if (!facebookPixel || !trackingAllowed) {
    return null;
  }
  return (
    <Script strategy="afterInteractive" id="fb-pixel">
      {`!function(f,b,e,v,n,t,s)
{if(f.fbq)return;n=f.fbq=function(){n.callMethod?
n.callMethod.apply(n,arguments):n.queue.push(arguments)};
if(!f._fbq)f._fbq=n;n.push=n;n.loaded=!0;n.version='2.0';
n.queue=[];t=b.createElement(e);t.async=!0;
t.src=v;t.onerror=function(){var c=b.createElement(e);c.async=!0;c.src='https://connect.facebook.net/en_US/fbevents.js';b.head.appendChild(c)};
s=b.getElementsByTagName(e)[0];
s.parentNode.insertBefore(t,s)}(window, document,'script',
'/f.js');
fbq('set', 'autoConfig', false, '${facebookPixel}');
fbq('init', '${facebookPixel}');
`}
    </Script>
  );
};
