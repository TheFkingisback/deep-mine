import pg from 'pg';
import type { PoolClient } from 'pg';
import type { ServerMessage } from '@shared/messages';

export const requireSyncReplica =
  (process.env.REQUIRE_SYNC_REPLICA ?? (process.env.NODE_ENV === 'production' ? 'true' : 'false')) ===
  'true';
if (process.env.NODE_ENV === 'production' && !process.env.DATABASE_URL)
  throw Error('DATABASE_URL is required');
const options = {
  connectionString: process.env.DATABASE_URL,
  connectionTimeoutMillis: 3000,
  keepAlive: true,
};
export const pool = new pg.Pool({ ...options, max: 16 });
pool.on('error', (err) => console.error('[database]', err.message));

async function writable(db: Pick<PoolClient, 'query'>) {
  const {
    rows: [r],
  } = await db.query('SELECT dm_can_write($1) AS ok', [requireSyncReplica]);
  return r.ok === true;
}

export async function ready() {
  if (!listening) return false;
  return writable(pool);
}

export async function transaction<T>(operation: (db: PoolClient) => Promise<T>): Promise<T> {
  const db = await pool.connect();
  let broken = false;
  // pg also emits a socket error on a checked-out client. The pool handles idle clients.
  const connectionFailed = () => { broken = true; };
  db.on('error', connectionFailed);
  try {
    const durability = requireSyncReplica ? 'remote_apply' : 'on';
    await db.query(`BEGIN; SET LOCAL synchronous_commit='${durability}'; SET LOCAL lock_timeout='4s'; SET LOCAL deepmine.defer_events='on'`);
    if (requireSyncReplica && !(await writable(db))) throw Error('Synchronous primary unavailable');
    const result = await operation(db);
    await db.query('COMMIT');
    return result;
  } catch (err) {
    try {
      await db.query('ROLLBACK');
    } catch {
      broken = true;
    }
    throw err;
  } finally {
    db.release(broken);
    db.off('error', connectionFailed);
  }
}

export interface Broadcast {
  room: string;
  revision?: number;
  exclude?: string;
  message: ServerMessage;
}
export async function broadcast(db: PoolClient, event: Broadcast) {
  await db.query(
    `WITH changed AS (
       UPDATE dm_rooms SET revision=revision+1, touched=now() WHERE id=$1 RETURNING revision
     ) INSERT INTO dm_room_events(room,revision,payload)
       SELECT $1,revision,$2::jsonb || jsonb_build_object('revision',revision) FROM changed`,
    [event.room, JSON.stringify(event)],
  );
}

// Every local commit wakes delivery. The sweep only catches a missed wake: a lost
// advisory-lock race, a lost commit reply or rows left on a promoted primary. Events
// come only from local players, and any origin with players drains every room, so
// an origin without players sweeps rarely.
const ACTIVE_SWEEP_MS = 250;
const IDLE_SWEEP_MS = 10000;
let listening = false;
let stopping = false;
let listener: pg.Client | undefined;
let wakeDelivery: (() => void) | undefined;
export function dispatchEvents() {
  wakeDelivery?.();
}
export function listen(
  deliver: (event: Broadcast) => void,
  onGap: () => void,
  hasPlayers: () => boolean,
) {
  async function connect() {
    if (stopping) return;
    const client = new pg.Client(options);
    listener = client;
    let disconnected = false;
    let flushing = false;
    let timer: NodeJS.Timeout | undefined;
    async function flush() {
      if (flushing || stopping || disconnected) return;
      flushing = true;
      clearTimeout(timer);
      let count = 0;
      try {
        const result = await client.query('SELECT dm_flush_events(NULL,128) AS count');
        count = result.rows[0].count;
      } catch {
        reconnect();
        await client.end().catch(() => {});
      } finally {
        flushing = false;
        if (!stopping && !disconnected) {
          const delay = count === 128 ? 0 : hasPlayers() ? ACTIVE_SWEEP_MS : IDLE_SWEEP_MS;
          timer = setTimeout(flush, delay).unref();
        }
      }
    }
    const reconnect = () => {
      if (listener !== client || disconnected) return;
      disconnected = true;
      clearTimeout(timer);
      wakeDelivery = undefined;
      const hadConnection = listening;
      listening = false;
      if (hadConnection) onGap();
      if (!stopping) setTimeout(connect, 1000).unref();
    };
    client.on('error', reconnect);
    client.once('end', reconnect);
    client.on('notification', (n) => {
      if (n.payload) deliver(JSON.parse(n.payload));
    });
    try {
      await client.connect();
      // Only the delivery cursor uses local commit. The game transaction already
      // replicated the event and its receipt. A failover can replay delivery.
      await client.query("SET synchronous_commit='local'");
      await client.query('LISTEN dm_events_v1');
      listening = true;
      wakeDelivery = () => void flush();
      void flush();
    } catch {
      reconnect();
      await client.end().catch(() => {});
    }
  }
  void connect();
}
export function stopListening() {
  stopping = true;
  return listener?.end();
}
