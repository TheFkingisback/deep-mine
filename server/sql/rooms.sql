CREATE TABLE IF NOT EXISTS dm_rooms (
  id text PRIMARY KEY, name text NOT NULL, seed bigint NOT NULL,
  capacity smallint NOT NULL CHECK (capacity BETWEEN 1 AND 16),
  secret boolean NOT NULL, touched timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE dm_rooms ADD COLUMN IF NOT EXISTS revision bigint NOT NULL DEFAULT 0;
CREATE TABLE IF NOT EXISTS dm_sessions (
  id uuid PRIMARY KEY, credential text UNIQUE NOT NULL, account text,
  epoch uuid NOT NULL, nickname text NOT NULL, room text REFERENCES dm_rooms(id),
  state jsonb, last_seq integer NOT NULL DEFAULT 0, last_reply jsonb NOT NULL DEFAULT '[]',
  expires timestamptz NOT NULL DEFAULT now() + interval '24 hours'
);
CREATE INDEX IF NOT EXISTS dm_sessions_room ON dm_sessions(room, expires);
CREATE INDEX IF NOT EXISTS dm_sessions_expiry ON dm_sessions(expires);
CREATE TABLE IF NOT EXISTS dm_blocks (
  room text REFERENCES dm_rooms(id) ON DELETE CASCADE, x integer, y integer,
  hp integer NOT NULL, PRIMARY KEY(room,x,y)
);
CREATE TABLE IF NOT EXISTS dm_drops (
  room text REFERENCES dm_rooms(id) ON DELETE CASCADE, id uuid PRIMARY KEY,
  x integer NOT NULL, y integer NOT NULL, item text NOT NULL
);
CREATE INDEX IF NOT EXISTS dm_drops_room ON dm_drops(room);

CREATE TABLE IF NOT EXISTS dm_room_events (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  room text NOT NULL, revision bigint NOT NULL,
  payload jsonb NOT NULL CHECK (octet_length(payload::text)<8000),
  UNIQUE(room,revision)
);
-- Keep existing deployments' restricted game roles when adding the delivery table.
DO $$ DECLARE runtime_role text; BEGIN
  FOR runtime_role IN SELECT grantee FROM information_schema.role_table_grants
    WHERE table_schema='public' AND table_name='dm_rooms' AND privilege_type IN ('INSERT','DELETE','SELECT')
      AND grantee NOT IN (current_user,'PUBLIC') GROUP BY grantee HAVING count(DISTINCT privilege_type)=3
  LOOP
    EXECUTE format('GRANT SELECT,INSERT,DELETE ON public.dm_room_events TO %I',runtime_role);
  END LOOP;
END $$;

CREATE OR REPLACE FUNCTION dm_flush_events(target_room text, batch_size int) RETURNS integer
LANGUAGE plpgsql AS $$
DECLARE
  event_row record;
  sent int := 0;
BEGIN
  IF target_room IS NULL THEN
    IF NOT pg_try_advisory_xact_lock(124556,2) THEN RETURN 0; END IF;
  ELSE
    PERFORM pg_advisory_xact_lock(124556,2);
  END IF;
  FOR event_row IN SELECT id,payload FROM dm_room_events
      WHERE target_room IS NULL OR room=target_room ORDER BY id LIMIT batch_size LOOP
    PERFORM pg_notify('dm_events_v1',event_row.payload::text);
    DELETE FROM dm_room_events WHERE id=event_row.id;
    sent := sent+1;
  END LOOP;
  RETURN sent;
END $$;

-- Earlier v1 binaries notify inside their write transaction. Publish older queued
-- revisions first if such a binary takes over a room during a rolling rollback.
CREATE OR REPLACE FUNCTION dm_flush_before_legacy_event() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF current_setting('deepmine.defer_events',true) IS DISTINCT FROM 'on'
     AND EXISTS (SELECT FROM dm_room_events WHERE room=OLD.id) THEN
    PERFORM dm_flush_events(OLD.id,NULL);
  END IF;
  RETURN NEW;
END $$;
CREATE OR REPLACE TRIGGER dm_legacy_event_order BEFORE UPDATE OF revision ON dm_rooms
FOR EACH ROW EXECUTE FUNCTION dm_flush_before_legacy_event();

CREATE OR REPLACE FUNCTION dm_can_write(require_replica boolean) RETURNS boolean
LANGUAGE sql AS $$
  SELECT NOT pg_is_in_recovery()
    AND current_setting('transaction_read_only') = 'off'
    AND to_regclass('dm_sessions') IS NOT NULL AND to_regclass('"User"') IS NOT NULL
    -- Patroni removes ineligible promotion candidates before releasing synchronous commits.
    -- A legacy primary with no configured standby must still refuse writes.
    AND (NOT require_replica OR
      (current_setting('deepmine.patroni_managed', true) IS NOT DISTINCT FROM 'on'
       AND current_setting('synchronous_standby_names') = '') OR
      (current_setting('synchronous_standby_names') <> '' AND EXISTS (
      SELECT FROM pg_stat_replication WHERE state='streaming' AND sync_state IN ('sync','quorum')
        AND replay_lsn IS NOT NULL AND pg_wal_lsn_diff(pg_current_wal_lsn(),replay_lsn) <= 16777216
    )))
$$;

-- Generated terrain is solid. Only a destroyed block in this room can be entered.
-- Clients may also report their current position (including the initial spawn).
CREATE OR REPLACE FUNCTION dm_can_step(target_room text, origin jsonb, new_x integer, new_y integer)
RETURNS boolean LANGUAGE sql STABLE STRICT AS $$
  SELECT CASE abs(new_x-(origin->>'x')::integer) + abs(new_y-(origin->>'y')::integer)
    WHEN 0 THEN true
    WHEN 1 THEN EXISTS (SELECT FROM dm_blocks WHERE room=target_room AND x=new_x AND y=new_y AND hp=0)
    ELSE false
  END
$$;

-- A normal move, its delivery receipt and room notification commit in one round trip.
-- A null result sends exceptional cases through the ordinary command/replay handler.
CREATE OR REPLACE FUNCTION dm_try_move(
  player uuid, generation uuid, next_seq integer, new_x integer, new_y integer,
  depth_limits jsonb, require_replica boolean, defer_events boolean
) RETURNS text LANGUAGE plpgsql AS $$
DECLARE
  session_row dm_sessions%ROWTYPE;
  room_revision bigint;
  capacity_limit int;
  event_payload jsonb;
  position jsonb := jsonb_build_object('x',new_x,'y',new_y);
  depth_limit integer;
BEGIN
  PERFORM set_config('synchronous_commit', CASE WHEN require_replica THEN 'remote_apply' ELSE 'on' END, true);
  PERFORM set_config('lock_timeout','4s',true);
  PERFORM set_config('deepmine.defer_events',CASE WHEN defer_events THEN 'on' ELSE 'off' END,true);
  IF require_replica AND NOT dm_can_write(true) THEN
    RAISE EXCEPTION 'Synchronous primary unavailable';
  END IF;
  SELECT * INTO session_row FROM dm_sessions WHERE id=player AND epoch=generation
    AND expires>now() AND last_seq=next_seq-1 AND room IS NOT NULL FOR UPDATE;
  IF NOT FOUND OR session_row.state IS NULL THEN RETURN NULL; END IF;
  depth_limit := (depth_limits->>(session_row.state#>>'{equipment,helmet}'))::integer;
  IF (session_row.state->>'lives')::integer <= 0 OR depth_limit IS NULL OR new_y>depth_limit
     OR new_x NOT BETWEEN 0 AND 1999 OR new_y NOT BETWEEN 0 AND 10000
     OR dm_can_step(session_row.room,session_row.state->'position',new_x,new_y) IS NOT TRUE THEN
    RETURN NULL;
  END IF;
  UPDATE dm_rooms SET revision=revision+1,touched=now() WHERE id=session_row.room
    RETURNING revision,capacity INTO STRICT room_revision,capacity_limit;
  UPDATE dm_sessions SET state=session_row.state || jsonb_build_object(
      'position',position,'isOnSurface',new_y=0,
      'maxDepthReached',greatest((session_row.state->>'maxDepthReached')::integer,new_y)),
    last_seq=next_seq,last_reply='[]'::jsonb,expires=now()+interval '24 hours' WHERE id=player;
  IF capacity_limit>1 THEN
    event_payload := jsonb_build_object('room',session_row.room,'revision',room_revision,'exclude',player,
      'message',position || jsonb_build_object('type','other_player_update','playerId',player,
        'displayName',session_row.nickname,'action','walking','equipment',session_row.state->'equipment'));
    IF defer_events THEN
      INSERT INTO dm_room_events(room,revision,payload) VALUES(session_row.room,room_revision,event_payload);
    ELSE
      PERFORM pg_notify('dm_events_v1',event_payload::text);
    END IF;
  END IF;
  RETURN session_row.room;
END;
$$;

CREATE OR REPLACE FUNCTION dm_try_move(
  player uuid, generation uuid, next_seq integer, new_x integer, new_y integer,
  depth_limits jsonb, require_replica boolean
) RETURNS text LANGUAGE sql AS $$
  SELECT dm_try_move($1,$2,$3,$4,$5,$6,$7,false)
$$;
