import { Agent, setGlobalDispatcher } from 'undici';

// Node 26 ships undici 8, whose fetch speaks HTTP/2 to any server that offers
// it (https://github.com/nodejs/undici/pull/4828). Node 22 spoke HTTP/1.1, and
// so do the provider calls that bring their own dispatcher (the SSRF guard).
// The calls that do not, such as OAuth token exchanges and the AI SDKs, would
// switch protocol with every vendor at once, and no test reaches those
// vendors. This keeps them on HTTP/1.1 until that is tried on its own.
//
// Node's fetch uses whatever undici dispatcher is installed globally. Our
// `undici` already installs an HTTP/1.1 one when it is first loaded, but only
// if no fetch ran before that, so the protocol depended on import order. Call
// this once, first thing at process start.
export const keepFetchOnHttp1 = () => {
  setGlobalDispatcher(new Agent({ allowH2: false }));
};
