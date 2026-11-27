import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import tls from 'node:tls';
import { X509Certificate, createHash } from 'node:crypto';
import { once } from 'node:events';
import { chromium } from 'playwright-core';

export async function openPlayers(ca, hostname, players, room) {
  const browsers = [],
    proxies = [],
    streams = new Set();
  async function launch({ port, session, token }) {
    const upstreamOptions = { host: '127.0.0.1', port, servername: hostname, ca, rejectUnauthorized: true };
    const probe = tls.connect(upstreamOptions);
    probe.setTimeout(12000, () => probe.destroy(Error('Private TLS probe timed out')));
    let spki;
    try {
      await once(probe, 'secureConnect');
      const cert = new X509Certificate(probe.getPeerCertificate().raw);
      spki = createHash('sha256')
        .update(cert.publicKey.export({ type: 'spki', format: 'der' }))
        .digest('base64');
    } finally {
      probe.destroy();
    }
    const proxy = http.createServer((_req, res) => res.writeHead(403).end());
    proxies.push(proxy);
    proxy.on('connect', (req, front, head) => {
      if (req.url !== hostname + ':443') {
        front.destroy();
        return;
      }
      const back = net.connect(port, '127.0.0.1');
      streams.add(front);
      streams.add(back);
      back.once('connect', () => {
        front.write('HTTP/1.1 200 Connection established\r\n\r\n');
        if (head.length) back.write(head);
        front.pipe(back).pipe(front);
      });
      front.on('error', () => back.destroy());
      back.on('error', () => front.destroy());
      front.on('close', () => {
        streams.delete(front);
        back.destroy();
      });
      back.on('close', () => {
        streams.delete(back);
        front.destroy();
      });
    });
    proxy.listen(0, '127.0.0.1');
    await once(proxy, 'listening');
    const browser = await chromium.launch({
      executablePath:
        process.env.CHROME_PATH ||
        (process.platform === 'win32'
          ? 'C:/Program Files/Google/Chrome/Application/chrome.exe'
          : chromium.executablePath()),
      headless: true,
      proxy: { server: 'http://127.0.0.1:' + proxy.address().port },
      args: [
        '--ignore-certificate-errors-spki-list=' + spki,
        '--disable-background-networking',
        '--use-angle=swiftshader',
        '--enable-unsafe-swiftshader',
      ],
    });
    browsers.push(browser);
    const page = await browser.newPage({ viewport: { width: 1000, height: 700 } });
    await page.addInitScript(
      ({ secret, seq, token }) => {
        sessionStorage.setItem(
          'deepmine_room_v1',
          JSON.stringify({ secret, confirmed: seq, commands: [] }),
        );
        localStorage.setItem('deepmine_v2_migrated', '1');
        if (token) localStorage.setItem('deep_mine_auth', JSON.stringify({ token, timestamp: Date.now() }));
      },
      { secret: session.secret, seq: session.seq, token },
    );
    const observed = [];
    page.on('websocket', (ws) =>
      ws.on('framereceived', (f) => {
        const packet = JSON.parse(String(f.payload));
        if (packet.type === 'hello') observed.push(packet.match);
      }),
    );
    await page.goto('https://' + hostname + '/', { waitUntil: 'domcontentloaded' });
    const started = page.waitForEvent('console', {
      predicate: (m) => m.text().includes('Deep Mine started'),
      timeout: 45000,
    });
    await Promise.all([started, page.locator('#play-btn').click()]);
    const match = observed.find((m) => m?.matchId === room);
    assert.ok(match?.playerId && match.players.length === 1, 'Browser resumed a shared two-player room');
    return match.playerId;
  }
  try {
    const results = await Promise.allSettled(players.map(launch));
    for (const result of results) if (result.status === 'rejected') throw result.reason;
    assert.equal(new Set(results.map((r) => r.value)).size, 2);
  } finally {
    await Promise.allSettled(browsers.map((b) => b.close()));
    for (const stream of streams) stream.destroy();
    await Promise.allSettled(proxies.map((p) => new Promise((r) => p.close(r))));
  }
}
