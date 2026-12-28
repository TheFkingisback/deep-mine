import { randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import { BlockType, type ChunkData, type ItemType, type PlayerState } from '@shared/types';
import type { BlockDestroyedMessage, ClientMessage, ServerMessage } from '@shared/messages';
import {
  CHUNK_WIDTH,
  CHUNK_HEIGHT,
  TNT_LAUNCH_DISTANCE,
  TNT_CHAIN_EXTRA_LAUNCH,
} from '@shared/constants';
import { generateChunk } from '@shared/world-gen';
import { addItem, removeItem } from '@shared/inventory';
import { getMaxDepth, getMaxCheckpoints, getShovelDamage, getVestBonusSlots } from '@shared/equipment';
import { getItemValue } from '@shared/items';
import { processEquipmentPurchase, processInventoryUpgrade } from '@shared/economy';
import { rollLootDrop, getTntGoldPenalty } from '@shared/layers';
import { getExplosionZone, calculateLaunchPosition } from '@shared/tnt';
import { rollEvent, applyEvent } from '@shared/events';
import {
  isValidCoordinate,
  isValidSellItems,
  isValidEquipmentSlot,
  sanitizeChatMessage,
} from '@shared/validation';
import { broadcast } from './database.js';
import { movement } from '../movement.js';
import type { Room } from './sessions.js';

const terrain = new Map<string, ChunkData>();
function baseBlock(room: Room, x: number, y: number) {
  const cy = Math.floor(y / CHUNK_HEIGHT),
    key = room.seed + '/' + cy;
  let chunk = terrain.get(key);
  if (!chunk) {
    if (terrain.size >= 8) terrain.delete(terrain.keys().next().value!);
    chunk = generateChunk(Number(room.seed), cy);
    terrain.set(key, chunk);
  }
  return chunk.blocks[x][y % CHUNK_HEIGHT];
}

type Drop = NonNullable<BlockDestroyedMessage['drop']>;
async function spawn(db: PoolClient, room: Room, x: number, y: number, item: ItemType): Promise<Drop> {
  const id = randomUUID();
  await db.query('INSERT INTO dm_drops(room,id,x,y,item) VALUES($1,$2,$3,$4,$5)', [
    room.id,
    id,
    x,
    y,
    item,
  ]);
  return { itemId: id, itemType: item, position: { x, y } };
}

async function explode(db: PoolClient, room: Room, state: PlayerState, x: number, y: number) {
  const queue = [{ x, y }],
    seen = new Set<string>();
  let penalty = 0;
  for (let i = 0; i < queue.length; i++) {
    const center = queue[i];
    penalty += getTntGoldPenalty(center.y);
    const zone = getExplosionZone(center).filter((p) => p.x >= 0 && p.x < CHUNK_WIDTH && p.y >= 0);
    const result = await db.query<{ x: number; y: number }>(
      `INSERT INTO dm_blocks(room,x,y,hp)
      SELECT $1,x,y,0 FROM unnest($2::int[],$3::int[]) p(x,y) ON CONFLICT(room,x,y)
      DO UPDATE SET hp=0 WHERE dm_blocks.hp>0 RETURNING x,y`,
      [room.id, zone.map((p) => p.x), zone.map((p) => p.y)],
    );
    for (const p of result.rows) {
      const key = p.x + ',' + p.y;
      if (
        baseBlock(room, p.x, p.y).type === BlockType.TNT &&
        !seen.has(key) &&
        (p.x !== x || p.y !== y)
      ) {
        seen.add(key);
        queue.push(p);
      }
    }
    await db.query(
      'DELETE FROM dm_drops WHERE room=$1 AND (x,y) IN (SELECT * FROM unnest($2::int[],$3::int[]))',
      [room.id, zone.map((p) => p.x), zone.map((p) => p.y)],
    );
  }
  state.gold = Math.max(0, state.gold - penalty);
  state.lives = Math.max(0, state.lives - 1);
  state.position = calculateLaunchPosition(
    state.position,
    TNT_LAUNCH_DISTANCE + (queue.length - 1) * TNT_CHAIN_EXTRA_LAUNCH,
  );
  await broadcast(db, {
    room: room.id,
    message: { type: 'event', eventType: 'blast', affectedPlayer: state.id, data: { x, y } },
  });
}

export async function play(
  db: PoolClient,
  room: Room,
  name: string,
  state: PlayerState,
  msg: ClientMessage,
): Promise<ServerMessage[]> {
  const replies: ServerMessage[] = [];
  const invalid = (message: string): ServerMessage[] => [
    { type: 'error', code: 'INVALID_ACTION', message },
  ];
  const publish = (message: ServerMessage, exclude?: string) =>
    broadcast(db, { room: room.id, message, exclude });
  if (state.lives <= 0 && msg.type !== 'request_world_state' && msg.type !== 'chat')
    return invalid('Game over');
  switch (msg.type) {
    case 'request_world_state': {
      const blocks = await db.query<{ x: number; y: number; hp: number }>(
        'SELECT x,y,hp FROM dm_blocks WHERE room=$1',
        [room.id],
      );
      const drops = await db.query('SELECT id,x,y,item FROM dm_drops WHERE room=$1', [room.id]);
      return [
        {
          type: 'world_state_sync',
          revision: Number(room.revision),
          destroyedBlocks: blocks.rows.filter((b) => b.hp === 0).map(({ x, y }) => ({ x, y })),
          damaged: blocks.rows.filter((b) => b.hp > 0),
          drops: drops.rows.map((d) => ({
            itemId: d.id,
            itemType: d.item,
            position: { x: d.x, y: d.y },
          })),
        },
      ];
    }
    case 'chat': {
      const message = sanitizeChatMessage(msg.message);
      if (message)
        await publish({
          type: 'chat_message',
          playerId: state.id,
          displayName: name,
          message,
          timestamp: Date.now(),
        });
      return [];
    }
    case 'move': {
      const kind = movement(state, msg.x, msg.y);
      if (kind === 'invalid') return invalid('Invalid position');
      if (kind === 'step') {
        const open = await db.query(
          'SELECT 1 FROM dm_blocks WHERE room=$1 AND x=$2 AND y=$3 AND hp=0',
          [room.id, msg.x, msg.y],
        );
        if (!open.rowCount) return invalid('Invalid position');
      }
      state.position = { x: msg.x, y: msg.y };
      state.isOnSurface = msg.y === 0;
      state.maxDepthReached = Math.max(state.maxDepthReached, msg.y);
      await publish(
        {
          type: 'other_player_update',
          playerId: state.id,
          displayName: name,
          ...state.position,
          action: 'walking',
          equipment: state.equipment,
        },
        state.id,
      );
      return [];
    }
    case 'dig': {
      const { x, y } = msg;
      if (
        !isValidCoordinate(x, y) ||
        x >= CHUNK_WIDTH ||
        y > getMaxDepth(state.equipment.helmet) ||
        Math.abs(x - state.position.x) + Math.abs(y - state.position.y) > 1
      )
        return invalid('Block out of reach');
      const base = baseBlock(room, x, y);
      if (base.type === BlockType.EMPTY) return [];
      const result = await db.query(
        `INSERT INTO dm_blocks(room,x,y,hp) VALUES($1,$2,$3,greatest(0,$4::int-$5::int))
        ON CONFLICT(room,x,y) DO UPDATE SET hp=greatest(0,dm_blocks.hp-$5) WHERE dm_blocks.hp>0 RETURNING hp`,
        [
          room.id,
          x,
          y,
          base.hp,
          Math.max(1, getShovelDamage(state.equipment.shovel) - (state.rockSlide?.hardnessBonus ?? 0)),
        ],
      );
      if (!result.rowCount) return [];
      const hp: number = result.rows[0].hp;
      if (hp > 0) {
        await publish({ type: 'block_update', x, y, newHp: hp, destroyed: false, actor: state.id });
        return [];
      }
      if (state.rockSlide && --state.rockSlide.blocksRemaining <= 0) delete state.rockSlide;
      const item = base.type === BlockType.TNT ? null : rollLootDrop(y, Math.random);
      const drop = item ? await spawn(db, room, x, y, item) : null;
      await publish({ type: 'block_destroyed', x, y, actor: state.id, drop });
      if (base.type === BlockType.TNT) await explode(db, room, state, x, y);
      else {
        const event = rollEvent(y, Math.random);
        if (event) {
          const effect = applyEvent(event, state, y, Math.random);
          if (effect.effects.hardnessDuration && effect.effects.hardnessBonus)
            state.rockSlide = {
              blocksRemaining: effect.effects.hardnessDuration,
              hardnessBonus: effect.effects.hardnessBonus,
            };
          if (effect.effects.playerNewY !== undefined) state.position.y = effect.effects.playerNewY;
          for (const bonus of effect.effects.bonusItems ?? [])
            await spawn(db, room, bonus.position.x, bonus.position.y, bonus.itemType);
          await publish({
            type: 'event',
            eventType: event.type,
            affectedPlayer: state.id,
            data: effect,
          });
        }
      }
      break;
    }
    case 'collect_item': {
      if (typeof msg.itemId !== 'string' || !/^[0-9a-f-]{36}$/i.test(msg.itemId))
        return invalid('Invalid drop');
      const found = await db.query('SELECT x,y,item FROM dm_drops WHERE room=$1 AND id::text=$2', [
        room.id,
        msg.itemId,
      ]);
      const drop = found.rows[0];
      if (!drop || Math.abs(drop.x - state.position.x) > 1 || Math.abs(drop.y - state.position.y) > 1) {
        return [
          { type: 'collect_result', success: false, itemId: msg.itemId, error: 'Drop unavailable' },
        ];
      }
      if (!addItem(state.inventory, drop.item, 1).success)
        return [{ type: 'inventory_full', itemType: drop.item }];
      await db.query('DELETE FROM dm_drops WHERE id=$1', [msg.itemId]);
      await publish({ type: 'drop_removed', itemId: msg.itemId });
      replies.push({
        type: 'collect_result',
        success: true,
        itemId: msg.itemId,
        itemType: drop.item,
        quantity: 1,
      });
      break;
    }
    case 'sell': {
      if (!isValidSellItems(msg.items)) return invalid('Invalid sale');
      const itemsSold = [];
      let totalGoldEarned = 0;
      for (const item of msg.items) {
        const quantity = removeItem(state.inventory, item.itemType, item.quantity).removed;
        if (!quantity) continue;
        const unitPrice = getItemValue(item.itemType),
          total = quantity * unitPrice;
        itemsSold.push({ itemType: item.itemType, quantity, unitPrice, total });
        totalGoldEarned += total;
      }
      state.gold += totalGoldEarned;
      replies.push({ type: 'sell_result', itemsSold, totalGoldEarned, newGoldBalance: state.gold });
      break;
    }
    case 'buy_equipment': {
      if (!isValidEquipmentSlot(msg.slot) || msg.tier !== state.equipment[msg.slot] + 1)
        return invalid('Invalid upgrade');
      const purchase = processEquipmentPurchase(state, msg.slot);
      if (!purchase.success) return invalid(purchase.reason ?? 'Purchase failed');
      const old = state.equipment[msg.slot];
      state.gold = purchase.newGold!;
      state.equipment[msg.slot] = purchase.newTier!;
      if (msg.slot === 'vest') {
        const extra = getVestBonusSlots(purchase.newTier!) - getVestBonusSlots(old);
        state.inventory.push(...Array(extra).fill(null));
        state.maxInventorySlots = state.inventory.length;
      }
      break;
    }
    case 'buy_inventory_upgrade': {
      const upgrade = processInventoryUpgrade(state);
      if (!upgrade.success) return invalid(upgrade.reason ?? 'Upgrade failed');
      state.gold = upgrade.newGold!;
      state.inventoryUpgradeLevel = upgrade.newLevel!;
      state.maxInventorySlots = upgrade.newSlots! + getVestBonusSlots(state.equipment.vest);
      while (state.inventory.length < state.maxInventorySlots) state.inventory.push(null);
      break;
    }
    case 'set_checkpoint': {
      if (msg.depth !== state.position.y || state.checkpoints.includes(msg.depth))
        return invalid('Invalid depth');
      if (msg.replace !== undefined && state.checkpoints.includes(msg.replace))
        state.checkpoints.splice(state.checkpoints.indexOf(msg.replace), 1);
      if (state.checkpoints.length >= getMaxCheckpoints(state.equipment.rope))
        return invalid('Checkpoint limit');
      state.checkpoints.push(msg.depth);
      break;
    }
    case 'go_surface':
      state.position.y = 0;
      state.isOnSurface = true;
      break;
    case 'descend':
      if (msg.checkpoint && !state.checkpoints.includes(msg.checkpoint))
        return invalid('Unknown checkpoint');
      state.position.y = msg.checkpoint || 1;
      state.isOnSurface = false;
      break;
    default:
      return invalid('Unsupported command');
  }
  await publish(
    {
      type: 'player_info_update',
      playerId: state.id,
      displayName: name,
      ...state.position,
      gold: state.gold,
      lives: state.lives,
      items: state.inventory.filter((i) => i !== null),
      equipment: state.equipment,
    },
    state.id,
  );
  replies.push({ type: 'room_player_state', state });
  return replies;
}
