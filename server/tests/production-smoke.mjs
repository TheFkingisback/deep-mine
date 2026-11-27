import assert from 'node:assert/strict';
import { once } from 'node:events';
import { randomBytes } from 'node:crypto';
import WebSocket from 'ws';

const origin = 'https://deep-mine.pontes.uk';
const localPort = process.env.DM_SMOKE_LOCAL_PORT;
if (localPort) assert.ok(/^\d{1,5}$/.test(localPort) && Number(localPort) <= 65535);
const canary = process.env.DM_SMOKE_CANARY;
if (canary) assert.match(canary, /^dm-check-[a-f0-9]+\.pontes\.uk$/);
const endpoint = localPort ? `ws://127.0.0.1:${localPort}/ws` : `wss://${canary || 'deep-mine.pontes.uk'}/ws`;
const secret = process.env.DM_SMOKE_SECRET || randomBytes(32).toString('hex');
const mode = process.argv[2] || 'complete';
assert.ok(['start', 'finish', 'complete'].includes(mode));
if (mode !== 'complete') assert.ok(process.env.DM_SMOKE_SECRET);

async function session() {
  const socket = new WebSocket(endpoint, 'deep-mine.v1', { origin, handshakeTimeout: 12000 });
  const frames = [];
  let server;
  socket.on('upgrade', (response) => {
    server = response.headers['x-deep-mine-origin'];
  });
  socket.on('message', (raw) => frames.push(JSON.parse(raw)));
  await once(socket, 'open');
  if (!localPort && !canary && !['fkb1', 'fkb2'].includes(server)) {
    socket.terminate();
    throw new Error(`Unexpected public game origin: ${server ?? 'missing origin header'}`);
  }
  async function next(predicate) {
    const deadline = Date.now() + 15000;
    while (Date.now() < deadline && socket.readyState === WebSocket.OPEN) {
      const index = frames.findIndex(predicate);
      if (index >= 0) return frames.splice(index, 1)[0];
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error('Missing game response');
  }
  socket.send(JSON.stringify({ type: 'hello', secret }));
  const hello = await next((f) => f.type === 'hello');
  async function command(seq, body) {
    socket.send(JSON.stringify({ seq, command: body }));
    const ack = await next((f) => f.type === 'ack' && f.seq === seq);
    assert.ok(!ack.messages.some((m) => m.type === 'error'));
    return ack.messages;
  }
  return { socket, hello, server, command };
}

const timeout = setTimeout(() => {
  process.exit(1);
}, 45000);
let original;
try {
  if (mode !== 'finish') {
    const { socket, hello, server, command } = await session();
    try {
      assert.equal(hello.seq, 0);
      const [room] = await command(1, { type: 'play_solo' });
      assert.ok(room.matchId);
      const move = { type: 'move', x: room.spawnX, y: 1, seq: 0 };
      original = { room, move, receipt: await command(2, move) };
      console.log(JSON.stringify({ started: room.matchId, player: room.playerId, server }));
    } finally {
      socket.terminate();
    }
  }
  if (mode !== 'start') {
    const { socket, hello, server, command } = await session();
    try {
      assert.equal(hello.seq, 2);
      assert.ok(hello.match?.matchId);
      const move = original?.move || { type: 'move', x: hello.match.spawnX, y: 1, seq: 0 };
      const receipt = await command(2, move);
      if (original) {
        assert.equal(hello.match.matchId, original.room.matchId);
        assert.equal(hello.match.playerId, original.room.playerId);
        assert.deepEqual(receipt, original.receipt);
      }
      await command(3, { type: 'request_world_state' });
      await command(4, { type: 'leave_match' });
      console.log(
        JSON.stringify({
          resumed: hello.match.matchId,
          player: hello.match.playerId,
          server,
          replayed: true,
        }),
      );
    } finally {
      socket.terminate();
    }
  }
} finally {
  clearTimeout(timeout);
}
