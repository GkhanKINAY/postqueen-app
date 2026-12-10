import { writeFile, mkdir, readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// The ads pixels are served from our own domain (/f.js, /x.js, /l.js, /t.js),
// adblockers block the platforms' CDNs. Downloaded like g.js, on install (for
// dev) and before each build, so they stay on the platform's latest version.
// A pixel is only downloaded when its id is set where this runs: with no id
// nothing is fetched. An image built without the ids (they can be set at
// runtime) has no file, and the component then loads the pixel from the
// platform's CDN.
const pixels = [
  {
    name: 'facebook',
    env: 'NEXT_PUBLIC_FACEBOOK_PIXEL',
    url: 'https://connect.facebook.net/en_US/fbevents.js',
    file: 'f.js',
    marker: 'fbq',
  },
  {
    name: 'x',
    env: 'NEXT_PUBLIC_X_PIXEL',
    url: 'https://static.ads-twitter.com/uwt.js',
    file: 'x.js',
    marker: 'twq',
  },
  {
    name: 'linkedin',
    env: 'NEXT_PUBLIC_LINKEDIN_PIXEL',
    url: 'https://snap.licdn.com/li.lms-analytics/insight.min.js',
    file: 'l.js',
    marker: 'lintrk',
  },
  {
    name: 'tiktok',
    env: 'NEXT_PUBLIC_TIKTOK_PIXEL',
    // TikTok's loader is the pixel's own: its base code asks for it with the
    // pixel id (Pixel > Install Pixel using code)
    url: (id) =>
      `https://analytics.tiktok.com/i18n/pixel/events.js?sdkid=${encodeURIComponent(
        id
      )}&lib=ttq`,
    file: 't.js',
    marker: 'ttq',
  },
];

const __dirname = dirname(fileURLToPath(import.meta.url));
const envPath = resolve(__dirname, '..', '..', '..', '.env');

if (pixels.some((p) => !process.env[p.env]) && existsSync(envPath)) {
  const content = await readFile(envPath, 'utf8');
  for (const raw of content.split('\n')) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq === -1) continue;
    const key = line.slice(0, eq).trim();
    let value = line.slice(eq + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    if (!process.env[key]) process.env[key] = value;
  }
}

for (const { name, env, url: source, file, marker } of pixels) {
  if (!process.env[env]) {
    console.log(`[fetch-pixels] ${env} not set, skipping ${name}`);
    continue;
  }
  const url = typeof source === 'function' ? source(process.env[env]) : source;

  const outPath = resolve(__dirname, '..', 'public', file);
  try {
    console.log(`[fetch-pixels] fetching ${url}`);
    const res = await fetch(url, { signal: AbortSignal.timeout(15000) });
    if (!res.ok) {
      console.warn(`[fetch-pixels] non-OK response ${res.status}, skipping`);
      continue;
    }
    const body = await res.text();
    // a CDN error page or an empty answer is not the pixel
    if (body.length < 10000 || !body.includes(marker)) {
      console.warn(
        `[fetch-pixels] unexpected body (${body.length} bytes), skipping`
      );
      continue;
    }
    await mkdir(dirname(outPath), { recursive: true });
    await writeFile(outPath, body, 'utf8');
    console.log(`[fetch-pixels] wrote ${outPath} (${body.length} bytes)`);
  } catch (err) {
    console.warn(`[fetch-pixels] failed: ${err?.message || err}, skipping`);
  }
}
