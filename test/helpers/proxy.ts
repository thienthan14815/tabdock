import { createServer, request as httpRequest } from 'node:http';
import { connect, type AddressInfo } from 'node:net';

export interface TestProxy {
  port: number;
  /** Request lines and CONNECT targets the proxy accepted, oldest first. */
  seen: string[];
  /** Number of requests refused for missing or wrong credentials. */
  refused: number;
  close(): Promise<void>;
}

/**
 * A forward proxy on loopback. When `credentials` is given ("user:pass"), it demands them. Host
 * names ending in `.test` are sent to 127.0.0.1, so a browser can be made to use the proxy for the
 * fixture site (browsers never proxy loopback addresses themselves).
 */
export async function startTestProxy(credentials: string | null = null): Promise<TestProxy> {
  const expected = credentials === null ? null : `Basic ${Buffer.from(credentials).toString('base64')}`;
  const state = { seen: [] as string[], refused: 0 };
  const authorized = (header: string | undefined): boolean => expected === null || header === expected;
  const local = (host: string): string => (host.endsWith('.test') ? '127.0.0.1' : host);

  const server = createServer((req, res) => {
    if (!authorized(req.headers['proxy-authorization'])) {
      state.refused += 1;
      res.writeHead(407, { 'Proxy-Authenticate': 'Basic realm="test"' });
      res.end();
      return;
    }
    state.seen.push(`${req.method} ${req.url}`);
    const target = new URL(req.url ?? '');
    const headers = { ...req.headers };
    delete headers['proxy-authorization'];
    const outbound = httpRequest(
      {
        host: local(target.hostname),
        port: target.port || 80,
        path: `${target.pathname}${target.search}`,
        method: req.method,
        headers,
      },
      (inbound) => {
        res.writeHead(inbound.statusCode ?? 502, { ...inbound.headers, 'x-via-test-proxy': '1' });
        inbound.pipe(res);
      },
    );
    outbound.on('error', () => {
      res.writeHead(502);
      res.end();
    });
    req.pipe(outbound);
  });

  server.on('connect', (req, socket, head) => {
    if (!authorized(req.headers['proxy-authorization'])) {
      state.refused += 1;
      socket.end('HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: Basic realm="test"\r\n\r\n');
      return;
    }
    state.seen.push(`CONNECT ${req.url}`);
    const [host, port] = (req.url ?? '').split(':');
    const remote = connect(Number(port), local(host ?? ''), () => {
      socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head.length > 0) remote.write(head);
      remote.pipe(socket);
      socket.pipe(remote);
    });
    remote.on('error', () => socket.destroy());
    socket.on('error', () => remote.destroy());
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    port: (server.address() as AddressInfo).port,
    seen: state.seen,
    get refused() {
      return state.refused;
    },
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
