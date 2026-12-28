import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import type { ClientMessage, MatchJoinedMessage, ServerMessage } from '@shared/messages';
import type { PlayerState } from '@shared/types';
import { BASE_INVENTORY_SLOTS, CHUNK_WIDTH } from '@shared/constants';
import { sanitizeDisplayName, sanitizeMatchName, isValidMaxPlayers, isValidCoordinate } from '@shared/validation';
import { EQUIPMENT } from '@shared/equipment';
import { validateToken } from '../gateway/Auth.js';
import { broadcast, transaction, pool, requireSyncReplica } from './database.js';
import { play } from './play.js';

export interface Session {
  id: string;
  account: string | null;
  nickname: string;
  epoch: string;
  room: string | null;
  state: PlayerState | null;
  last_seq: number;
  last_reply: ServerMessage[];
}
export interface Room {
  id: string;
  name: string;
  seed: string;
  capacity: number;
  revision: string;
}
export class SessionDenied extends Error {}
export const error = (code: string, message: string): ServerMessage => ({
  type: 'error',
  code,
  message,
});
const occupied = '(SELECT count(*)::int FROM dm_sessions s WHERE s.room=r.id AND s.expires>now())';

async function joined(db: PoolClient, s: Session, room: Room): Promise<MatchJoinedMessage> {
  const peers = await db.query<Session>(
    'SELECT id,nickname,state FROM dm_sessions WHERE room=$1 AND id<>$2 AND expires>now()',
    [room.id, s.id],
  );
  const state = s.state!;
  return {
    type: 'match_joined',
    matchId: room.id,
    matchName: room.name,
    seed: Number(room.seed),
    playerId: s.id,
    displayName: s.nickname,
    spawnX: state.position.x,
    spawnY: state.position.y,
    state,
    players: peers.rows.map((p) => ({
      playerId: p.id,
      displayName: p.nickname,
      ...p.state!.position,
      gold: p.state!.gold,
      items: p.state!.inventory.filter((v) => v !== null),
    })),
  };
}

export async function openSession(secret: string, token: string | undefined) {
  if (!/^[a-f0-9]{64}$/.test(secret)) throw new SessionDenied('Invalid session credential');
  const credential = createHash('sha256').update(secret).digest('hex');
  const identity = token ? validateToken(token) : null;
  const account = identity?.userId ?? null;
  const epoch = randomUUID();
  return transaction(async (db) => {
    const id = randomUUID();
    const result = await db.query<Session>(
      `INSERT INTO dm_sessions(id,credential,epoch,account,nickname)
      VALUES($1,$2,$3,$4,$5) ON CONFLICT(credential) DO UPDATE SET epoch=excluded.epoch,
      expires=now()+interval '24 hours' WHERE dm_sessions.expires>now()
      AND (dm_sessions.account IS NULL OR dm_sessions.account=excluded.account) RETURNING *`,
      [id, credential, epoch, account, identity?.displayName ?? 'Miner_' + id.slice(0, 4)],
    );
    const s = result.rows[0];
    if (!s) throw new SessionDenied('Session expired or account changed');
    const room =
      s.room && (await db.query<Room>('SELECT * FROM dm_rooms WHERE id=$1 FOR SHARE', [s.room])).rows[0];
    return {
      id: s.id,
      room: s.room,
      epoch,
      seq: s.last_seq,
      match: room ? await joined(db, s, room) : null,
    };
  });
}

async function enter(db: PoolClient, s: Session, msg: ClientMessage): Promise<ServerMessage[]> {
  let room: Room | undefined;
  if (s.room) return [error('ALREADY_JOINED', 'Leave the current match first')];
  if (msg.type === 'join_match' || msg.type === 'join_party') {
    const code = msg.type === 'join_match' ? msg.matchId : msg.roomCode;
    if (typeof code === 'string')
      room = (
        await db.query<Room>('SELECT * FROM dm_rooms WHERE id=$1 FOR UPDATE', [code.toUpperCase()])
      ).rows[0];
    if (!room) return [error('MATCH_NOT_FOUND', 'Match not found')];
  } else if (msg.type === 'join_quick_play') {
    room = (
      await db.query<Room>(`SELECT * FROM dm_rooms r WHERE NOT secret AND ${occupied} BETWEEN 1 AND capacity-1
      ORDER BY ${occupied} DESC, touched DESC LIMIT 1 FOR UPDATE SKIP LOCKED`)
    ).rows[0];
  }
  if (!room) {
    const capacity =
      msg.type === 'play_solo'
        ? 1
        : msg.type === 'create_party' && isValidMaxPlayers(msg.maxPlayers)
          ? msg.maxPlayers!
          : 8;
    const name =
      msg.type === 'create_match'
        ? sanitizeMatchName(msg.matchName) || 'Unnamed Match'
        : msg.type === 'play_solo'
          ? 'Solo_' + s.nickname
          : msg.type === 'create_party'
            ? 'Party_' + s.nickname
            : 'Quick Match';
    const secret = msg.type === 'create_match' && msg.secret === true;
    do {
      room = (
        await db.query<Room>(
          `INSERT INTO dm_rooms(id,name,capacity,seed,secret) VALUES($1,$2,$3,$4,$5)
        ON CONFLICT DO NOTHING RETURNING *`,
          [
            randomBytes(4).toString('hex').toUpperCase(),
            name,
            capacity,
            randomBytes(4).readUInt32BE(),
            secret,
          ],
        )
      ).rows[0];
    } while (!room);
  }
  const count = await db.query(
    'SELECT count(*)::int AS n FROM dm_sessions WHERE room=$1 AND expires>now()',
    [room.id],
  );
  if (count.rows[0].n >= room.capacity) return [error('MATCH_FULL', 'Match is full')];
  s.room = room.id;
  s.state = {
    id: s.id,
    position: { x: Math.floor(Math.random() * CHUNK_WIDTH), y: 1 },
    gold: 0,
    equipment: { shovel: 1, helmet: 1, vest: 1, torch: 1, rope: 1 },
    inventory: Array(BASE_INVENTORY_SLOTS).fill(null),
    maxInventorySlots: BASE_INVENTORY_SLOTS,
    inventoryUpgradeLevel: 0,
    maxDepthReached: 1,
    checkpoints: [],
    isStunned: false,
    stunEndTime: null,
    isOnSurface: false,
    lives: 2,
  };
  await broadcast(db, {
    room: room.id,
    exclude: s.id,
    message: {
      type: 'other_player_joined',
      playerId: s.id,
      displayName: s.nickname,
      ...s.state.position,
    },
  });
  return [await joined(db, s, room)];
}

async function run(db: PoolClient, s: Session, msg: ClientMessage): Promise<ServerMessage[]> {
  switch (msg.type) {
    case 'auth': {
      const identity = typeof msg.token === 'string' && validateToken(msg.token);
      if (!identity || !identity.userId || (s.account && s.account !== identity.userId))
        return [{ type: 'auth_result', success: false }];
      s.account = identity.userId;
      s.nickname = identity.displayName;
      return [{ type: 'auth_result', success: true, userId: s.account, nickname: s.nickname }];
    }
    case 'set_name':
      if (!s.account) s.nickname = sanitizeDisplayName(msg.name) ?? s.nickname;
      return [];
    case 'list_matches': {
      const matches =
        await db.query(`SELECT id AS "matchId",name AS "matchName",capacity AS "maxPlayers",${occupied} AS "playerCount"
        FROM dm_rooms r WHERE NOT secret AND ${occupied} BETWEEN 1 AND capacity-1 ORDER BY touched DESC LIMIT 100`);
      return [{ type: 'match_list', matches: matches.rows }];
    }
    case 'play_solo':
    case 'create_party':
    case 'join_quick_play':
    case 'join_match':
    case 'join_party':
    case 'create_match':
      return enter(db, s, msg);
  }
  if (!s.room || !s.state) return [error('NO_MATCH', 'Join a match first')];
  // The primary grants exactly one writer this room lock until commit or disconnect.
  const room = (await db.query<Room>('SELECT * FROM dm_rooms WHERE id=$1 FOR UPDATE', [s.room])).rows[0];
  if (msg.type === 'leave_match') {
    await broadcast(db, {
      room: s.room,
      exclude: s.id,
      message: { type: 'other_player_left', playerId: s.id },
    });
    s.room = null;
    s.state = null;
    return [];
  }
  return play(db, room, s.nickname, s.state, msg);
}

const helmetDepthLimits = JSON.stringify(Object.fromEntries(
  Object.entries(EQUIPMENT.helmet).map(([tier, definition]) => [tier, definition.stats.maxDepth]),
));

export async function execute(id: string, epoch: string, seq: number, msg: ClientMessage) {
  if (msg.type === 'move' && Number.isSafeInteger(seq) && seq > 0 && seq <= 2147483647 &&
      isValidCoordinate(msg.x, msg.y) && msg.x < CHUNK_WIDTH) {
    const { rows: [move] } = await pool.query<{room: string | null}>(
      // An older schema has an unchecked dm_try_move. Use play() until the
      // migration installs the step predicate and the guarded function together.
      `SELECT CASE WHEN to_regprocedure('dm_can_step(text,jsonb,integer,integer)') IS NOT NULL
        THEN dm_try_move($1,$2,$3,$4,$5,$6,$7,true) END AS room`,
      [id, epoch, seq, msg.x, msg.y, helmetDepthLimits, requireSyncReplica],
    );
    if (move.room) return { room: move.room, replies: [], replayed: false };
  }
  return transaction(async (db) => {
    const s = (
      await db.query<Session>(
        'SELECT * FROM dm_sessions WHERE id=$1 AND epoch=$2 AND expires>now() FOR UPDATE',
        [id, epoch],
      )
    ).rows[0];
    if (!s) throw new SessionDenied('Session replaced or expired');
    if (seq === s.last_seq && seq > 0) return { room: s.room, replies: s.last_reply, replayed: true };
    if (!Number.isSafeInteger(seq) || seq !== s.last_seq + 1) throw new SessionDenied('Out of sequence');
    const previousRoom = s.room;
    const replies = await run(db, s, msg);
    await db.query(
      `UPDATE dm_sessions SET account=$2,nickname=$3,room=$4,state=$5,last_seq=$6,last_reply=$7,
      expires=now()+interval '24 hours' WHERE id=$1`,
      [id, s.account, s.nickname, s.room, s.state, seq, JSON.stringify(replies)],
    );
    if (previousRoom && !s.room) {
      await db.query(
        'DELETE FROM dm_rooms WHERE id=$1 AND NOT EXISTS (SELECT FROM dm_sessions WHERE room=$1)',
        [previousRoom],
      );
    }
    return { room: s.room, replies, replayed: false };
  });
}
