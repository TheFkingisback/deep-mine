import type { ClientMessage, MatchJoinedMessage, ServerMessage } from '@shared/messages';
import { SessionManager } from './SessionManager';

interface Outbox {
  secret: string;
  confirmed: number;
  commands: ClientMessage[];
}
const key = 'deepmine_room_v1';
function load(): Outbox {
  const saved = sessionStorage.getItem(key);
  if (saved) {
    const value = JSON.parse(saved) as Outbox;
    if (
      /^[a-f0-9]{64}$/.test(value.secret) &&
      Number.isInteger(value.confirmed) &&
      Array.isArray(value.commands)
    )
      return value;
  }
  const secret = Array.from(crypto.getRandomValues(new Uint8Array(32)), (n) =>
    n.toString(16).padStart(2, '0'),
  ).join('');
  return { secret, confirmed: 0, commands: [] };
}

export class Connection {
  private ws: WebSocket | null = null;
  private outbox = load();
  private connected = false;
  private opened = false;
  private automatic = true;
  private attempts = 0;
  private inFlight = false;
  private worldWatermark = 0;
  private worldEvents: (ServerMessage & { revision: number })[] = [];
  private loadingWorld = false;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private deadline: ReturnType<typeof setTimeout> | undefined;
  private heartbeat: ReturnType<typeof setInterval> | undefined;
  resumedMatch: MatchJoinedMessage | null = null;
  onMessage: ((msg: ServerMessage) => void) | null = null;
  onConnect: (() => void) | null = null;
  onDisconnect: (() => void) | null = null;
  onReconnecting: ((attempt: number, max: number) => void) | null = null;
  onReconnectFailed: (() => void) | null = null;
  constructor(private url: string) {
    this.save();
  }
  get isConnected() {
    return this.connected;
  }
  private save() {
    sessionStorage.setItem(key, JSON.stringify(this.outbox));
  }
  static forget() {
    sessionStorage.removeItem(key);
  }

  connect(): Promise<void> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(this.url, 'deep-mine.v1');
      this.ws = ws;
      this.watch();
      ws.onopen = () =>
        ws.send(
          JSON.stringify({
            type: 'hello',
            secret: this.outbox.secret,
            token: new SessionManager().getToken(),
          }),
        );
      ws.onmessage = (e) => {
        if (this.ws !== ws) return;
        const packet = JSON.parse(e.data);
        if (packet.type === 'hello') {
          // The sole in-flight command can have committed before its response was lost.
          // Keep it at the head and ask the primary for its recorded reply.
          if (
            packet.seq !== this.outbox.confirmed &&
            !(this.outbox.commands.length && packet.seq === this.outbox.confirmed + 1)
          ) {
            ws.close(4003, 'Session history mismatch');
            return;
          }
          clearTimeout(this.deadline);
          this.resumedMatch = packet.match;
          this.worldWatermark = 0;
          this.worldEvents = [];
          this.loadingWorld = false;
          const recovering = this.opened;
          this.opened = true;
          this.connected = true;
          this.attempts = 0;
          if (recovering) this.onMessage?.({ type: 'session_resumed', match: packet.match });
          this.onConnect?.();
          resolve();
          this.flush();
          this.heartbeat = setInterval(() => {
            if (!this.inFlight && ws.readyState === WebSocket.OPEN) {
              this.inFlight = true;
              this.watch();
              ws.send(JSON.stringify({ type: 'heartbeat' }));
            }
          }, 25000);
        } else if (packet.type === 'ack' || packet.type === 'heartbeat') {
          clearTimeout(this.deadline);
          if (packet.type === 'ack') {
            if (packet.seq !== this.outbox.confirmed + 1 || !this.outbox.commands.length) {
              ws.close(4003, 'Unexpected confirmation');
              return;
            }
            this.outbox.confirmed = packet.seq;
            this.outbox.commands.shift();
            this.save();
            for (const message of packet.messages as ServerMessage[]) {
              if (message.type === 'match_joined') this.worldWatermark = 0;
              if (message.type === 'world_state_sync') this.worldWatermark = message.revision ?? 0;
              this.onMessage?.(message);
            }
            if (this.loadingWorld) {
              this.loadingWorld = false;
              for (const event of this.worldEvents)
                if (event.revision > this.worldWatermark) this.onMessage?.(event);
              this.worldEvents = [];
            }
          }
          this.inFlight = false;
          this.flush();
        } else {
          const worldEvent = ['block_destroyed', 'block_update', 'drop_removed', 'event'].includes(
            packet.type,
          );
          if (worldEvent && this.loadingWorld) this.worldEvents.push(packet);
          else if (!worldEvent || packet.revision > this.worldWatermark) this.onMessage?.(packet);
        }
      };
      ws.onerror = () => reject(Error('Game connection failed'));
      ws.onclose = (e) => {
        if (this.ws !== ws) return;
        clearInterval(this.heartbeat);
        clearTimeout(this.deadline);
        this.connected = false;
        this.inFlight = false;
        this.onDisconnect?.();
        reject(Error(e.reason || 'Game disconnected'));
        if (!this.automatic) return;
        if (e.code === 4003) {
          Connection.forget();
          this.onReconnectFailed?.();
          return;
        }
        // An active player should retry promptly while the cluster elects a new primary.
        // Back off further during a prolonged outage and stagger reconnecting browsers.
        const attempt = this.attempts++;
        const limit = attempt < 12 ? 3000 : 15000;
        const backoff = Math.min(limit, 500 * 2 ** Math.min(5, attempt));
        const delay = backoff + Math.random() * Math.min(1000, backoff / 2);
        this.onReconnecting?.(this.attempts, Infinity);
        this.timer = setTimeout(() => this.connect().catch(() => {}), delay);
      };
    });
  }
  private watch() {
    clearTimeout(this.deadline);
    this.deadline = setTimeout(() => this.ws?.close(4010, 'Connection timeout'), 15000);
  }
  private flush() {
    if (!this.connected || this.inFlight || !this.outbox.commands.length) return;
    this.inFlight = true;
    this.watch();
    this.loadingWorld = this.outbox.commands[0].type === 'request_world_state';
    this.ws!.send(JSON.stringify({ seq: this.outbox.confirmed + 1, command: this.outbox.commands[0] }));
  }
  send(command: ClientMessage) {
    // A queued movement may be superseded only before it is sent.
    const last = this.outbox.commands.length - 1;
    if (
      command.type === 'move' &&
      last >= (this.inFlight ? 1 : 0) &&
      this.outbox.commands[last]?.type === 'move'
    ) {
      this.outbox.commands[last] = command;
    } else {
      if (!this.connected && (command.type === 'move' || command.type === 'dig')) return;
      this.outbox.commands.push(command);
    }
    this.save();
    this.flush();
  }
  disconnect() {
    this.automatic = false;
    clearTimeout(this.timer);
    clearTimeout(this.deadline);
    clearInterval(this.heartbeat);
    this.connected = false;
    this.ws?.close(1000, 'Client disconnect');
  }
  setAutoReconnect(enabled: boolean) {
    this.automatic = enabled;
  }
}
