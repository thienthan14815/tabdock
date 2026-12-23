import { createServer, request as httpRequest, type IncomingMessage, type ServerResponse } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { connect as netConnect, type AddressInfo, type Socket } from 'node:net';
import type { Duplex } from 'node:stream';
import { connect as tlsConnect } from 'node:tls';

export interface UpstreamProxy {
  protocol: 'http' | 'https';
  host: string;
  port: number;
  username: string | null;
  password: string | null;
  /** Only meaningful for `https` upstream proxies. */
  verifyCertificate: boolean;
}

export interface ProxyForwarder {
  /** Loopback proxy URL to hand to the browser. */
  url: string;
  close(): Promise<void>;
}

const HEADER_LIMIT_BYTES = 16 * 1024;
const CONNECT_TIMEOUT_MS = 30_000;

function authorization(upstream: UpstreamProxy): string | null {
  if (upstream.username === null && upstream.password === null) return null;
  const credentials = `${upstream.username ?? ''}:${upstream.password ?? ''}`;
  return `Basic ${Buffer.from(credentials, 'utf8').toString('base64')}`;
}

function openUpstream(upstream: UpstreamProxy): Socket {
  if (upstream.protocol === 'https') {
    return tlsConnect({
      host: upstream.host,
      port: upstream.port,
      servername: upstream.host,
      rejectUnauthorized: upstream.verifyCertificate,
    });
  }
  return netConnect({ host: upstream.host, port: upstream.port });
}

/**
 * Browsers cannot be given proxy credentials on the command line, and answering the proxy's
 * authentication challenge over CDP would fight the client for request interception. This loopback
 * proxy adds the credentials and relays everything to the operator's upstream proxy instead.
 */
export async function startProxyForwarder(upstream: UpstreamProxy): Promise<ProxyForwarder> {
  const auth = authorization(upstream);
  const sockets = new Set<Duplex>();
  const track = (socket: Duplex): void => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
  };

  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const headers = { ...req.headers };
    if (auth) headers['proxy-authorization'] = auth;
    const send = upstream.protocol === 'https' ? httpsRequest : httpRequest;
    const outbound = send(
      {
        host: upstream.host,
        port: upstream.port,
        method: req.method,
        path: req.url,
        headers,
        rejectUnauthorized: upstream.verifyCertificate,
      },
      (inbound) => {
        res.writeHead(inbound.statusCode ?? 502, inbound.headers);
        inbound.pipe(res);
      },
    );
    outbound.on('error', () => {
      if (!res.headersSent) res.writeHead(502);
      res.end();
    });
    req.pipe(outbound);
  });

  server.on('connect', (req: IncomingMessage, client: Duplex, head: Buffer) => {
    track(client);
    const remote = openUpstream(upstream);
    track(remote);

    const fail = (): void => {
      if (client.writable) client.end('HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n');
      remote.destroy();
    };
    const timer = setTimeout(fail, CONNECT_TIMEOUT_MS);
    remote.once('error', fail);
    client.once('error', () => remote.destroy());
    client.once('close', () => remote.destroy());
    remote.once('close', () => {
      clearTimeout(timer);
      client.destroy();
    });

    const target = req.url ?? '';
    const lines = [`CONNECT ${target} HTTP/1.1`, `Host: ${target}`];
    if (auth) lines.push(`Proxy-Authorization: ${auth}`);
    remote.write(`${lines.join('\r\n')}\r\n\r\n`);

    let buffered = Buffer.alloc(0);
    const onData = (chunk: Buffer): void => {
      buffered = Buffer.concat([buffered, chunk]);
      const end = buffered.indexOf('\r\n\r\n');
      if (end === -1) {
        if (buffered.length > HEADER_LIMIT_BYTES) fail();
        return;
      }
      remote.off('data', onData);
      clearTimeout(timer);
      const status = /^HTTP\/1\.[01] (\d{3})/.exec(buffered.subarray(0, end).toString('latin1'))?.[1];
      if (status !== '200') {
        fail();
        return;
      }
      client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      const rest = buffered.subarray(end + 4);
      if (rest.length > 0) client.write(rest);
      if (head.length > 0) remote.write(head);
      remote.pipe(client);
      client.pipe(remote);
    };
    remote.on('data', onData);
  });

  server.on('connection', track);

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });
  const { port } = server.address() as AddressInfo;

  return {
    url: `http://127.0.0.1:${port}`,
    close: async () => {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
