import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import { promisify } from 'node:util';
import { chromium } from 'playwright-core';

const thirdCopy = process.argv.includes('--third-copy');
const random = () => randomBytes(24).toString('hex');
const project = 'deep-mine-drill-' + randomBytes(5).toString('hex');
const env = { ...process.env, DM_DRILL_ID: project, DM_DRILL_GAME: random(),
  DM_DRILL_ADMIN: random(), DM_DRILL_REPLICATION: random(), DM_DRILL_JWT: random() };
const fixture = fileURLToPath(new URL('../../ops/ha/drill.yml', import.meta.url));
const args = ['compose', '-p', project, '-f', fixture, '--profile', 'third-copy'];
const run = promisify(execFile);
async function docker(argv, input) {
  const task = run('docker', argv, { env, timeout: 90000, windowsHide: true });
  task.child.stdin.on('error', () => {});
  task.child.stdin.end(input);
  return (await task).stdout.trim();
}
const compose = (...argv) => docker([...args, ...argv]);
const sql = (node, query, db = 'postgres') => docker([...args, 'exec', '-T', 'db-' + node,
  'psql', '-X', '-qAt', '-v', 'ON_ERROR_STOP=1', '-U', 'postgres', '-d', db], query);
async function wait(check, label, ms = 75000) {
  const end = Date.now() + ms;
  let error;
  do {
    try { if (await check()) return; } catch (err) { error = err; }
    await sleep(250);
  } while (Date.now() < end);
  throw Error('Timed out waiting for ' + label, { cause: error });
}
const isPrimary = (node) => sql(node, 'SELECT NOT pg_is_in_recovery()').then(v => v === 't');
const services = (node) => ['game-', 'writer-', 'db-', 'vote-'].map(prefix => prefix + node);
async function synced(leader, replicas) {
  const names = await sql(leader, "SELECT application_name FROM pg_stat_replication WHERE state='streaming' AND sync_state IN ('sync','quorum') AND replay_lsn IS NOT NULL ORDER BY 1");
  return names === [...replicas].sort().join('\n');
}
async function clusterReady(leader, other) {
  const expected = thirdCopy ? [other, 'copy'] : [other];
  await wait(async () => (await isPrimary(leader)) && !(await isPrimary(other)) &&
    await synced(leader, expected), leader + ' with all synchronous replicas');
  await wait(async () => {
    const value = await compose('exec', '-T', 'vote-witness', 'etcdctl', 'get',
      '/service/deep-mine/sync', '--print-value-only');
    const sync = JSON.parse(value);
    return sync.leader === leader && sync.sync_standby?.split(',').includes(other);
  }, 'healthy standby eligible for promotion');
}

let browser;
try {
  console.log(project, thirdCopy ? 'three database copies' : 'two database copies with independent voter');
  await compose('up', '-d', 'vote-fkb1', 'vote-fkb2', 'vote-witness', 'db-fkb1');
  await wait(() => isPrimary('fkb1'), 'initial primary');
  await compose('up', '-d', 'db-fkb2', ...(thirdCopy ? ['db-copy'] : []), 'writer-fkb1', 'writer-fkb2');
  await compose('exec', '-T', 'db-fkb1', '/opt/patroni/bin/patronictl', '-c', '/etc/deep-mine',
    'edit-config', 'deep-mine', '--set', thirdCopy ? 'synchronous_node_count=2' : 'synchronous_mode_strict=false', '--force');
  await clusterReady('fkb1', 'fkb2');
  await sql('fkb1', "CREATE ROLE dm_game LOGIN PASSWORD '" + env.DM_DRILL_GAME +
    "'; GRANT pg_read_all_stats TO dm_game; CREATE DATABASE deepmine OWNER dm_game;");
  await compose('run', '--rm', '--no-deps', 'game-fkb1', 'node', 'scripts/migrate.mjs');
  await compose('up', '-d', 'game-fkb1', 'game-fkb2', 'static', 'ingress');
  const base = 'http://' + await compose('port', 'ingress', '8080');
  await wait(async () => {
    const r = await fetch(base + '/ready');
    return r.ok && r.headers.get('x-deep-mine-origin') === 'fkb2';
  }, 'initial game route to FKB2');
  const account = { email: project + '@example.invalid', password: random(),
    firstName: 'Deep', lastName: 'Mine', nickname: 'DrillMiner' };
  async function api(route) {
    const response = await fetch(base + '/api/' + route, { method: 'POST',
      body: JSON.stringify(account), headers: { 'Content-Type': 'application/json' } });
    const data = await response.json();
    assert.ok(response.ok && data.success, route + ' on the current writer: ' + data.error);
    return data;
  }
  const registration = await api('register');

  // Run the actual game's Connection and its persisted outbox inside one Chromium tab.
  const esbuild = createRequire(new URL('../../client/package.json', import.meta.url))('esbuild');
  const { outputFiles } = await esbuild.build({ bundle: true, write: false, format: 'iife',
    globalName: 'DeepMine', entryPoints: [fileURLToPath(new URL('../../client/src/networking/Connection.ts', import.meta.url))] });
  browser = await chromium.launch({ executablePath: process.env.CHROME_PATH ||
    (process.platform === 'win32' ? 'C:/Program Files/Google/Chrome/Application/chrome.exe' : chromium.executablePath()),
    headless: true, args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader'] });
  const newcomer = await browser.newPage();
  let refusedHandshake = false, joinedOnline = false;
  await newcomer.addInitScript(() => {
    const NativeSocket = WebSocket;
    let first = true;
    window.WebSocket = class extends NativeSocket {
      constructor(url, protocols) {
        super(first ? String(url).replace(/\/ws$/, '/unavailable') : url, protocols);
        first = false;
      }
    };
  });
  newcomer.on('websocket', socket => {
    if (socket.url().endsWith('/unavailable')) socket.on('close', () => { refusedHandshake = true; });
    else socket.on('framereceived', ({ payload }) => { if (JSON.parse(String(payload)).type === 'hello') joinedOnline = true; });
  });
  await newcomer.goto(base, { waitUntil: 'domcontentloaded' });
  await newcomer.locator('#play-btn').click();
  await wait(() => refusedHandshake && joinedOnline, 'first-time visitor entered online game after a failed handshake');
  await newcomer.close();
  console.log('PASS first-time visitor stayed in online flow after the first connection failed');
  const page = await browser.newPage();
  const receipts = new Map(), resumes = [];
  let held;
  await page.exposeFunction('observeGameFrame', (frame, dropped, at) => {
    if (dropped) held = frame;
    else if (frame.type === 'ack') receipts.set(frame.seq, { frame, at });
    if (frame.type === 'hello' && frame.match) resumes.push(frame.match);
  });
  await page.addInitScript(() => {
    window.WebSocket = class extends WebSocket {
      constructor(...args) {
        super(...args);
        this.addEventListener('message', event => {
          const frame = JSON.parse(event.data);
          const dropped = frame.type === 'ack' && frame.seq === window.holdSeq;
          if (dropped) {
            window.holdSeq = null;
            event.stopImmediatePropagation();
          }
          void window.observeGameFrame(frame, dropped, Date.now());
        });
      }
    };
  });
  await page.goto(base + '/drill');
  await page.addScriptTag({ content: outputFiles[0].text });
  await page.evaluate(async (token) => {
    localStorage.setItem('deep_mine_auth', JSON.stringify({ token, timestamp: Date.now() }));
    window.player = new DeepMine.Connection('ws://' + location.host + '/ws');
    await window.player.connect();
  }, registration.token);
  const send = (command) => page.evaluate(cmd => window.player.send(cmd), command);
  await send({ type: 'play_solo' });
  await wait(() => receipts.has(1), 'initial match');
  const match = receipts.get(1).frame.messages.find(m => m.type === 'match_joined');
  assert.ok(match?.playerId && match.matchId);
  // The failover drill needs a cleared shaft for each subsequent committed step.
  await sql('fkb1', `INSERT INTO dm_blocks(room,x,y,hp)
    SELECT room,(state#>>'{position,x}')::integer,depth,0 FROM dm_sessions
    CROSS JOIN generate_series(2,4) depth WHERE room IS NOT NULL`, 'deepmine');
  let seq = 1;
  for (const [dead, survivor, y] of [['fkb2','fkb1',1], ['fkb1','fkb2',2], ['fkb2','fkb1',3]]) {
    await wait(async () => {
      const result = await compose('exec', '-T', 'game-' + dead, 'node', '-e',
        "fetch('http://127.0.0.1:9001/health').then(r=>r.json()).then(r=>console.log(r.connections))");
      return result === '1';
    }, 'browser connected to the machine about to fail');
    const resumesBefore = resumes.length;
    await page.evaluate(n => { window.holdSeq = n; }, ++seq);
    held = undefined;
    await send({ type: 'move', x: match.spawnX, y, seq: 0 });
    await wait(() => held, 'committed move before interruption');
    assert.deepEqual(held.messages, []);
    const prior = await sql(dead, "SELECT revision FROM dm_rooms WHERE id='" + match.matchId + "'", 'deepmine');
    await send({ type: 'request_world_state' });
    const cut = Date.now();
    await compose('kill', '-s', 'SIGKILL', ...services(dead));
    await wait(() => receipts.has(seq + 1), 'browser replay and next command on ' + survivor);
    assert.deepEqual(receipts.get(seq).frame, held);
    const elapsed = receipts.get(++seq).at - cut;
    const resumed = resumes.at(-1);
    assert.ok(resumes.length > resumesBefore);
    assert.equal(resumed.matchId, match.matchId);
    assert.equal(resumed.playerId, match.playerId);
    assert.equal(resumed.spawnY, y);
    const world = receipts.get(seq).frame.messages.find(m => m.type === 'world_state_sync');
    assert.equal(String(world.revision), prior, 'replay did not apply the move twice');
    assert.ok(await isPrimary(survivor));
    assert.equal(await sql(survivor, 'SHOW synchronous_commit'), 'remote_apply');
    if (thirdCopy) assert.ok(await synced(survivor, ['copy']));
    else assert.equal(await sql(survivor, 'SHOW synchronous_standby_names'), '');
    assert.equal((await fetch(base + '/ready')).headers.get('x-deep-mine-origin'), survivor);
    await api('login');
    console.log('PASS loss of ' + dead + ', ' + survivor + ' accepted next command in ' +
      (elapsed / 1000).toFixed(2) + ' s; same account, player, room, position and move receipt');
    await compose('start', ...services(dead));
    await clusterReady(survivor, dead);
  }

  // Keep the old primary and its local vote alive together, isolated from the majority.
  const network = project + '_default';
  const isolate = [];
  for (const service of ['db-fkb1', 'vote-fkb1']) {
    const id = await compose('ps', '-q', service);
    await docker(['network', 'disconnect', network, id]);
    isolate.push({ service, id });
  }
  await wait(() => isPrimary('fkb2'), 'majority elected FKB2 during partition');
  let oldWritable;
  try { oldWritable = await isPrimary('fkb1'); } catch (err) {
    if (!/connection to server.*failed|database system is (starting up|shutting down|in recovery)/is.test(err.stderr ?? '')) throw err;
    oldWritable = false;
  }
  assert.equal(oldWritable, false, 'minority primary fenced');
  await send({ type: 'request_world_state' });
  await wait(() => receipts.has(seq + 1), 'game remained writable on majority');
  assert.ok(receipts.get(++seq).frame.messages.some(m => m.type === 'world_state_sync'));
  for (const { service, id } of isolate) await docker(['network', 'connect', '--alias', service, network, id]);
  await clusterReady('fkb2', 'fkb1');
  console.log('PASS network partition; minority fenced, majority served game, former primary rejoined as synchronous replica');

  if (!thirdCopy) {
    await compose('kill', '-s', 'SIGKILL', ...services('fkb1'));
    await wait(async () => await sql('fkb2', 'SHOW synchronous_standby_names') === '', 'sole up-to-date writer');
    await page.waitForFunction(() => window.player.isConnected);
    await send({ type: 'move', x: match.spawnX, y: 4, seq: 0 });
    await wait(() => receipts.has(seq + 1), 'move confirmed on FKB2 alone');
    assert.deepEqual(receipts.get(++seq).frame.messages, []);
    await compose('kill', '-s', 'SIGKILL', ...services('fkb2'));
    await compose('start', ...services('fkb1'));
    const leader = () => compose('exec', '-T', 'vote-witness', 'etcdctl', 'get', '/service/deep-mine/leader', '--print-value-only');
    await wait(async () => await leader() === '', 'old lease expired');
    // Observe several HA cycles with the witness up and only the stale database present.
    for (let i = 0; i < 3; i++) {
      await sleep(3000);
      assert.equal(await leader(), '');
      assert.equal((await fetch(base + '/ready')).status, 503);
    }
    await compose('start', ...services('fkb2'));
    await clusterReady('fkb2', 'fkb1');
    await send({ type: 'request_world_state' });
    await wait(() => receipts.has(seq + 1), 'game recovered on the authoritative timeline');
    assert.equal(resumes.at(-1).spawnY, 4);
    console.log('PASS stale replica refused promotion; last acknowledged solo write recovered with FKB2');
  }
} catch (err) {
  const logs = await compose('logs', '--tail', '7', 'db-fkb1', 'db-fkb2', 'writer-fkb1', 'game-fkb1', 'vote-fkb1');
  console.error(logs.replaceAll(env.DM_DRILL_ADMIN, '[redacted]').replaceAll(env.DM_DRILL_GAME, '[redacted]'));
  throw err;
} finally {
  try { await browser?.close(); }
  finally { await compose('down', '-v', '--remove-orphans'); }
}
