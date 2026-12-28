import WebSocket from 'ws';
import { randomBytes } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import type { ClientMessage, ServerMessage } from '@shared/messages';

interface LoadTestConfig {
  serverUrl: string;
  totalBots: number;
  rampUpMs: number;
  testDurationMs: number;
  actionsPerSecond: number;
}
export class LoadTest {
  private config: LoadTestConfig;
  private sockets = new Set<WebSocket>();
  private latencies: number[] = [];
  private stopped = false;
  constructor(config: Partial<LoadTestConfig> = {}) {
    this.config = {
      serverUrl: 'ws://localhost:9001/ws',
      totalBots: 4,
      rampUpMs: 1000,
      testDurationMs: 30000,
      actionsPerSecond: 2,
      ...config,
    };
  }
  async run() {
    const start = performance.now();
    try {
      await Promise.all(
        Array.from({ length: this.config.totalBots }, async (_, index) => {
          await sleep((index * this.config.rampUpMs) / this.config.totalBots);
          if (this.stopped) return;
          const ws = new WebSocket(this.config.serverUrl, 'deep-mine.v1', {
            origin: process.env.LOAD_TEST_ORIGIN || 'http://localhost',
          });
          this.sockets.add(ws);
          await new Promise<void>((resolve, reject) => {
            ws.once('open', resolve);
            ws.once('error', reject);
          });
          let seq = 0;
          const exchange = (packet: object, reply: string) =>
            new Promise<{ messages?: ServerMessage[] }>((resolve, reject) => {
              const timer = setTimeout(() => finish(Error('Response timeout')), 12000);
              function finish(err?: Error, frame?: { messages?: ServerMessage[] }) {
                clearTimeout(timer);
                ws.off('message', receive);
                ws.off('close', closed);
                ws.off('error', finish);
                if (err) reject(err);
                else resolve(frame!);
              }
              function closed() {
                finish(Error('Socket closed'));
              }
              function receive(data: WebSocket.RawData) {
                const f = JSON.parse(data.toString());
                if (f.type === reply && (reply !== 'ack' || f.seq === seq)) finish(undefined, f);
              }
              ws.on('message', receive);
              ws.once('error', finish);
              ws.once('close', closed);
              ws.send(JSON.stringify(packet));
            });
          const command = async (message: ClientMessage) => {
            const sent = performance.now();
            const reply = await exchange({ seq: ++seq, command: message }, 'ack');
            const error = reply.messages?.find((m) => m.type === 'error');
            if (error) throw Error(error.message);
            this.latencies.push(performance.now() - sent);
            return reply.messages;
          };
          await exchange({ type: 'hello', secret: randomBytes(32).toString('hex') }, 'hello');
          const match = (await command({ type: 'join_quick_play' }))?.find(m => m.type === 'match_joined');
          if (!match) throw Error('Missing spawn position');
          while (!this.stopped && performance.now() - start < this.config.testDurationMs) {
            await command({ type: 'move', x: match.spawnX, y: match.spawnY, seq });
            await sleep(1000 / this.config.actionsPerSecond);
          }
          if (!this.stopped) await command({ type: 'leave_match' });
        }),
      );
      const sorted = this.latencies.sort((a, b) => a - b);
      const percentile = (p: number) =>
        Math.round(sorted[Math.max(0, Math.ceil(sorted.length * p) - 1)] ?? 0);
      console.log(
        JSON.stringify({
          acknowledged: sorted.length,
          p50Ms: percentile(0.5),
          p95Ms: percentile(0.95),
          p99Ms: percentile(0.99),
        }),
      );
    } finally {
      this.stop();
    }
  }
  stop() {
    this.stopped = true;
    for (const ws of this.sockets) ws.terminate();
  }
}
if (process.argv[1]?.includes('LoadTest')) {
  const test = new LoadTest({
    serverUrl: process.env.LOAD_TEST_URL || 'ws://localhost:9001/ws',
    totalBots: Number(process.argv[2] || 4),
    testDurationMs: Number(process.argv[3] || 30000),
  });
  test.run().catch((err) => {
    console.error(err.message);
    process.exitCode = 1;
  });
}
