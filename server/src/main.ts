import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { isIP } from 'node:net';
import { WebSocket, WebSocketServer } from 'ws';
import * as UserService from './auth/UserService.js';
import { openSession, execute, SessionDenied } from './rooms/sessions.js';
import { dispatchEvents, listen, ready, pool, stopListening } from './rooms/database.js';

const port = Number(process.env.PORT) || 9001;
const origins = (process.env.ALLOWED_ORIGINS || '')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);
const proxies = new Set((process.env.TRUSTED_PROXY_IPS || '').split(',').map((s) => s.trim()));
if (
  process.env.NODE_ENV === 'production' &&
  (!origins.length || (process.env.JWT_SECRET || '').length < 32)
)
  throw Error('Set ALLOWED_ORIGINS and a shared JWT_SECRET of at least 32 characters');
function clientIP(req: IncomingMessage) {
  const peer = (req.socket.remoteAddress ?? '').replace(/^::ffff:/, '');
  const forwarded = req.headers['x-real-ip'];
  return proxies.has(peer) && typeof forwarded === 'string' && isIP(forwarded) ? forwarded : peer;
}

const httpServer = createServer();
const counts = new Map<string, number>();
const stats = { resumedSessions: 0, replayedCommands: 0, committedCommands: 0, transactionFailures: 0 };
let draining = false;
const wss = new WebSocketServer({
  noServer: true,
  maxPayload: 16 * 1024,
  handleProtocols: (p) => p.has('deep-mine.v1') && 'deep-mine.v1',
});
httpServer.on('upgrade', (req, socket, head) => {
  const ip = clientIP(req);
  if (
    draining ||
    wss.clients.size >= 5000 ||
    (counts.get(ip) ?? 0) >= 10 ||
    (origins.length && !origins.includes(req.headers.origin ?? '')) ||
    !['/ws', '/'].includes(req.url ?? '') ||
    req.headers['sec-websocket-protocol'] !== 'deep-mine.v1'
  ) {
    socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
    return;
  }
  wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req));
});
function parseJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    let body = '';
    let bytes = 0;
    req.on('data', (chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes <= 10000) body += chunk.toString();
      else reject(new Error('Body too large'));
    });
    req.on('end', () => {
      try {
        resolve(JSON.parse(body));
      } catch {
        reject(new Error('Invalid JSON'));
      }
    });
    req.on('error', reject);
  });
}

function sendJson(res: ServerResponse, status: number, data: unknown): void {
  res.writeHead(status, {
    'Content-Type': 'application/json',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'Content-Type',
  });
  res.end(JSON.stringify(data));
}

// ─── HTTP endpoints ──────────────────────────────────────────────────

httpServer.on('request', async (req: IncomingMessage, res: ServerResponse) => {
  // CORS preflight
  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'POST, GET, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type',
    });
    res.end();
    return;
  }

  if (req.url === '/health' || req.url === '/ready') {
    const ok =
      req.url === '/health' ||
      (!draining && wss.clients.size < 5000 && (await ready().catch(() => false)));
    sendJson(res, ok ? 200 : 503, {
      status: ok ? 'ok' : 'unavailable',
      connections: wss.clients.size,
      protocol: 1,
      uptime: Math.floor(process.uptime()),
      memoryMB: Math.round(process.memoryUsage().heapUsed / 1048576),
      ...stats,
    });
    return;
  }

  if (req.url?.startsWith('/api/') && (draining || !(await ready().catch(() => false)))) {
    sendJson(res, 503, { success: false, error: 'Game database unavailable' });
    return;
  }
  if (req.method === 'POST' && req.url === '/api/register') {
    try {
      const body = await parseJsonBody(req);
      const result = await UserService.register({
        email: String(body.email ?? ''),
        password: String(body.password ?? ''),
        firstName: String(body.firstName ?? ''),
        lastName: String(body.lastName ?? ''),
        nickname: String(body.nickname ?? ''),
      });
      sendJson(res, result.success ? 200 : 400, result);
    } catch (err) {
      console.error('[API] Error:', err);
      sendJson(res, 400, { success: false, error: 'Invalid request' });
    }
    return;
  }

  if (req.method === 'POST' && req.url === '/api/login') {
    try {
      const body = await parseJsonBody(req);
      const result = await UserService.login(String(body.email ?? ''), String(body.password ?? ''));
      sendJson(res, result.success ? 200 : 401, result);
    } catch (err) {
      console.error('[API] Error:', err);
      sendJson(res, 400, { success: false, error: 'Invalid request' });
    }
    return;
  }

  if (req.method === 'POST' && req.url === '/api/forgot') {
    try {
      const body = await parseJsonBody(req);
      const result = await UserService.forgotPassword(String(body.email ?? ''));
      sendJson(res, 200, result);
    } catch (err) {
      console.error('[API] Error:', err);
      sendJson(res, 400, { success: false, error: 'Invalid request' });
    }
    return;
  }

  if (req.method === 'POST' && req.url === '/api/reset') {
    try {
      const body = await parseJsonBody(req);
      const result = await UserService.resetPassword(
        String(body.token ?? ''),
        String(body.password ?? ''),
      );
      sendJson(res, result.success ? 200 : 400, result);
    } catch (err) {
      console.error('[API] Error:', err);
      sendJson(res, 400, { success: false, error: 'Invalid request' });
    }
    return;
  }

  res.writeHead(404);
  res.end();
});

const peers = new Map<WebSocket, { id: string; room: string | null; epoch: string; revision: number }>();
const transmit = (ws: WebSocket, message: object) => {
  if (ws.readyState === WebSocket.OPEN) {
    if (ws.bufferedAmount > 1024 * 1024) ws.close(1013, 'Resynchronize');
    else ws.send(JSON.stringify(message));
  }
};
listen(
  (event) => {
    for (const [ws, p] of peers) {
      if (p.room !== event.room || (event.revision !== undefined && event.revision <= p.revision)) continue;
      if (event.revision !== undefined) p.revision = event.revision;
      if (p.id !== event.exclude)
        transmit(ws, { ...event.message, revision: event.revision });
    }
  },
  () => wss.clients.forEach((ws) => ws.close(1012, 'Reconnect to refresh room')),
  () => peers.size > 0,
);

wss.on('connection', (ws, req) => {
  const ip = clientIP(req);
  counts.set(ip, (counts.get(ip) ?? 0) + 1);
  let busy = false,
    last = Date.now(),
    rate = 0,
    rateStart = last;
  const timer = setInterval(() => {
    if (Date.now() - last > (peers.has(ws) ? 90000 : 10000)) ws.terminate();
  }, 10000);
  ws.on('message', async (raw) => {
    if (busy) {
      ws.close(1008, 'Wait for command confirmation');
      return;
    }
    busy = true;
    try {
      last = Date.now();
      if (last - rateStart >= 1000) {
        rateStart = last;
        rate = 0;
      }
      if (++rate > 60) {
        ws.close(1013, 'Rate limit');
        return;
      }
      let packet;
      try {
        packet = JSON.parse(raw.toString());
      } catch {
        ws.close(1007, 'Invalid JSON');
        return;
      }
      if (!packet || typeof packet !== 'object') {
        ws.close(1008, 'Invalid message');
        return;
      }
      const peer = peers.get(ws);
      if (!peer) {
        if (packet.type !== 'hello' || typeof packet.secret !== 'string')
          throw new SessionDenied('Session required');
        if (!(await ready())) {
          ws.close(1013, 'Origin unavailable');
          return;
        }
        const s = await openSession(packet.secret, packet.token);
        if (ws.readyState !== WebSocket.OPEN) return;
        if (s.match) stats.resumedSessions++;
        peers.set(ws, { id: s.id, epoch: s.epoch, room: s.room, revision: 0 });
        // The first player ends the idle sweep at once instead of after its long delay.
        if (peers.size === 1) dispatchEvents();
        transmit(ws, { type: 'hello', seq: s.seq, match: s.match });
      } else if (packet.type === 'heartbeat') {
        const live = await pool.query(
          "UPDATE dm_sessions SET expires=now()+interval '24 hours' WHERE id=$1 AND epoch=$2 AND expires>now() RETURNING id",
          [peer.id, peer.epoch],
        );
        if (!live.rowCount) throw new SessionDenied('Session replaced');
        transmit(ws, { type: 'heartbeat' });
      } else {
        if (!packet.command || typeof packet.command.type !== 'string')
          throw new SessionDenied('Invalid command');
        const result = await execute(peer.id, peer.epoch, packet.seq, packet.command);
        dispatchEvents();
        if (result.replayed) stats.replayedCommands++;
        else stats.committedCommands++;
        if (peer.room !== result.room) peer.revision = 0;
        peer.room = result.room;
        transmit(ws, { type: 'ack', seq: packet.seq, messages: result.replies });
      }
    } catch (err) {
      if (err instanceof SessionDenied) ws.close(4003, err.message);
      else {
        stats.transactionFailures++;
        console.error('[room transaction]', (err as Error).message);
        ws.close(1013, 'Retry transaction');
      }
    } finally {
      busy = false;
    }
  });
  ws.on('error', () => {});
  ws.on('close', () => {
    clearInterval(timer);
    peers.delete(ws);
    const remaining = (counts.get(ip) ?? 1) - 1;
    if (remaining) counts.set(ip, remaining);
    else counts.delete(ip);
  });
});

const cleanup = setInterval(async () => {
  try {
    await pool.query('DELETE FROM dm_sessions WHERE expires<now()');
    await pool.query(
      "DELETE FROM dm_rooms r WHERE touched<now()-interval '24 hours' AND NOT EXISTS(SELECT FROM dm_sessions s WHERE s.room=r.id)",
    );
  } catch (err) {
    console.warn('[room cleanup]', (err as Error).message);
  }
}, 300000);
httpServer.listen(port, () => console.log('[Deep Mine] listening on', port));
function drain() {
  if (draining) return;
  draining = true;
  clearInterval(cleanup);
  wss.clients.forEach((ws) => ws.close(1012, 'Reconnecting to game'));
  const deadline = setTimeout(() => process.exit(1), 10000);
  httpServer.close(async () => {
    await stopListening();
    await pool.end();
    clearTimeout(deadline);
    process.exit(0);
  });
}
process.on('SIGTERM', drain);
process.on('SIGINT', drain);
