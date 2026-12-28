import assert from 'node:assert/strict';

// The first two rows have no TNT and can be cleared in one hit with the starter shovel.
export async function clearBlock(send, x, y) {
  const [result] = await send({ type: 'dig', x, y, seq: 0, timestamp: Date.now() });
  assert.equal(result?.type, 'room_player_state');
  if (result.state.position.y === 0) await send({ type: 'descend', checkpoint: null });
}

export async function mineDrop(send, spawnX) {
  const direction = spawnX > 1850 ? -1 : 1;
  for (let i = 1; i <= 100; i++) {
    const x = spawnX + i * direction;
    await clearBlock(send, x, 1);
    assert.deepEqual(await send({ type: 'move', x, y: 1, seq: i }), []);
    const [world] = await send({ type: 'request_world_state' });
    const drop = world.drops.find(d => d.position.x === x && d.position.y === 1);
    if (drop) return drop;
  }
  assert.fail('Missing mined item');
}
