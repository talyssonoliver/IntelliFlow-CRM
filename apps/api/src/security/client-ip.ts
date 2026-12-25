/**
 * Trusted client-IP extraction for security and audit controls (S17-AUDIT-009
 * follow-on, #261).
 *
 * `x-forwarded-for` is a comma-separated list appended by each proxy hop
 * ("client, proxy1, …, edge"). The RIGHTMOST entry is set by our platform's
 * edge proxy (Railway / Vercel / nginx) and cannot be forged by the client;
 * the LEFTMOST entry is fully client-controlled. Security-sensitive controls
 * (audit logging, signature provenance, per-IP throttling on low-volume
 * endpoints) must therefore read the rightmost, trusted hop — taking the
 * leftmost value lets an attacker inject an arbitrary IP and bypass IP-based
 * controls. This mirrors `public-feedback`'s `extractClientIp`.
 *
 * NOTE: the general anonymous rate limiter (`apps/api/src/middleware/rate-limit.ts`)
 * reads `x-real-ip` first, then the hop `TRUSTED_PROXY_HOPS` from the right. Do NOT
 * unify it with this helper.
 */
export function pickTrustedForwardedIp(xff: string | null | undefined): string | undefined {
  if (!xff) return undefined;
  const parts = xff
    .split(',')
    .map((p) => p.trim())
    .filter(Boolean);
  return parts.length > 0 ? parts[parts.length - 1] : undefined;
}

/** Reduce an IPv6 address to its /64, so one host cannot rotate addresses inside its prefix. */
export function ipv6Prefix64(ip: string): string {
  const address = ip.split('%')[0].toLowerCase();
  if (address.includes('.')) return address; // IPv4-mapped: the IPv4 part identifies the client
  const [head, tail = ''] = address.split('::');
  const headParts = head ? head.split(':') : [];
  const tailParts = address.includes('::') && tail ? tail.split(':') : [];
  const missing = 8 - headParts.length - tailParts.length;
  const groups = [...headParts, ...new Array<string>(Math.max(missing, 0)).fill('0'), ...tailParts];
  return `${groups
    .slice(0, 4)
    .map((g) => g.replace(/^0+(?=.)/, ''))
    .join(':')}::/64`;
}
