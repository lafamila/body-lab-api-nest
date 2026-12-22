import { createHash, randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { Injectable, Logger, OnModuleDestroy } from '@nestjs/common';
import Redis from 'ioredis';
import { Observable, Subject, takeUntil } from 'rxjs';
import { BodyLabConfigService } from '../config/config.service';

export interface SyncNotification {
  accountHash: string;
  resource: string;
  action: 'created' | 'updated' | 'deleted' | 'imported';
  id?: unknown;
  cursor: string;
  updatedAt?: unknown;
}

export interface ServerSentMessage {
  type?: string;
  data: SyncNotification;
}

export interface PredictionConfigNotification {
  accountHash: string;
  resource: 'prediction-config';
  action: 'updated';
  cursor: string;
  items: unknown[];
}

export interface PredictionConfigServerSentMessage {
  type?: string;
  data: PredictionConfigNotification;
}

const HEARTBEAT_MS = 15_000;

@Injectable()
export class SyncService implements OnModuleDestroy {
  private readonly logger = new Logger(SyncService.name);
  private readonly origin = randomUUID();
  private readonly local = new EventEmitter().setMaxListeners(0);
  private readonly shutdown = new Subject<void>();
  private readonly publisher?: Redis;
  private connecting?: Promise<void>;

  constructor(private readonly config: BodyLabConfigService) {
    if (config.redisUrl) this.publisher = this.redis(config.redisUrl);
  }

  private redis(url: string): Redis {
    const client = new Redis(url, {
      lazyConnect: true,
      connectTimeout: 1500,
      commandTimeout: 1500,
      enableReadyCheck: false,
      disableClientInfo: true,
      enableOfflineQueue: false,
      maxRetriesPerRequest: 0,
      autoResendUnfulfilledCommands: false,
      autoResubscribe: false,
    });
    client.on('error', () => this.logger.debug('Redis sync connection unavailable'));
    return client;
  }

  async publish(accountId: string, resource: string, action: SyncNotification['action'], row: Record<string, unknown>) {
    const updatedAt = row.updatedAt ?? row.updated_at;
    await this.broadcast('sync', {
      accountHash: this.accountHash(accountId), resource, action, id: row.id, updatedAt,
      cursor: updatedAt instanceof Date ? updatedAt.toISOString() : String(updatedAt ?? new Date().toISOString()),
    });
  }

  async publishPredictionConfig(accountId: string, items: unknown[]): Promise<void> {
    const cursor = new Date().toISOString();
    const data = {
      accountHash: this.accountHash(accountId), resource: 'prediction-config' as const,
      action: 'updated' as const, cursor,
    };
    await Promise.all([
      this.broadcast('sync', { ...data, updatedAt: cursor }),
      this.broadcast('prediction-config', { ...data, items }),
    ]);
  }

  private channel(kind: string, hash: string): string {
    return `${this.config.redisKeyPrefix}:${kind}:${hash}`;
  }

  private async broadcast(kind: string, data: SyncNotification | PredictionConfigNotification): Promise<void> {
    const channel = this.channel(kind, data.accountHash);
    this.local.emit(channel, data);
    const redis = this.publisher;
    if (!redis) return;
    try {
      if (redis.status === 'wait') {
        this.connecting = redis.connect().finally(() => { this.connecting = undefined; });
      }
      if (this.connecting) await this.connecting;
      if (redis.status === 'ready') {
        await redis.publish(channel, JSON.stringify({ ...data, origin: this.origin }));
      }
    } catch {
      this.logger.debug('Redis publish unavailable; event delivered locally');
    }
  }

  streamPredictionConfig(accountId: string): Observable<PredictionConfigServerSentMessage> {
    const accountHash = this.accountHash(accountId);
    const ready = (): PredictionConfigNotification => ({
      accountHash, resource: 'prediction-config', action: 'updated',
      cursor: new Date().toISOString(), items: [],
    });
    return this.listen(accountHash, 'prediction-config', ready, (row) =>
      row.resource === 'prediction-config' && row.action === 'updated' && Array.isArray(row.items)
        ? { ...ready(), cursor: row.cursor, items: row.items } : undefined);
  }

  stream(accountId: string): Observable<ServerSentMessage> {
    const accountHash = this.accountHash(accountId);
    const ready = (): SyncNotification => ({
      accountHash, resource: 'sync', action: 'updated', cursor: new Date().toISOString(),
    });
    return this.listen(accountHash, 'sync', ready, (row) => {
      const { accountHash, resource, action, cursor, id, updatedAt } = row;
      if (typeof resource !== 'string' || !['created', 'updated', 'deleted', 'imported'].includes(action)) return;
      if (id != null && typeof id !== 'string' && typeof id !== 'number') return;
      if (updatedAt != null && typeof updatedAt !== 'string' && typeof updatedAt !== 'number') return;
      return { accountHash, resource, action, cursor, id, updatedAt };
    }, () => ({ ...ready(), id: 'heartbeat' }));
  }

  private listen<T extends SyncNotification>(
    hash: string, kind: string, ready: () => T, decode: (row: SyncNotification & { items?: unknown }) => T | undefined,
    heartbeat?: () => T,
  ): Observable<{ type: string; data: T }> {
    return new Observable<{ type: string; data: T }>((subscriber) => {
      const channel = this.channel(kind, hash);
      let lastSent = Date.now();
      const send = (type: string, data: T) => {
        lastSent = Date.now();
        subscriber.next({ type, data });
      };
      const onLocal = (data: T) => send(kind, data);
      this.local.on(channel, onLocal);
      const timer = heartbeat && setInterval(() => {
        if (Date.now() - lastSent >= HEARTBEAT_MS) send('heartbeat', heartbeat());
      }, HEARTBEAT_MS);
      const redis = this.config.redisUrl && this.redis(this.config.redisUrl);
      if (redis) {
        redis.on('message', (source: string, raw: string) => {
          if (source !== channel) return;
          let row;
          try { row = JSON.parse(raw); } catch { return; }
          if (row?.accountHash !== hash || row.origin === this.origin || typeof row.cursor !== 'string') return;
          const data = decode(row);
          if (data) send(kind, data);
        });
        let generation = 0;
        redis.on('close', () => { generation++; });
        redis.on('ready', async () => {
          const current = generation;
          try {
            await redis.subscribe(channel);
            if (current === generation && redis.status === 'ready') send(kind + '-ready', ready());
          } catch {
            if (!subscriber.closed && current === generation && redis.status === 'ready') redis.disconnect(true);
          }
        });
        // ioredis retries failed connections; local listeners remain active throughout.
        void redis.connect().catch(() => {});
      } else {
        send(kind + '-ready', ready());
      }

      return () => {
        this.local.off(channel, onLocal);
        if (timer) clearInterval(timer);
        if (redis) redis.disconnect();
      };
    }).pipe(takeUntil(this.shutdown));
  }

  accountHash(accountId: string): string {
    return createHash('sha256').update(accountId).digest('hex');
  }

  async onModuleDestroy(): Promise<void> {
    this.shutdown.next();
    this.shutdown.complete();
    this.publisher?.disconnect();
  }
}
