import express from 'express';
import type { AddressInfo } from 'node:net';
import { EmailAuthController } from './email-auth.controller';

/** Through a real Express response, because an unsupported cookie option would be dropped silently. */
async function cookiesIn(nodeEnv: string): Promise<{ login: string; logout: string }> {
  const before = process.env.NODE_ENV;
  process.env.NODE_ENV = nodeEnv;
  const controller = new EmailAuthController(
    { verifyCode: async () => ({ address: 'C', sessionToken: 'token' }) } as any,
    { get: () => 3600 } as any,
    {} as any,
    {} as any,
  );
  const app = express();
  app.get('/login', async (_req, res) => void res.json(await controller.verify({ email: 'a@b.c', code: '1' } as any, res)));
  app.get('/logout', (_req, res) => void res.json(controller.logout(res)));
  const server = app.listen(0);
  try {
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const cookie = async (path: string) => (await fetch(base + path)).headers.get('set-cookie') ?? '';
    return { login: await cookie('/login'), logout: await cookie('/logout') };
  } finally {
    server.close();
    process.env.NODE_ENV = before;
  }
}

describe('email session cookie', () => {
  it('in production is not shared with frames on other sites, and logout clears that same cookie', async () => {
    const { login, logout } = await cookiesIn('production');
    for (const attribute of ['HttpOnly', 'Secure', 'SameSite=None', 'Partitioned']) {
      expect(login).toContain(attribute);
      expect(logout).toContain(attribute);
    }
    expect(logout).toMatch(/=;/);
  });

  it('works over plain http in development', async () => {
    const { login } = await cookiesIn('development');
    expect(login).toContain('SameSite=Lax');
    expect(login).not.toMatch(/Secure|Partitioned/);
  });
});
