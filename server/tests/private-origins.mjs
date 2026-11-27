// Run only through loopback forwards to the synthetic TLS origins.
import assert from 'node:assert/strict';
import https from 'node:https';
import { readFileSync, writeFileSync } from 'node:fs';
import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { isIPv4 } from 'node:net';
import { createInterface } from 'node:readline';
import { setTimeout as sleep } from 'node:timers/promises';
import WebSocket from 'ws';

const ca = readFileSync(process.env.DM_TEST_CA);
const hostname = 'deep-mine.pontes.uk';
const origin = 'https://' + hostname;
const ports = process.argv.slice(2).map(Number);
assert.ok(
  ports.length >= 1 &&
    ports.length <= 2 &&
    ports.every((p) => Number.isInteger(p) && p > 1024 && p <= 65535),
);
const [a, b = a] = ports;
const sockets = [];
const opts = { ca, servername: hostname, rejectUnauthorized: true, headers: { Host: hostname } };

function request(port, path, body) {
  return new Promise((resolve, reject) => {
    const req = https.request(
      {
        hostname: '127.0.0.1',
        port,
        path,
        ...opts,
        method: body ? 'POST' : 'GET',
        headers: { ...opts.headers, 'Content-Type': 'application/json' },
      },
      (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('error', reject);
        res.on('end', () =>
          res.statusCode === 200
            ? resolve(Buffer.concat(chunks))
            : reject(Error(path + ' HTTP ' + res.statusCode)),
        );
      },
    );
    req.setTimeout(15000, () => req.destroy(Error('HTTPS timeout')));
    req.on('error', reject);
    req.end(body ? JSON.stringify(body) : undefined);
  });
}

async function player(port, secret = randomBytes(32).toString('hex'), token) {
  const ws = new WebSocket('wss://127.0.0.1:' + port + '/ws', 'deep-mine.v1', {
    ...opts,
    origin,
    handshakeTimeout: 12000,
  });
  sockets.push(ws);
  const frames = [];
  ws.on('message', (raw) => frames.push(JSON.parse(raw)));
  await once(ws, 'open');
  const take = async (predicate) => {
    const end = Date.now() + 15000;
    while (Date.now() < end) {
      const index = frames.findIndex(predicate);
      if (index >= 0) return frames.splice(index, 1)[0];
      if (ws.readyState !== WebSocket.OPEN) throw Error('Socket closed while waiting');
      await sleep(5);
    }
    throw Error('Missing game response');
  };
  ws.send(JSON.stringify({ type: 'hello', secret, token }));
  const hello = await take((f) => f.type === 'hello');
  let seq = hello.seq;
  async function send(command, replay = false) {
    if (!replay) seq++;
    ws.send(JSON.stringify({ seq, command }));
    const ack = await take((f) => f.type === 'ack' && f.seq === seq);
    assert.ok(!ack.messages.some((m) => m.type === 'error'), 'Rejected ' + command.type);
    return ack.messages;
  }
  return {
    ws,
    hello,
    secret,
    take,
    send,
    get seq() {
      return seq;
    },
  };
}

async function measureLoad() {
  const players = Number(process.env.DM_TEST_PLAYERS || 4);
  const seconds = Number(process.env.DM_TEST_SECONDS || 30);
  const groupSize = Number(process.env.DM_TEST_GROUP_SIZE || 1);
  assert.ok(Number.isInteger(players) && players >= 2 && players <= 16);
  assert.ok(Number.isInteger(seconds) && seconds >= 10 && seconds <= 120);
  assert.ok(Number.isInteger(groupSize) && groupSize >= 1 && groupSize <= 8 && players % groupSize === 0);
  const byOrigin = [[], []];
  const clients = await Promise.all(Array.from({ length: players }, (_, i) => player(i % 2 === 0 ? a : b)));
  const rooms = await Promise.all(
    clients
      .filter((_, i) => i % groupSize === 0)
      .map(async (client) => {
        const [mine] = await client.send(
          groupSize === 1 ? { type: 'play_solo' } : { type: 'create_party', maxPlayers: groupSize },
        );
        return mine;
      }),
  );
  const matches = await Promise.all(
    clients.map(async (client, i) => {
      const mine = rooms[Math.floor(i / groupSize)];
      if (i % groupSize === 0) return mine;
      const [joined] = await client.send({ type: 'join_match', matchId: mine.matchId });
      assert.equal(joined.matchId, mine.matchId);
      return joined;
    }),
  );
  const until = performance.now() + seconds * 1000;
  await Promise.all(
    clients.map(async (p, i) => {
      while (performance.now() < until) {
        const start = performance.now();
        await p.send({ type: 'move', x: matches[i].spawnX, y: 1, seq: 0 });
        byOrigin[i % 2].push(performance.now() - start);
        await sleep(500);
      }
    }),
  );
  for (const client of clients) await client.send({ type: 'leave_match' });
  const timings = byOrigin.flat().sort((x, y) => x - y);
  const percentile = (values, n) => Math.round(values[Math.ceil(n * values.length) - 1]);
  return {
    players,
    groupSize,
    seconds,
    acknowledged: timings.length,
    p50Ms: percentile(timings, 0.5),
    p95Ms: percentile(timings, 0.95),
    p99Ms: percentile(timings, 0.99),
    p95MsByOrigin: byOrigin.map((values) =>
      percentile(
        values.sort((x, y) => x - y),
        0.95,
      ),
    ),
  };
}

async function exercise() {
  const assets = [];
  for (const port of new Set(ports)) {
    assert.equal(JSON.parse(await request(port, '/ready')).protocol, 1);
    const html = (await request(port, '/')).toString();
    const urls = [
      ...new Set([...html.matchAll(/(?:src|href)="(\/assets\/[^"]+)"/g)].map((m) => m[1])),
    ].sort();
    assert.ok(urls.some((u) => u.endsWith('.js')));
    const hash = createHash('sha256').update(html);
    for (const path of urls) hash.update(await request(port, path));
    assets.push(hash.digest('hex'));
  }
  assert.equal(new Set(assets).size, 1);
  const id = randomBytes(5).toString('hex');
  const profile = {
    email: id + '@example.invalid',
    password: randomBytes(20).toString('hex'),
    firstName: 'Test',
    lastName: 'Miner',
    nickname: 'P' + id,
  };
  const registration = JSON.parse(await request(a, '/api/register', profile));
  const login = JSON.parse(await request(b, '/api/login', profile));
  assert.ok(registration.success && login.success && registration.userId === login.userId);
  const seller = await player(a, undefined, registration.token);
  const friend = await player(b);
  const [room] = await seller.send({ type: 'create_match', matchName: 'Private ' + id });
  assert.ok(
    (await friend.send({ type: 'list_matches' }))[0].matches.some((r) => r.matchId === room.matchId),
  );
  await friend.send({ type: 'join_match', matchId: room.matchId });
  await seller.send({ type: 'chat', message: id });
  await friend.take((f) => f.type === 'chat_message' && f.message === id);
  let drop, excavated;
  for (let i = 0; i < 60 && !drop; i++) {
    const x = room.spawnX + (room.spawnX > 1850 ? -i : i);
    await seller.send({ type: 'move', x, y: 1, seq: i });
    for (let hit = 0; hit < 8 && !drop; hit++) {
      await seller.send({ type: 'dig', x, y: 2, seq: hit, timestamp: Date.now() });
      const [world] = await seller.send({ type: 'request_world_state' });
      drop = world.drops[0];
      if (world.destroyedBlocks.some((k) => k.x === x && k.y === 2)) {
        excavated = { x, y: 2 };
        break;
      }
    }
  }
  assert.ok(drop, 'Missing mined item');
  await friend.take((f) => f.type === 'block_destroyed' && f.x === excavated.x && f.y === excavated.y);
  const [friendWorld] = await friend.send({ type: 'request_world_state' });
  assert.ok(friendWorld.drops.some((item) => item.itemId === drop.itemId));
  await seller.send({ type: 'move', ...drop.position, seq: 0 });
  assert.ok((await seller.send({ type: 'collect_item', itemId: drop.itemId, seq: 0 }))[0].success);
  await seller.send({ type: 'go_surface' });
  const sale = { type: 'sell', items: [{ itemType: drop.itemType, quantity: 1 }] };
  const receipt = await seller.send(sale);
  assert.ok(receipt[0].totalGoldEarned > 0);
  const start = performance.now();
  let resumed = await player(b, seller.secret, login.token);
  const resumeMs = Math.round(performance.now() - start);
  assert.equal(resumed.hello.match.playerId, room.playerId);
  assert.equal(resumed.hello.match.matchId, room.matchId);
  assert.equal(resumed.hello.match.state.gold, receipt[0].newGoldBalance);
  assert.ok(resumed.hello.match.state.inventory.every((slot) => slot === null));
  assert.deepEqual(await resumed.send(sale, true), receipt);
  const world = (await resumed.send({ type: 'request_world_state' }))[0];
  assert.ok(world.destroyedBlocks.length && !world.drops.some((d) => d.itemId === drop.itemId));
  const fenced = once(seller.ws, 'close');
  seller.ws.send(JSON.stringify({ seq: resumed.hello.seq + 1, command: { type: 'leave_match' } }));
  assert.equal((await Promise.race([fenced, sleep(12000, [], { ref: false })]))[0], 4003);
  if (process.env.DM_TEST_DRAIN_HOST) {
    const host = process.env.DM_TEST_DRAIN_HOST;
    assert.ok(
      a !== b &&
        isIPv4(host) &&
        (process.env.DM_TEST_CONTROL === 'stdio' ||
          (process.env.DM_TEST_IDENTITY && process.env.DM_TEST_KNOWN_HOSTS)),
    );
    const ssh = promisify(execFile);
    const previous = process.env.DM_TEST_PREVIOUS_IMAGE;
    if (previous) assert.match(previous, /^deep-mine:private-[0-9a-f]{12}$/);
    const replies =
      process.env.DM_TEST_CONTROL === 'stdio' ? createInterface({ input: process.stdin }) : undefined;
    const service = async (action, image) => {
      if (replies) {
        const response = once(replies, 'line');
        console.log(
          JSON.stringify({ control: action.startsWith('stop ') ? 'stop' : image ? 'previous' : 'current' }),
        );
        assert.equal((await Promise.race([response, sleep(120000, [], { ref: false })]))[0], 'ok');
        return;
      }
      return ssh(
        'ssh',
        [
          '-F',
          'none',
          '-o',
          'StrictHostKeyChecking=yes',
          '-o',
          'BatchMode=yes',
          '-o',
          'IdentitiesOnly=yes',
          '-o',
          'ConnectTimeout=15',
          '-o',
          'UserKnownHostsFile=' + process.env.DM_TEST_KNOWN_HOSTS,
          '-i',
          process.env.DM_TEST_IDENTITY,
          'root@' + host,
          'set -eu; cd /opt/deep-mine-private; test -f .deep-mine-private-v1; ' +
            'case "$(cat MODE)" in single-host-synthetic|peer-synthetic|writer-synthetic) ;; *) exit 1 ;; esac; ' +
            'set -- -f compose.yml; if test "$(cat MODE)" = peer-synthetic; then set -- "$@" -f peer.yml; fi; ' +
            (image ? 'GAME_IMAGE=' + image + ' ' : '') +
            'docker compose "$@" ' +
            action,
        ],
        { timeout: 100000, windowsHide: true },
      );
    };
    const live = await player(a, seller.secret, login.token);
    const command = { type: 'request_world_state' };
    const before = await live.send(command);
    const closed = once(live.ws, 'close');
    try {
      await service('stop -t 15 app');
      assert.equal((await Promise.race([closed, sleep(15000, [], { ref: false })]))[0], 1012);
      await assert.rejects(request(a, '/ready'));
      resumed = await player(b, seller.secret, login.token);
      assert.equal(resumed.hello.match.playerId, room.playerId);
      assert.equal(resumed.hello.match.matchId, room.matchId);
      assert.equal(resumed.hello.match.state.gold, receipt[0].newGoldBalance);
      assert.deepEqual(await resumed.send(command, true), before);
      console.log(
        'PASS one private origin stopped, close 1012, same room, balance and world on the surviving origin',
      );
      if (previous) {
        await service('up -d --wait --wait-timeout 80 app', previous);
        const compatible = await player(a, seller.secret, login.token);
        assert.deepEqual(compatible.hello.match.state, resumed.hello.match.state);
        assert.equal(compatible.hello.match.matchId, room.matchId);
        assert.deepEqual(await compatible.send(command, true), before);
        const message = id + '-mixed';
        await compatible.send({ type: 'chat', message });
        await friend.take((packet) => packet.type === 'chat_message' && packet.message === message);
        await friend.send({ type: 'chat', message: message + '-back' });
        await compatible.take(
          (packet) => packet.type === 'chat_message' && packet.message === message + '-back',
        );
        resumed = await player(b, seller.secret, login.token);
        console.log(
          'PASS previous image resumed the same state, replayed the receipt and exchanged chat with the current release',
        );
      }
    } finally {
      try {
        await service('up -d --wait --wait-timeout 80 app');
      } finally {
        replies?.close();
      }
    }
  }
  if (process.env.DM_TEST_BROWSER === '1') {
    const { openPlayers } = await import('./private-browser.mjs');
    await openPlayers(
      ca,
      hostname,
      [
        { port: a, session: resumed, token: login.token },
        { port: b, session: friend },
      ],
      room.matchId,
    );
    for (const [port, secret, token] of [
      [a, seller.secret, login.token],
      [b, friend.secret, undefined],
    ]) {
      const back = await player(port, secret, token);
      if (back.hello.match && process.env.DM_TEST_KEEP_ROOM !== '1')
        await back.send({ type: 'leave_match' });
      back.ws.close();
    }
    console.log(
      'PASS two Chromium instances loaded the private release and resumed distinct players in the same room',
    );
  } else if (process.env.DM_TEST_KEEP_ROOM !== '1') {
    await resumed.send({ type: 'leave_match' });
    await friend.send({ type: 'leave_match' });
  }
  friend.ws.close();
  resumed.ws.close();
  if (process.env.DM_TEST_SAVE_CHECKPOINT) {
    assert.equal(process.env.DM_TEST_KEEP_ROOM, '1');
    const active = await player(b, seller.secret, login.token);
    const [snapshot] = await active.send({ type: 'request_world_state' });
    writeFileSync(
      process.env.DM_TEST_SAVE_CHECKPOINT,
      JSON.stringify({
        profile,
        secret: seller.secret,
        playerId: room.playerId,
        roomId: room.matchId,
        state: active.hello.match.state,
        world: snapshot,
        seq: active.seq,
      }),
      { mode: 0o600, flag: 'wx' },
    );
    active.ws.close();
  }
  console.log(
    JSON.stringify({
      origins: new Set(ports).size,
      assetDigest: assets[0],
      saleReplay: true,
      staleSocket: 4003,
      resumeMs,
      ...(await measureLoad()),
    }),
  );
}

try {
  if (process.env.DM_TEST_RESUME_CHECKPOINT) {
    const saved = JSON.parse(readFileSync(process.env.DM_TEST_RESUME_CHECKPOINT, 'utf8'));
    assert.ok(saved.profile.email.endsWith('@example.invalid'));
    for (const port of new Set(ports)) {
      const login = JSON.parse(await request(port, '/api/login', saved.profile));
      const returning = await player(port, saved.secret, login.token);
      assert.equal(returning.hello.seq, saved.seq);
      assert.equal(returning.hello.match.playerId, saved.playerId);
      assert.equal(returning.hello.match.matchId, saved.roomId);
      assert.deepEqual(returning.hello.match.state, saved.state);
      assert.deepEqual(await returning.send({ type: 'request_world_state' }, true), [saved.world]);
      returning.ws.close();
    }
    console.log(
      'PASS pre-outage login, same player, room, balance, inventory, world and receipt on every requested origin',
    );
    if (process.env.DM_TEST_RETURN_WRITE === '1') {
      const guest = await player(a);
      const [mine] = await guest.send({ type: 'play_solo' });
      const move = { type: 'move', x: mine.spawnX, y: 2, seq: 0 };
      const response = await guest.send(move);
      guest.ws.close();
      const again = await player(b, guest.secret);
      assert.equal(again.hello.match.matchId, mine.matchId);
      assert.deepEqual(again.hello.match.state.position, { x: mine.spawnX, y: 2 });
      assert.deepEqual(await again.send(move, true), response);
      await again.send({ type: 'leave_match' });
      again.ws.close();
      console.log('PASS new movement committed, resumed and replayed on the recovery origin');
    }
  } else if (process.env.DM_TEST_LOAD_ONLY === '1') {
    for (const port of new Set(ports)) assert.equal(JSON.parse(await request(port, '/ready')).protocol, 1);
    console.log(JSON.stringify(await measureLoad()));
  } else await exercise();
} finally {
  for (const ws of sockets) ws.terminate();
}
