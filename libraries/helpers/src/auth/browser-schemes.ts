// Schemes a browser would execute instead of navigating away from the
// consent screen, so they can never be a redirect_uri (oauth.service.ts)
export const browserSchemes = [
  'javascript:',
  'data:',
  'blob:',
  'file:',
  'vbscript:',
  'about:',
];

// Where the consent screen may send the browser after the server answers:
// the client's callback, a web or an app address (cursor://), never one of
// the schemes above. The server refuses those too; this is the last check
// before the navigation, for an app saved before the server did.
export const consentRedirect = (url: unknown) => {
  if (typeof url !== 'string' || !url) {
    return null;
  }
  try {
    return browserSchemes.includes(new URL(url).protocol) ? null : url;
  } catch {
    return null;
  }
};
