import type { Request } from 'express';
import { clientIp } from './client-ip';

const FLY = { FLY_APP_NAME: 'app' };
const req = (remoteAddress: string | undefined, headers: Record<string, string | string[]> = {}) =>
  ({ socket: { remoteAddress }, headers, ip: remoteAddress }) as unknown as Request;

describe('clientIp', () => {
  it('uses Fly-Client-IP on Fly, so users behind the proxy are told apart', () => {
    expect(clientIp(req('172.16.0.1', { 'fly-client-ip': '203.0.113.5' }), FLY)).toBe('203.0.113.5');
    expect(clientIp(req('172.16.0.1', { 'fly-client-ip': '203.0.113.6' }), FLY)).toBe('203.0.113.6');
  });

  it('ignores the header when not on Fly, where only the client could have set it', () => {
    expect(clientIp(req('198.51.100.7', { 'fly-client-ip': '203.0.113.5' }), {})).toBe('198.51.100.7');
  });

  it('never uses X-Forwarded-For', () => {
    expect(clientIp(req('198.51.100.7', { 'x-forwarded-for': '1.1.1.1' }), FLY)).toBe('198.51.100.7');
    expect(clientIp(req('198.51.100.7', { 'x-forwarded-for': '1.1.1.1' }), {})).toBe('198.51.100.7');
  });

  it.each(['', 'not-an-ip', '1.2.3.4, 5.6.7.8'])('falls back to the socket for a malformed header (%p)', (value) => {
    expect(clientIp(req('198.51.100.7', { 'fly-client-ip': value }), FLY)).toBe('198.51.100.7');
  });

  it('groups IPv6 by /64 however it is written, and unwraps IPv4-mapped addresses', () => {
    const key = (ip: string) => clientIp(req(ip), {});
    expect(key('2001:db8:1:2::1')).toBe('2001:db8:1:2::/64');
    expect(key('2001:0db8:0001:0002:ffff:eeee:dddd:cccc')).toBe('2001:db8:1:2::/64');
    expect(key('2001:db8::1')).toBe('2001:db8:0:0::/64');
    expect(key('::1')).toBe('0:0:0:0::/64');
    expect(key('2001:db8:1:3::1')).not.toBe(key('2001:db8:1:2::1'));
    expect(key('::ffff:203.0.113.5')).toBe('203.0.113.5');
  });

  it('still returns a usable key when nothing is known', () => {
    expect(clientIp(req(undefined), {})).toBe('unknown');
    expect(clientIp({ headers: {} } as Request, FLY)).toBe('unknown');
  });
});
