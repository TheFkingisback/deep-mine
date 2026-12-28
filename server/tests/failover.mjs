import assert from 'node:assert/strict';
import { clearBlock, mineDrop } from './mining.mjs';
import { randomBytes } from 'node:crypto';
import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { once } from 'node:events';
import net from 'node:net';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { readFile, access, unlink } from 'node:fs/promises';
import { resolve, relative, extname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import pg from 'pg';
import WebSocket, { WebSocketServer } from 'ws';
import { chromium } from 'playwright-core';

const root = fileURLToPath(new URL('../', import.meta.url));
const cli = promisify(execFile),
  tag = 'dm-test-' + randomBytes(5).toString('hex');
const dbImage = 'postgres:16-alpine',
  password = randomBytes(24).toString('hex');
const archive = resolve(tmpdir(), tag + '.dump');
const dbNames = [],
  children = [],
  sockets = new Set(),
  servers = [];
let browser,
  pool,
  dbPort,
  originA,
  originB,
  loseReceipt = false,
  lost = false,
  replayed = false;
let withheldReceipt;
const docker = (...args) => cli('docker', args, { timeout: 120000, windowsHide: true });
async function wait(check, description, ms = 30000) {
  const end = Date.now() + ms;
  let last;
  while (Date.now() < end) {
    try {
      if (await check()) return;
    } catch (err) {
      last = err;
    }
    await sleep(120);
  }
  throw Error('Timed out waiting for ' + description, { cause: last });
}
async function bind(server) {
  servers.push(server);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return server.address().port;
}
async function freePort() {
  const s = net.createServer();
  const port = await bind(s);
  await new Promise((r) => s.close(r));
  return port;
}
async function database(suffix, upstream) {
  const name = tag + '-' + suffix;
  const args = [
    'run',
    '-d',
    '--name',
    name,
    '--network',
    tag,
    '-p',
    '127.0.0.1::5432',
    '-e',
    'POSTGRES_PASSWORD=' + password,
    '-e',
    'PGPASSWORD=' + password,
  ];
  if (upstream)
    args.push(
      '--user',
      'postgres',
      '--tmpfs',
      '/var/lib/postgresql/data:uid=70,gid=70,mode=0700',
      dbImage,
      'sh',
      '-ec',
      'pg_basebackup -h "$1" -U postgres -D "$PGDATA" -R -X stream -c fast && exec postgres',
      'basebackup',
      upstream,
    );
  else args.push(dbImage);
  await docker(...args);
  dbNames.push(name);
  const { stdout } = await docker('port', name, '5432/tcp').catch(async (err) => {
    console.error((await docker('logs', name)).stderr);
    throw err;
  });
  const port = Number(stdout.trim().split(':').at(-1));
  await wait(
    async () => {
      const db = new pg.Client({ connectionString: url(port), connectionTimeoutMillis: 800 });
      try {
        await db.connect();
        return (
          (await db.query('SELECT pg_is_in_recovery() AS standby')).rows[0].standby === Boolean(upstream)
        );
      } finally {
        await db.end().catch(() => {});
      }
    },
    name,
    90000,
  );
  return { name, port };
}
const url = (port) => 'postgresql://postgres:' + password + '@127.0.0.1:' + port + '/postgres';
async function sql(name, statement) {
  return docker('exec', name, 'psql', '-U', 'postgres', '-v', 'ON_ERROR_STOP=1', '-c', statement);
}
async function enableSync(name) {
  await sql(name, "ALTER SYSTEM SET synchronous_standby_names='*'");
  await sql(name, 'SELECT pg_reload_conf()');
}
function start(port, env) {
  const child = spawn(process.execPath, ['dist/main.js'], {
    cwd: root,
    env: { ...env, PORT: String(port) },
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  children.push(child);
  child.stdout.resume();
  child.stderr.on('data', (d) => process.stderr.write(d));
  return child;
}
async function wire(port, secret = randomBytes(32).toString('hex'), token) {
  const ws = new WebSocket('ws://127.0.0.1:' + port + '/ws', 'deep-mine.v1', {
    origin: 'http://test.local',
  });
  sockets.add(ws);
  const messages = [];
  ws.on('message', (data) => messages.push(JSON.parse(data)));
  await once(ws, 'open');
  ws.send(JSON.stringify({ type: 'hello', secret, token }));
  async function take(predicate) {
    await wait(() => messages.some(predicate), 'socket response');
    return messages.splice(messages.findIndex(predicate), 1)[0];
  }
  const hello = await take((m) => m.type === 'hello');
  let seq = hello.seq;
  return {
    ws,
    secret,
    hello,
    take,
    get seq() {
      return seq;
    },
    async cmd(command) {
      ws.send(JSON.stringify({ seq: ++seq, command }));
      return (await take((m) => m.type === 'ack' && m.seq === seq)).messages;
    },
  };
}
const publicDir = resolve(root, '../client/dist');
async function frontend(origin) {
  const app = http.createServer(async (req, res) => {
    const path = resolve(
      publicDir,
      '.' + new URL(req.url, 'http://localhost').pathname.replace(/\/$/, '/index.html'),
    );
    if (relative(publicDir, path).startsWith('..')) {
      res.writeHead(403).end();
      return;
    }
    try {
      const data = await readFile(path);
      res.writeHead(200, {
        'content-type':
          {
            '.js': 'application/javascript',
            '.html': 'text/html',
            '.css': 'text/css',
            '.woff': 'font/woff',
            '.woff2': 'font/woff2',
            '.json': 'application/json',
            '.svg': 'image/svg+xml',
          }[extname(path)] ?? 'application/octet-stream',
      });
      res.end(data);
    } catch {
      res.writeHead(404).end();
    }
  });
  const wss = new WebSocketServer({ noServer: true });
  app.on('upgrade', (req, s, h) =>
    wss.handleUpgrade(req, s, h, (front) => {
      sockets.add(front);
      const back = new WebSocket('ws://127.0.0.1:' + origin() + '/ws', 'deep-mine.v1', {
        origin: 'http://test.local',
      });
      sockets.add(back);
      front.on('message', (data) => {
        if (back.readyState === WebSocket.OPEN) back.send(data.toString());
        else back.once('open', () => back.send(data.toString()));
      });
      back.on('message', (data) => {
        const packet = JSON.parse(data);
        const sale = packet.messages?.some((m) => m.type === 'sell_result');
        if (sale && loseReceipt && !lost) {
          lost = true;
          withheldReceipt = packet;
          originA.kill('SIGKILL');
          front.terminate();
          return;
        }
        if (sale && lost) {
          assert.deepEqual(packet, withheldReceipt);
          replayed = true;
        }
        if (front.readyState === WebSocket.OPEN) front.send(data.toString());
      });
      front.on('close', () => back.terminate());
      back.on('close', () => front.terminate());
      back.on('error', () => front.terminate());
      front.on('error', () => back.terminate());
    }),
  );
  return 'http://127.0.0.1:' + (await bind(app));
}
try {
  await docker('network', 'create', tag);
  console.log('Starting isolated primary and physical replica');
  const primary = await database('primary');
  dbPort = primary.port;
  const router = net.createServer((front) => {
    const back = net.connect(dbPort, '127.0.0.1');
    front.pipe(back).pipe(front);
    back.on('error', () => front.destroy());
    front.on('error', () => back.destroy());
    front.on('close', () => back.destroy());
    back.on('close', () => front.destroy());
  });
  const endpoint = await bind(router);
  const env = {
    ...process.env,
    NODE_ENV: 'production',
    DATABASE_URL: url(endpoint),
    JWT_SECRET: randomBytes(32).toString('hex'),
    ALLOWED_ORIGINS: 'http://test.local',
    REQUIRE_SYNC_REPLICA: 'true',
  };
  for (let i = 0; i < 2; i++) await cli(process.execPath, ['scripts/migrate.mjs'], { cwd: root, env });
  const singlePort = await freePort();
  const singleOrigin = start(singlePort, { ...env, REQUIRE_SYNC_REPLICA: 'false' });
  await wait(async () => (await fetch('http://127.0.0.1:' + singlePort + '/ready')).ok, 'single-copy async origin');
  const singlePlayer = await wire(singlePort);
  const [soloRoom] = await singlePlayer.cmd({ type: 'create_match', matchName: 'Single copy', secret: true });
  assert.ok(soloRoom.matchId);
  const x = soloRoom.spawnX, side = x < 1000 ? 1 : -1;
  const step = (x, y) => ({ type: 'move', x, y, seq: 0 });
  const invalidMove = [{ type: 'error', code: 'INVALID_ACTION', message: 'Invalid position' }];
  pool = new pg.Pool({ connectionString: env.DATABASE_URL });
  await pool.query('INSERT INTO dm_blocks(room,x,y,hp) VALUES ($1,$2,1,1),($1,$2,2,0)',
    [soloRoom.matchId, x + side]);
  const [before] = await singlePlayer.cmd({ type: 'request_world_state' });
  for (const target of [
    step(x, 50), step(x, 2), step(x + side, 1), step(x + side, 2), step(x + 2 * side, 1),
    step(-1, 1), step(2000, 1), step(x, 51), step(x, '2'), step(x, true), step(x, null), step(x, 1.5),
  ]) assert.deepEqual(await singlePlayer.cmd(target), invalidMove);
  const [remoteDig] = await singlePlayer.cmd({ type: 'dig', x, y: 50, seq: 0, timestamp: Date.now() });
  assert.equal(remoteDig.message, 'Block out of reach');
  assert.deepEqual(await singlePlayer.cmd({ type: 'request_world_state' }), [before]);
  const teleport = step(x, 50);
  assert.deepEqual(await singlePlayer.cmd(teleport), invalidMove);
  const soloResumed = await wire(singlePort, singlePlayer.secret);
  assert.equal(soloResumed.hello.match.matchId, soloRoom.matchId);
  assert.equal(soloResumed.hello.seq, singlePlayer.seq);
  assert.deepEqual(soloResumed.hello.match.state, soloRoom.state);
  soloResumed.ws.send(JSON.stringify({ seq: soloResumed.seq, command: teleport }));
  assert.deepEqual((await soloResumed.take(m => m.type === 'ack')).messages, invalidMove);
  assert.deepEqual(await soloResumed.cmd({ type: 'request_world_state' }), [before]);
  await clearBlock(soloResumed.cmd, x, 2);
  assert.deepEqual(await soloResumed.cmd(step(x, 2)), []);
  // The starter rope has no checkpoint slots. Equip the first rope that has one.
  await pool.query("UPDATE dm_sessions SET state=jsonb_set(state,'{equipment,rope}','3') WHERE id=$1",
    [soloRoom.playerId]);
  const [checkpoint] = await soloResumed.cmd({ type: 'set_checkpoint', depth: 2 });
  assert.equal(checkpoint.state.maxDepthReached, 2);
  await soloResumed.cmd({ type: 'go_surface' });
  assert.deepEqual(await soloResumed.cmd(step(x, 2)), invalidMove, 'no jump even to an open block');
  const [returned] = await soloResumed.cmd({ type: 'descend', checkpoint: 2 });
  assert.deepEqual(returned.state.position, { x, y: 2 });
  // Simulate an origin whose DB still has the pre-migration movement function.
  await pool.query('ALTER FUNCTION dm_can_step(text,jsonb,integer,integer) RENAME TO dm_step_unavailable');
  try {
    assert.deepEqual(await soloResumed.cmd(teleport), invalidMove);
    assert.deepEqual(await soloResumed.cmd(step(x, 3)), invalidMove);
    assert.deepEqual(await soloResumed.cmd(step(x + side, 2)), []);
    assert.deepEqual(await soloResumed.cmd(step(x + side, 1)), invalidMove, 'partially damaged block');
  } finally {
    await pool.query('ALTER FUNCTION dm_step_unavailable(text,jsonb,integer,integer) RENAME TO dm_can_step');
  }
  console.log('PASS movement rejects teleports and solid terrain, preserves receipts and allows mined steps and checkpoints');
  soloResumed.ws.terminate();
  singlePlayer.ws.terminate();
  singleOrigin.kill();
  console.log('PASS async single-copy readiness, room command and WebSocket receipt recovery');
  await docker(
    'exec',
    primary.name,
    'sh',
    '-c',
    `echo 'host replication postgres samenet scram-sha-256' >> "$PGDATA/pg_hba.conf"`,
  );
  await sql(primary.name, 'SELECT pg_reload_conf()');
  const standby = await database('standby', primary.name);
  await enableSync(primary.name);
  const a = await freePort(),
    b = await freePort();
  originA = start(a, env);
  originB = start(b, env);
  const ready = async (port) => (await fetch('http://127.0.0.1:' + port + '/ready')).status;
  await wait(async () => (await ready(a)) === 200 && (await ready(b)) === 200, 'ready origins');
  const load = await cli(process.execPath, ['dist/testing/LoadTest.js', '4', '1800'], {
    cwd: root,
    env: { ...env, LOAD_TEST_URL: 'ws://127.0.0.1:' + b + '/ws', LOAD_TEST_ORIGIN: 'http://test.local' },
  });
  console.log('Local command/ack latency', load.stdout.trim());
  const profile = {
    email: 'test@example.invalid',
    password: 'room-test-password',
    nickname: 'RoomTester',
    firstName: 'Room',
    lastName: 'Test',
  };
  const auth = async (port, route) =>
    await (
      await fetch('http://127.0.0.1:' + port + '/api/' + route, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(profile),
      })
    ).json();
  const registration = await auth(a, 'register');
  assert.ok(registration.success);
  const A = await wire(a, undefined, registration.token),
    B = await wire(b);
  const [match] = await A.cmd({ type: 'create_match', matchName: 'Integration' });
  const room = match.matchId;
  assert.ok(room);
  assert.equal((await B.cmd({ type: 'list_matches' }))[0].matches[0].matchId, room);
  const [friend] = await B.cmd({ type: 'join_match', matchId: room });
  assert.equal(friend.matchId, room);
  const move = { type: 'move', x: match.spawnX, y: 1, seq: 0 };
  let prematureEvent = false;
  const duringPause = (data) => {
    const message = JSON.parse(data);
    if (message.type === 'other_player_update' && message.playerId === match.playerId)
      prematureEvent = true;
  };
  await sql(standby.name, 'SELECT pg_wal_replay_pause()');
  B.ws.on('message', duringPause);
  let acknowledged = false,
    movement;
  try {
    movement = A.cmd(move).then((reply) => {
      acknowledged = true;
      return reply;
    });
    await wait(async () => {
      const row = await docker(
        'exec',
        primary.name,
        'psql',
        '-XAt',
        '-U',
        'postgres',
        '-c',
        "SELECT count(*) FROM pg_stat_activity WHERE wait_event='SyncRep'",
      );
      return Number(row.stdout.trim()) > 0;
    }, 'movement commit waiting for remote application');
    await sleep(300);
    assert.equal(acknowledged, false);
    assert.equal(prematureEvent, false);
    assert.equal(
      (
        await pool.query(
          "SELECT count(*)::int n FROM dm_room_events WHERE room=$1 AND payload->'message'->>'type'='other_player_update'",
          [room],
        )
      ).rows[0].n,
      0,
    );
  } finally {
    B.ws.off('message', duringPause);
    await sql(standby.name, 'SELECT pg_wal_replay_resume()');
  }
  assert.deepEqual(await movement, []);
  await B.take((m) => m.type === 'other_player_update' && m.playerId === match.playerId && m.x === move.x);
  const [movedWorld] = await B.cmd({ type: 'request_world_state' });
  A.ws.send(JSON.stringify({ seq: A.seq, command: move }));
  assert.deepEqual((await A.take((m) => m.type === 'ack' && m.seq === A.seq)).messages, []);
  assert.equal((await B.cmd({ type: 'request_world_state' }))[0].revision, movedWorld.revision);
  console.log('PASS movement waits for remote WAL application; replay preserves room revision');
  const delayedRelay = await pool.connect();
  let legacyEvent;
  try {
    await delayedRelay.query('SELECT pg_advisory_lock(124556,2)');
    assert.deepEqual(await A.cmd(move), []);
    const queued = await pool.query(
      "SELECT count(*)::int n FROM dm_room_events WHERE room=$1 AND payload->'message'->>'type'='other_player_update'",
      [room],
    );
    assert.equal(queued.rows[0].n, 1);
    // The previous release sends this notification in the transaction that updates the room.
    legacyEvent = pool.query(
      `WITH changed AS (UPDATE dm_rooms SET revision=revision+1 WHERE id=$1 RETURNING revision)
       SELECT pg_notify('dm_events_v1',jsonb_build_object('room',$1::text,'revision',revision,
         'message',jsonb_build_object('type','chat_message','message','legacy-order-probe'))::text) FROM changed`,
      [room],
    );
  } finally {
    await delayedRelay.query('SELECT pg_advisory_unlock(124556,2)');
    delayedRelay.release();
  }
  await legacyEvent;
  const eitherEvent = (m) =>
    (m.type === 'other_player_update' && m.playerId === match.playerId) ||
    (m.type === 'chat_message' && m.message === 'legacy-order-probe');
  const queuedMove = await B.take(eitherEvent);
  const legacyChat = await B.take(eitherEvent);
  assert.equal(queuedMove.type, 'other_player_update');
  assert.equal(legacyChat.revision, queuedMove.revision + 1);
  console.log(
    'PASS delayed movement was acknowledged durably and delivered before the legacy writer event',
  );
  await A.cmd({ type: 'chat', message: 'Across origins' });
  await B.take((m) => m.type === 'chat_message' && m.message === 'Across origins');
  const drop = await mineDrop(A.cmd, match.spawnX);
  const excavated = drop.position;
  await B.take((m) => m.type === 'block_destroyed' && m.x === excavated.x && m.y === excavated.y);
  const [friendWorld] = await B.cmd({ type: 'request_world_state' });
  assert.ok(friendWorld.drops.some((item) => item.itemId === drop.itemId));
  const [collected] = await A.cmd({ type: 'collect_item', seq: 0, itemId: drop.itemId });
  assert.ok(collected.success);
  const [forged] = await A.cmd({ type: 'inventory_sync', gold: 5000, items: [] });
  assert.equal(forged.type, 'error');
  await A.cmd({ type: 'go_surface' });
  console.log('PASS cross-origin lobby, chat, excavation, collection and balance validation');
  const frontA = await frontend(() => (lost ? b : a)),
    frontB = await frontend(() => b);
  const localChrome =
    process.env.CHROME_PATH ??
    (process.platform === 'win32'
      ? 'C:/Program Files/Google/Chrome/Application/chrome.exe'
      : chromium.executablePath());
  await access(localChrome);
  browser = await chromium.launch({
    executablePath: localChrome,
    headless: true,
    args: ['--no-sandbox', '--use-angle=swiftshader', '--enable-unsafe-swiftshader'],
  });
  const violations = [];
  async function launchPlayer(front, session, token) {
    const page = await browser.newPage({ viewport: { width: 1000, height: 700 } });
    await page.exposeFunction('recordViolation', (directive) => violations.push(directive));
    await page.addInitScript(() => {
      document.addEventListener('securitypolicyviolation', (event) =>
        window.recordViolation(event.effectiveDirective),
      );
    });
    await page.addInitScript(
      ({ secret, confirmed, token }) => {
        sessionStorage.setItem('deepmine_room_v1', JSON.stringify({ secret, confirmed, commands: [] }));
        localStorage.setItem('deepmine_v2_migrated', '1');
        if (token)
          localStorage.setItem(
            'deep_mine_auth',
            JSON.stringify({ token, nickname: 'RoomTester', timestamp: Date.now() }),
          );
      },
      { secret: session.secret, confirmed: session.seq, token },
    );
    page.on('pageerror', (err) => console.error('[browser]', err.message));
    await page.goto(front);
    assert.equal(await page.locator('#splash').evaluate((el) => getComputedStyle(el).display), 'flex');
    assert.ok(await page.locator('.badge-wrapper').evaluate((el) =>
      el.getAnimations().some((animation) => animation.playState === 'running'),
    ));
    for (const font of ['400 32px Bungee', '600 16px Fredoka', '700 16px Fredoka']) {
      assert.ok(await page.evaluate(async (font) => {
        const faces = await document.fonts.load(font, 'Deep Mine');
        return faces.length > 0 && faces.every((face) => face.status === 'loaded');
      }, font), 'Failed to load ' + font);
    }
    const started = page.waitForEvent('console', {
      predicate: (m) => m.text().includes('Deep Mine started'),
      timeout: 45000,
    });
    await Promise.all([started, page.locator('#play-btn').click()]);
    await page.locator('canvas:not(#game-canvas)').waitFor({ state: 'visible' });
    assert.deepEqual(violations, [], 'CSP violations during startup');
    console.log('PASS local fonts, animated splash, PixiJS canvas and startup under CSP');
    return page;
  }
  const seller = await launchPlayer(frontA, A, registration.token);
  await launchPlayer(frontB, B);
  A.ws.send(JSON.stringify({ seq: A.seq + 1, command: { type: 'leave_match' } }));
  const [fenced] = await once(A.ws, 'close');
  assert.equal(fenced, 4003);
  loseReceipt = true;
  await seller.bringToFront();
  await seller.mouse.click(280, 452);
  await seller.evaluate(
    () => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))),
  );
  if (process.env.DM_TEST_SCREENSHOT) await seller.screenshot({ path: process.env.DM_TEST_SCREENSHOT });
  await seller.mouse.click(500, 535);
  await wait(() => lost && replayed, 'sale receipt replay from second origin', 45000);
  const snapshot = async () =>
    (await pool.query('SELECT state,room FROM dm_sessions WHERE id=$1', [match.playerId])).rows[0];
  const after = await snapshot();
  assert.equal(after.room, room);
  assert.equal(
    after.state.gold,
    (await import('../../packages/shared/dist/items.js')).getItemValue(drop.itemType),
  );
  assert.ok(after.state.inventory.every((v) => v === null));
  assert.equal(
    (await pool.query('SELECT count(*)::int n FROM dm_sessions WHERE room=$1', [room])).rows[0].n,
    2,
  );
  console.log(
    'PASS two Chromium clients, SELL ALL, committed receipt withheld, origin killed, automatic replay, stale socket fenced; gold=' +
      after.state.gold,
  );
  assert.deepEqual(violations, [], 'CSP violations during startup, gameplay or reconnect');
  await browser.close();
  browser = null;
  await pool.end();
  pool = null;
  // Fence the old primary before promotion. Keep the same private DB endpoint.
  await docker('stop', '-t', '0', primary.name);
  await wait(async () => (await ready(b)) === 503, 'admission closed after primary loss');
  await docker(
    'exec',
    '--user',
    'postgres',
    standby.name,
    'pg_ctl',
    'promote',
    '-D',
    '/var/lib/postgresql/data',
  );
  dbPort = standby.port;
  await enableSync(standby.name);
  assert.equal(await ready(b), 503);
  await database('replacement', standby.name);
  await wait(async () => (await ready(b)) === 200, 'promoted primary with new synchronous replica', 45000);
  assert.ok((await auth(b, 'login')).success);
  const resumed = await wire(b, A.secret, registration.token);
  assert.equal(resumed.hello.match.matchId, room);
  assert.equal(resumed.hello.match.playerId, match.playerId);
  assert.equal(resumed.hello.match.state.gold, after.state.gold);
  const [restoredWorld] = await resumed.cmd({ type: 'request_world_state' });
  assert.ok(restoredWorld.destroyedBlocks.length);
  assert.equal(
    restoredWorld.drops.some((d) => d.itemId === drop.itemId),
    false,
  );
  console.log(
    'PASS primary isolation, 503 readiness, promotion, account login, player identity, world and exact balance',
  );
  await docker(
    'exec',
    standby.name,
    'pg_dump',
    '-U',
    'postgres',
    '-Fc',
    '-f',
    '/tmp/rooms-test.dump',
    'postgres',
  );
  await docker('cp', standby.name + ':/tmp/rooms-test.dump', archive);
  const recovery = await database('restore');
  await docker('cp', archive, recovery.name + ':/tmp/recovered.dump');
  await docker(
    'exec',
    recovery.name,
    'pg_restore',
    '--exit-on-error',
    '-U',
    'postgres',
    '-d',
    'postgres',
    '/tmp/recovered.dump',
  );
  const restored = new pg.Client({
    connectionString: url(recovery.port),
  });
  await restored.connect();
  try {
    const {
      rows: [copy],
    } = await restored.query('SELECT room,state FROM dm_sessions WHERE id=$1', [match.playerId]);
    assert.deepEqual(copy, after);
    assert.equal(
      (await restored.query('SELECT count(*)::int AS n FROM dm_blocks WHERE room=$1 AND hp=0', [room]))
        .rows[0].n,
      restoredWorld.destroyedBlocks.length,
    );
    assert.equal((await restored.query('SELECT count(*)::int AS n FROM "User"')).rows[0].n, 1);
  } finally {
    await restored.end();
  }
  console.log('PASS independent database restored from backup and compared');
  if (process.env.GAME_TEST_IMAGE) {
    originB.kill('SIGKILL');
    const fallback = tag + '-return';
    const opts = ['run', '-d', '--name', fallback, '--network', tag, '-p', '127.0.0.1::9001'];
    for (const [key, value] of Object.entries({
      DATABASE_URL: url(5432).replace('127.0.0.1', standby.name),
      JWT_SECRET: env.JWT_SECRET,
      ALLOWED_ORIGINS: 'http://test.local',
      REQUIRE_SYNC_REPLICA: 'true',
    }))
      opts.push('-e', key + '=' + value);
    await docker(...opts, process.env.GAME_TEST_IMAGE);
    dbNames.push(fallback);
    const target = Number((await docker('port', fallback, '9001/tcp')).stdout.trim().split(':').at(-1));
    await wait(async () => (await ready(target)) === 200, 'packaged recovery origin');
    const fallbackPlayer = await wire(target, A.secret, registration.token);
    assert.deepEqual(fallbackPlayer.hello.match.state, after.state);
    assert.equal(fallbackPlayer.hello.match.matchId, room);
    const closed = once(fallbackPlayer.ws, 'close');
    await docker('stop', '-t', '15', fallback);
    const [code] = await closed;
    assert.equal(code, 1012);
    assert.equal((await docker('inspect', '--format', '{{.State.ExitCode}}', fallback)).stdout.trim(), '0');
    console.log(
      'PASS both origins removed, third origin booted from release image, session resumed and SIGTERM drained',
    );
  }
} finally {
  await unlink(archive).catch(() => {});
  if (browser) await browser.close().catch(() => {});
  for (const s of sockets) {
    s.on('error', () => {});
    s.terminate();
  }
  for (const child of children) child.kill('SIGKILL');
  if (pool) await pool.end();
  for (const s of servers) {
    s.closeAllConnections?.();
    s.close();
  }
  for (const name of dbNames.reverse()) await docker('rm', '-fv', name).catch(() => {});
  await docker('network', 'rm', tag).catch(() => {});
}
