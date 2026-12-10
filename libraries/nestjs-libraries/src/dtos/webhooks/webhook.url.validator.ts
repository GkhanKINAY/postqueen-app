import {
  registerDecorator,
  ValidationArguments,
  ValidationOptions,
  ValidatorConstraint,
  ValidatorConstraintInterface,
} from 'class-validator';
import { URL } from 'node:url';
import dns from 'node:dns/promises';
import net from 'node:net';

export function isBlockedIPv4(ip: string): boolean {
  const [a, b, c] = ip.split('.').map(Number);

  if ([a, b, c].some((n) => Number.isNaN(n))) return true;

  return (
    a === 0 ||                       // 0.0.0.0/8
    a === 10 ||                      // 10.0.0.0/8
    a === 127 ||                     // 127.0.0.0/8
    (a === 169 && b === 254) ||      // 169.254.0.0/16
    (a === 172 && b >= 16 && b <= 31) || // 172.16.0.0/12
    (a === 192 && b === 168) ||      // 192.168.0.0/16
    (a === 100 && b >= 64 && b <= 127) || // 100.64.0.0/10
    (a === 198 && (b === 18 || b === 19)) || // 198.18.0.0/15
    (a === 192 && b === 0 && c === 0) ||     // 192.0.0.0/24 IETF protocol assignments
    (a === 192 && b === 0 && c === 2) ||     // 192.0.2.0/24 documentation
    (a === 192 && b === 88 && c === 99) ||   // 192.88.99.0/24 6to4 relay anycast
    (a === 198 && b === 51 && c === 100) ||  // 198.51.100.0/24 documentation
    (a === 203 && b === 0 && c === 113) ||   // 203.0.113.0/24 documentation
    a >= 224                         // multicast/reserved
  );
}

// The eight 16-bit groups of an IPv6 address, or null when it does not parse.
// Matching on the text is not enough: Node's URL parser rewrites
// [::ffff:127.0.0.1] to [::ffff:7f00:1], and a prefix test reads "fe80:" but
// not "fe9a:" although both are link-local.
function ipv6Groups(ip: string): number[] | null {
  let text = ip.toLowerCase().split('%')[0];
  const dotted = text.match(/^(.*:)(\d+\.\d+\.\d+\.\d+)$/);
  if (dotted) {
    if (net.isIP(dotted[2]) !== 4) return null;
    const [a, b, c, d] = dotted[2].split('.').map(Number);
    text = `${dotted[1]}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  const halves = text.split('::');
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(':') : [];
  const tail = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  const missing = 8 - head.length - tail.length;
  if (halves.length === 1 ? missing !== 0 : missing < 1) return null;
  const groups = [...head, ...Array(halves.length === 2 ? missing : 0).fill('0'), ...tail];
  if (!groups.every((g) => /^[0-9a-f]{1,4}$/.test(g))) return null;
  return groups.map((g) => parseInt(g, 16));
}

function embeddedIPv4(high: number, low: number): string {
  return `${high >> 8}.${high & 0xff}.${low >> 8}.${low & 0xff}`;
}

export function isBlockedIPv6(ip: string): boolean {
  const g = ipv6Groups(ip);
  if (!g) return true;
  const zeroThrough = (n: number) => g.slice(0, n).every((x) => x === 0);

  // ::/96 — unspecified, loopback and the deprecated IPv4-compatible block
  if (zeroThrough(6)) return true;
  // ::ffff:0:0/96 — IPv4-mapped: judge the IPv4 address it carries
  if (zeroThrough(5) && g[5] === 0xffff) {
    return isBlockedIPv4(embeddedIPv4(g[6], g[7]));
  }
  // ::ffff:0:0:0/96 — IPv4-translated (SIIT) carries one the same way
  if (zeroThrough(4) && g[4] === 0xffff && g[5] === 0) {
    return isBlockedIPv4(embeddedIPv4(g[6], g[7]));
  }
  // 64:ff9b::/96 — NAT64 well-known prefix carries an IPv4 address;
  // 64:ff9b:1::/48 is the local-use NAT64 range
  if (g[0] === 0x64 && g[1] === 0xff9b) {
    if (g[2] === 1) return true;
    if (g.slice(2, 6).every((x) => x === 0)) {
      return isBlockedIPv4(embeddedIPv4(g[6], g[7]));
    }
  }
  // 2002::/16 — 6to4: the IPv4 address sits in the next 32 bits
  if (g[0] === 0x2002) return isBlockedIPv4(embeddedIPv4(g[1], g[2]));
  // 2001::/32 — Teredo tunnels to an obfuscated IPv4 address
  if (g[0] === 0x2001 && g[1] === 0) return true;
  // 2001::/23 — the rest of the IETF protocol assignments (benchmarking,
  // ORCHID and the like)
  if (g[0] === 0x2001 && g[1] < 0x200) return true;

  return (
    (g[0] === 0x2001 && g[1] === 0xdb8) || // documentation 2001:db8::/32
    (g[0] === 0x3fff && g[1] < 0x1000) || // documentation 3fff::/20
    (g[0] === 0x100 && g[1] === 0 && g[2] === 0 && g[3] === 0) || // discard-only 100::/64
    (g[0] & 0xffc0) === 0xfe80 || // link-local fe80::/10
    (g[0] & 0xffc0) === 0xfec0 || // site-local fec0::/10 (deprecated)
    (g[0] & 0xfe00) === 0xfc00 || // unique local fc00::/7
    (g[0] & 0xff00) === 0xff00    // multicast ff00::/8
  );
}

export function isBlockedIp(ip: string): boolean {
  const version = net.isIP(ip);
  if (version === 4) {
    return isBlockedIPv4(ip);
  }
  if (version === 6) {
    return isBlockedIPv6(ip);
  }
  return true;
}

export async function isSafePublicHttpsUrl(value: unknown): Promise<boolean> {
  if (typeof value !== 'string' || !value.trim()) {
    return false;
  }

  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    return false;
  }

  if (parsed.protocol !== 'https:') {
    return false;
  }

  if (!parsed.hostname) {
    return false;
  }

  const hostname = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');

  if (hostname === 'localhost') {
    return false;
  }

  // If user supplied a literal IP directly, validate it immediately
  const literalIpVersion = net.isIP(hostname);
  if (literalIpVersion) {
    return !isBlockedIp(hostname);
  }

  try {
    const records = await dns.lookup(hostname, { all: true });

    if (!records.length) {
      return false;
    }

    for (const record of records) {
      if (isBlockedIp(record.address)) {
        return false;
      }
    }

    return true;
  } catch {
    return false;
  }
}

@ValidatorConstraint({ name: 'IsSafeWebhookUrl', async: true })
export class IsSafeWebhookUrlConstraint implements ValidatorConstraintInterface {
  async validate(value: unknown, _args: ValidationArguments): Promise<boolean> {
    return isSafePublicHttpsUrl(value);
  }

  defaultMessage(_args: ValidationArguments): string {
    return 'URL must be a public HTTPS URL and must not resolve to localhost, private, loopback, or link-local addresses';
  }
}

export function IsSafeWebhookUrl(validationOptions?: ValidationOptions) {
  return function (object: object, propertyName: string) {
    registerDecorator({
      target: object.constructor,
      propertyName,
      options: validationOptions,
      validator: IsSafeWebhookUrlConstraint,
    });
  };
}