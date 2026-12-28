import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createRpcServer } from './rpc-server';

describe('createRpcServer', () => {
  let http: Server;
  let url: string;
  let stall = false;

  beforeAll(async () => {
    http = createServer((_req, res) => {
      if (stall) return; // accepts the connection, never answers
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { status: 'healthy' } }));
    });
    await new Promise<void>((resolve) => http.listen(0, '127.0.0.1', resolve));
    url = `http://127.0.0.1:${(http.address() as AddressInfo).port}`;
  });
  afterAll(() => {
    http.closeAllConnections();
    http.close();
  });

  it('gives up on a node that accepts the call and never answers', async () => {
    stall = true;
    const started = Date.now();
    await expect(createRpcServer(url, 200).getHealth()).rejects.toThrow();
    expect(Date.now() - started).toBeLessThan(2_000);
  });

  it('leaves normal calls alone', async () => {
    stall = false;
    await expect(createRpcServer(url, 200).getHealth()).resolves.toMatchObject({ status: 'healthy' });
  });
});
