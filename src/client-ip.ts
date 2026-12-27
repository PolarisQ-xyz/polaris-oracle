import { isIPv4, isIPv6 } from 'node:net';
import type { Request } from 'express';

/**
 * The address to rate-limit a request by.
 *
 * On Fly, the socket's peer is always Fly's own proxy, so `req.ip` is the
 * same for every user. The proxy sets `Fly-Client-IP` to the real client and
 * overwrites whatever the client sent under that name, which makes it the
 * one header worth trusting (`X-Forwarded-For` keeps client-supplied
 * values). Anywhere else nothing sets it but the client itself, so it is
 * ignored unless this process runs on Fly (`FLY_APP_NAME` is set by the Fly
 * runtime).
 */
export function clientIp(req: Request, env: NodeJS.ProcessEnv = process.env): string {
  const header = env.FLY_APP_NAME ? req.headers['fly-client-ip'] : undefined;
  const candidate = typeof header === 'string' ? header.trim() : undefined;
  const ip = candidate && (isIPv4(candidate) || isIPv6(candidate)) ? candidate : req.socket?.remoteAddress;
  return ip ? limitKey(ip) : 'unknown';
}

/** One IPv6 customer normally controls a whole /64, so that is the unit; IPv4-mapped addresses count as the IPv4 they are. */
function limitKey(ip: string): string {
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(ip);
  if (mapped) return mapped[1];
  if (!isIPv6(ip)) return ip;
  const [head, tail] = ip.split('%')[0].toLowerCase().split('::');
  const groups = head ? head.split(':') : [];
  if (tail !== undefined) {
    const rest = tail ? tail.split(':') : [];
    // A trailing dotted quad stands for two groups.
    const restLength = rest.length + (tail.includes('.') ? 1 : 0);
    while (groups.length + restLength < 8) groups.push('0');
    groups.push(...rest);
  }
  return `${groups.slice(0, 4).map((g) => g.replace(/^0+(?=.)/, '')).join(':')}::/64`;
}
