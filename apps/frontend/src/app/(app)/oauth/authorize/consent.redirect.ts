// Where the consent screen may send the browser after the server answers:
// the client's callback, a web or an app address (cursor://), never a scheme
// the browser would run on this page. The server refuses those too (the same
// list as `browserSchemes` in oauth.service.ts); this is the last check
// before the navigation, for an app saved before the server did.
const browserSchemes = [
  'javascript:',
  'data:',
  'blob:',
  'file:',
  'vbscript:',
  'about:',
];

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
