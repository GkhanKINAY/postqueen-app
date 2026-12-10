import { setCookie } from 'react-use-cookie';

// A cookie's value, whole: the first one of that name the browser lists (the
// most specific path). react-use-cookie's getCookie stops a value at its
// first "=", which cuts the site's pq_consent (v=4&marketing=1&analytics=0)
// and any id a script wrote without encoding it.
export const readCookie = (name: string) => {
  try {
    for (const pair of document.cookie.split(';')) {
      const at = pair.indexOf('=');
      if (at > -1 && pair.slice(0, at).trim() === name) {
        const raw = pair.slice(at + 1).trim();
        try {
          return decodeURIComponent(raw);
        } catch (err) {
          return raw;
        }
      }
    }
  } catch (err) {}
  return '';
};

// Writes a cookie the backend reads too: on the widest domain of the app's
// own address (FRONTEND_URL) the browser accepts, which is the root domain
// the API writes its visitor cookies on (app.example.com and
// api.example.com share .example.com). The browser refuses public suffixes
// (.co.uk), so the widest it keeps is the site's own domain, and localhost,
// or a page served from another host than FRONTEND_URL, keeps it on the
// host. The Meta and TikTok tags keep their ad clicks with it, and the app
// the visitor's answer on ads measurement; the X and LinkedIn savers walk
// the domains the same way in their own files, as Postiz wrote them.
export const setRootDomainCookie = (
  name: string,
  value: string,
  days: number,
  frontEndUrl: string,
) => {
  const options = {
    days,
    SameSite: 'Lax' as const,
    Secure: window.location.protocol === 'https:',
  };
  let host = window.location.hostname;
  try {
    host = new URL(frontEndUrl).hostname || host;
  } catch (err) {}
  const labels = host.split('.');
  for (let i = 2; i <= labels.length; i++) {
    setCookie(name, value, {
      ...options,
      domain: `.${labels.slice(-i).join('.')}`,
    });
    if (readCookie(name) === value) {
      return;
    }
  }

  setCookie(name, value, options);
};

// Removes a cookie setRootDomainCookie (or the server, on the same root
// domain) wrote: on every domain it can have been written on, and on the
// host.
export const clearRootDomainCookie = (name: string, frontEndUrl: string) => {
  let host = window.location.hostname;
  try {
    host = new URL(frontEndUrl).hostname || host;
  } catch (err) {}
  const labels = host.split('.');
  for (let i = 2; i <= labels.length; i++) {
    setCookie(name, '', { days: -1, domain: `.${labels.slice(-i).join('.')}` });
  }
  setCookie(name, '', { days: -1 });
};
