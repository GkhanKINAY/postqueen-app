'use client';

import Script from 'next/script';
import { useEffect, useState } from 'react';
import { getCookie, setCookie } from 'react-use-cookie';
import { useVariables } from '@gitroom/react/helpers/variable.context';
import { useTrackingAllowed } from '@gitroom/frontend/components/layout/untracked.pages';
import { useAdsConsent } from '@gitroom/frontend/components/layout/ads.consent';

// DataFast wants the root domain in data-domain, not the subdomain the app
// runs on: its cookies go there, so app.example.com and example.com count one
// visitor (https://datafa.st/docs/script-configuration,
// https://datafa.st/docs/subdomain-tracking). It is taken from the page's own
// address, so a self-hosted install reports its own domain: the widest one
// the browser lets the page write a cookie on, the same test the X and
// LinkedIn click ids use. A public suffix (.co.uk) is refused, so it never
// reaches one, and localhost stays itself.
export const rootDomain = () => {
  const host = window.location.hostname;
  const labels = host.split('.');
  for (let i = 2; i < labels.length; i++) {
    const domain = labels.slice(-i).join('.');
    try {
      setCookie('pq_domain_probe', '1', {
        domain: `.${domain}`,
        SameSite: 'Lax',
      });
      if (getCookie('pq_domain_probe') === '1') {
        setCookie('pq_domain_probe', '', { domain: `.${domain}`, days: -1 });
        return domain;
      }
    } catch (err) {}
  }
  return host;
};

// DataFast loads on every page once DATAFAST_WEBSITE_ID is set, as in Postiz,
// but only with the visitor's yes to analytics on the site (below), and
// except a page whose address carries a secret (untracked.pages.ts): its
// script reports each page's address, so a reset, activation, invite or
// connect link would reach DataFast with its token. Like the ads tags, it
// then loads on the next ordinary page the visitor opens. It follows the
// visitor's answer for analytics on the site, and stays off for a browser
// that sends Global Privacy Control (ads.consent.ts): an install whose site
// writes no pq_consent cookie never loads it. A script already running stays
// until the next full page load after a refusal, as it has no switch.
export const DataFastComponent = () => {
  const { dataFastWebsiteId } = useVariables();
  const trackingAllowed = useTrackingAllowed();
  const consent = useAdsConsent();

  if (!dataFastWebsiteId || !trackingAllowed || !consent?.analytics) {
    return null;
  }

  return <DataFastScript websiteId={dataFastWebsiteId} />;
};

const DataFastScript = ({ websiteId }: { websiteId: string }) => {
  // Read in the browser, after the page is up: the server render has no page
  // address.
  const [domain, setDomain] = useState('');
  useEffect(() => {
    setDomain(rootDomain());
  }, []);

  if (!domain) {
    return null;
  }
  return (
    <Script
      id="datafast"
      data-website-id={websiteId}
      data-domain={domain}
      src="https://datafa.st/js/script.js"
      strategy="afterInteractive"
    />
  );
};
