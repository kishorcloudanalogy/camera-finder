/**
 * React Native platform implementation for the shared camera-discovery core.
 *  - HTTP: fetch (ONVIF SOAP, Digest auth handled by core)
 *  - TCP:  react-native-tcp-socket (port scan + RTSP probing)
 *  - UDP:  react-native-udp (ONVIF WS-Discovery multicast)
 *  - IP / netmask: @react-native-community/netinfo
 */
import NetInfo from '@react-native-community/netinfo';
import TcpSocket from 'react-native-tcp-socket';
import dgram from 'react-native-udp';
import { Buffer } from 'buffer';
import core from '@camera-finder/core';

type Transport = (o: { url: string; method?: string; headers?: Record<string, string>; body?: string; timeout?: number }) => Promise<{ status: number; headers: Record<string, string>; body: string }>;

export const fetchTransport: Transport = async ({ url, method, headers, body, timeout }) => {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeout || 5000);
  try {
    const res = await fetch(url, { method: method || 'GET', headers: headers || {}, body: body ?? undefined, signal: controller.signal });
    const out: Record<string, string> = {};
    res.headers.forEach((v, k) => {
      out[k.toLowerCase()] = v;
    });
    const text = await res.text();
    return { status: res.status, headers: out, body: text };
  } catch (e: any) {
    const err: any = new Error(e?.name === 'AbortError' ? 'Request timed out' : e?.message || 'Network error');
    err.code = e?.name === 'AbortError' ? 'TIMEOUT' : 'NETWORK';
    throw err;
  } finally {
    clearTimeout(timer);
  }
};

const delay = (ms: number) => new Promise<void>((r) => setTimeout(() => r(), ms));

export async function getInterfaces() {
  // Right after app start NetInfo can still report type "unknown" without details:
  // refresh and retry for up to ~4 s until the IP address is known.
  let state: any = await NetInfo.fetch();
  for (let i = 0; i < 8 && !state?.details?.ipAddress; i++) {
    await delay(500);
    state = await (i % 2 ? NetInfo.fetch() : NetInfo.refresh());
  }
  const d = state?.details || {};
  console.log('[CameraFinder] network', state?.type, d.ipAddress, d.subnet);
  if (!d.ipAddress || !core.subnet.isIPv4(d.ipAddress)) return [];
  return [{ name: state.type, address: d.ipAddress, netmask: core.subnet.isIPv4(d.subnet) ? d.subnet : '255.255.255.0' }];
}

export function tcpCheck(host: string, port: number, timeout: number): Promise<boolean> {
  return new Promise((resolve) => {
    let done = false;
    let sock: any;
    const finish = (ok: boolean) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try {
        sock?.destroy();
      } catch {
        /* already closed */
      }
      resolve(ok);
    };
    const timer = setTimeout(() => finish(false), timeout || 1000);
    try {
      sock = TcpSocket.createConnection({ host, port, connectTimeout: timeout || 1000 }, () => finish(true));
      sock.on('error', () => finish(false));
      sock.on('timeout', () => finish(false));
    } catch {
      finish(false);
    }
  });
}

/**
 * TCP or TLS (opts.tls, RTSP over TLS) socket for the RTSP client. Cameras use self-signed
 * certificates, so the certificate is not verified (same trust model as their HTTPS web UI).
 */
export function connect(host: string, port: number, opts?: { timeout?: number; tls?: boolean }): Promise<any> {
  return new Promise((resolve, reject) => {
    const dataCbs: Array<(d: Uint8Array) => void> = [];
    const closeCbs: Array<(e?: any) => void> = [];
    let lastErr: any = null;
    let connected = false;
    const timer = setTimeout(() => {
      if (!connected) {
        sock.destroy();
        reject(new Error('connection timed out'));
      }
    }, opts?.timeout || 8000);
    const onConnected = () => {
      connected = true;
      clearTimeout(timer);
      resolve({
        write: (data: Uint8Array | string) => sock.write(typeof data === 'string' ? data : Buffer.from(data)),
        close: () => sock.destroy(),
        onData: (cb: (d: Uint8Array) => void) => dataCbs.push(cb),
        onClose: (cb: (e?: any) => void) => closeCbs.push(cb),
      });
    };
    const sock: any = opts?.tls
      ? TcpSocket.connectTLS({ host, port, connectTimeout: opts?.timeout || 8000, rejectUnauthorized: false } as any, onConnected)
      : TcpSocket.createConnection({ host, port, connectTimeout: opts?.timeout || 8000 }, onConnected);
    sock.on('data', (d: any) => {
      const bytes = typeof d === 'string' ? new Uint8Array(Buffer.from(d, 'utf8')) : new Uint8Array(d.buffer, d.byteOffset, d.length);
      dataCbs.forEach((cb) => cb(bytes));
    });
    sock.on('error', (e: any) => {
      lastErr = e;
      if (!connected) {
        clearTimeout(timer);
        reject(e instanceof Error ? e : new Error(String(e)));
      }
    });
    sock.on('close', () => closeCbs.forEach((cb) => cb(lastErr)));
  });
}

export function wsDiscovery(probes: string[], { timeout, onMessage, signal }: { timeout: number; onMessage: (xml: string, ip: string) => void; signal?: any }): Promise<void> {
  return new Promise((resolve, reject) => {
    let finished = false;
    const socket: any = dgram.createSocket({ type: 'udp4', reusePort: true });
    const seen = new Set<string>();
    const finish = () => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      try {
        socket.close();
      } catch {
        /* already closed */
      }
      resolve();
    };
    const timer = setTimeout(finish, timeout || 4000);
    signal?.onAbort?.(finish);
    socket.on('error', (e: any) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      try {
        socket.close();
      } catch {
        /* ignore */
      }
      reject(e instanceof Error ? e : new Error(String(e)));
    });
    socket.on('message', (msg: any, rinfo: any) => {
      const text = Buffer.from(msg).toString('utf8');
      if (core.wsdiscovery.isProbe(text)) return;
      const key = rinfo.address + '|' + core.wsdiscovery.messageIdOf(text);
      if (seen.has(key)) return;
      seen.add(key);
      onMessage(text, rinfo.address);
    });
    socket.bind(0, () => {
      const send = () =>
        probes.forEach((p) => {
          const buf = Buffer.from(p, 'utf8');
          socket.send(buf, 0, buf.length, core.wsdiscovery.PORT, core.wsdiscovery.MULTICAST_ADDRESS, () => {});
        });
      try {
        send();
        setTimeout(() => !finished && send(), 600);
      } catch {
        finish();
      }
    });
  });
}

(connect as any).supportsTls = true;

/**
 * Local TCP server on 127.0.0.1 (random port), same socket interface as connect(). Used by the
 * RTSP-over-TLS relay: libVLC has no rtsps:// support, so it plays rtsp://127.0.0.1:<port>/… instead.
 */
export function listenLocal(onConnection: (sock: any) => void): Promise<{ port: number; close: () => void }> {
  return new Promise((resolve, reject) => {
    const server: any = TcpSocket.createServer((s: any) => {
      const dataCbs: Array<(d: Uint8Array) => void> = [];
      const closeCbs: Array<() => void> = [];
      s.on('data', (d: any) => {
        const bytes = typeof d === 'string' ? new Uint8Array(Buffer.from(d, 'utf8')) : new Uint8Array(d.buffer, d.byteOffset, d.length);
        dataCbs.forEach((cb) => cb(bytes));
      });
      s.on('error', () => {});
      s.on('close', () => closeCbs.forEach((cb) => cb()));
      onConnection({
        write: (data: Uint8Array | string) => s.write(typeof data === 'string' ? data : Buffer.from(data)),
        close: () => s.destroy(),
        onData: (cb: (d: Uint8Array) => void) => dataCbs.push(cb),
        onClose: (cb: () => void) => closeCbs.push(cb),
      });
    });
    server.on('error', (e: any) => reject(e instanceof Error ? e : new Error(String(e))));
    server.listen({ port: 0, host: '127.0.0.1' }, () => resolve({ port: server.address().port, close: () => server.close() }));
  });
}

/** Plain rtsp:// URL libVLC can open for a camera that only speaks RTSP over TLS. */
export function startTlsRelay(url: string, username: string, password: string) {
  return core.startRtspTlsProxy({ url, username, password, connect, listen: listenLocal });
}

export const platform = { name: 'react-native', transport: fetchTransport, getInterfaces, tcpCheck, connect, wsDiscovery };
export const finder = new core.CameraFinder(platform, { concurrency: 24, wsDiscoveryTimeout: 4000 });
