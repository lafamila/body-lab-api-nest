// Run from the API directory: LAB_TEST_REDIS_PORT=6379 node scripts/test-lab-redis.cjs
// Only PUBLISH and SUBSCRIBE on random test channels. Never uses app configuration.
require('reflect-metadata');
require('ts-node/register/transpile-only');
const assert = require('node:assert/strict');
const net = require('node:net');
const { randomUUID } = require('node:crypto');
const { UnauthorizedException } = require('@nestjs/common');
const { Test } = require('@nestjs/testing');
const Redis = require('ioredis');
const { SyncService } = require('../src/sync/sync.service');
const { SyncController } = require('../src/sync/sync.controller');
const { BodyLabSessionService } = require('../src/auth/body-lab-session.service');
const { BodyLabConfigService } = require('../src/config/config.service');

async function main() {
  const host = '127.0.0.1';
  const port = Number(process.env.LAB_TEST_REDIS_PORT || 6379);
  assert(Number.isInteger(port) && port > 0 && port <= 65535);
  const prefix = 'lab-sync-test:' + randomUUID();
  const session = randomUUID();
  const account = 'fixture-a';
  const sockets = new Set();
  let offline = false;
  const proxy = net.createServer((client) => {
    if (offline) return client.destroy();
    const upstream = net.connect(port, host);
    for (const [socket, peer] of [[client, upstream], [upstream, client]]) {
      sockets.add(socket);
      socket.on('error', () => socket.destroy());
      socket.on('close', () => { sockets.delete(socket); peer.destroy(); });
      socket.pipe(peer);
    }
  });
  await new Promise((resolve, reject) => proxy.once('error', reject).listen(0, host, resolve));
  const direct = { redisUrl: `redis://${host}:${port}`, redisKeyPrefix: prefix };
  const a = new SyncService({ ...direct, redisUrl: `redis://${host}:${proxy.address().port}` });
  const b = new SyncService(direct);
  const other = new SyncService({ ...direct, redisKeyPrefix: prefix + ':other' });
  const probe = new Redis(direct.redisUrl, {
    lazyConnect: true, enableOfflineQueue: false, enableReadyCheck: false, disableClientInfo: true,
    connectTimeout: 1500, commandTimeout: 1500, retryStrategy: () => null,
  });
  const abort = new AbortController();
  const deadline = setTimeout(() => abort.abort(), 12000);
  let app;
  let predictionSub;
  try {
    const module = await Test.createTestingModule({
      controllers: [SyncController],
      providers: [
        { provide: SyncService, useValue: a },
        { provide: BodyLabConfigService, useValue: { sessionCookieName: 'fixture' } },
        { provide: BodyLabSessionService, useValue: { requireSession: async (id) => {
          if (id !== session) throw new UnauthorizedException();
          return { account: { accountId: account } };
        } } },
      ],
    }).compile();
    app = module.createNestApplication({ logger: false });
    await app.listen(0, host);
    const url = await app.getUrl() + '/sync/events?accountId=fixture-b';
    const request = (headers = {}) => fetch(url, { headers, signal: abort.signal });
    assert.equal((await request()).status, 401);
    assert.equal((await request({ 'X-Body-Lab-Session': 'invalid' })).status, 401);
    const res = await request({ 'X-Body-Lab-Session': session });
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type'), /text\/event-stream/);
    assert.match(res.headers.get('cache-control'), /no-cache/);
    assert.equal(res.headers.get('x-accel-buffering'), 'no');
    const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
    let buffer = '';
    async function next(type) {
      while (!buffer.includes('\n\n')) {
        const chunk = await reader.read();
        assert(!chunk.done, 'unexpected EOF');
        buffer += chunk.value;
      }
      const end = buffer.indexOf('\n\n');
      const frame = buffer.slice(0, end);
      buffer = buffer.slice(end + 2);
      assert.equal(frame.match(/^event: (.+)$/m)?.[1], type, frame);
      const data = JSON.parse(frame.match(/^data: (.+)$/m)[1]);
      assert.equal(data.accountHash, a.accountHash(account));
      assert.equal(typeof data.cursor, 'string');
      assert(!('origin' in data));
      return data;
    }
    async function ready() {
      const data = await next('sync-ready');
      assert.equal(data.resource, 'sync');
      assert.equal(data.action, 'updated');
    }
    await ready();
    await probe.connect();
    const channel = prefix + ':sync:' + a.accountHash(account);
    assert.equal(await probe.publish(channel, '{bad json'), 1);
    await probe.publish(channel, JSON.stringify({
      accountHash: a.accountHash('fixture-b'), resource: 'days', action: 'updated', cursor: 'wrong-account',
    }));
    const write = (svc, id, who = account) => svc.publish(who, 'days', 'updated', { id, privateNote: 'omit' });
    await write(b, 'other-account', 'fixture-b');
    await write(other, 'other-prefix');
    await write(a, 'lab-state');
    await write(b, 'meal-photos:fixture-meal');
    assert.equal((await next('sync')).id, 'lab-state');
    const photo = await next('sync');
    assert.equal(photo.id, 'meal-photos:fixture-meal');
    assert(!('privateNote' in photo));

    const configEvents = a.streamPredictionConfig(account);
    const observed = [];
    predictionSub = configEvents.subscribe((event) => observed.push(event));
    await waitUntil(() => observed.length > 0, 3000);
    assert.equal(observed[0].type, 'prediction-config-ready');
    await b.publishPredictionConfig(account, [{ id: 'fixture-config' }]);
    await waitUntil(() => observed.length > 1, 3000);
    assert.equal(observed[1].type, 'prediction-config');
    assert.deepEqual(observed[1].data.items, [{ id: 'fixture-config' }]);
    assert.equal((await next('sync')).resource, 'prediction-config');
    predictionSub.unsubscribe();

    offline = true;
    for (const s of sockets) s.destroy();
    const local = write(a, 'during-outage');
    assert.equal((await next('sync')).id, 'during-outage');
    await local;
    offline = false;
    await ready();
    await write(b, 'after-reconnect');
    assert.equal((await next('sync')).id, 'after-reconnect');
    console.log('PASS: authenticated SSE, scoped Redis, local/remote delivery, prediction config and reconnect');
  } finally {
    clearTimeout(deadline);
    abort.abort();
    probe.disconnect();
    predictionSub?.unsubscribe();
    await Promise.all([a, b, other].map((svc) => svc.onModuleDestroy()));
    app?.getHttpServer()?.closeAllConnections();
    if (app) await app.close();
    for (const s of sockets) s.destroy();
    await new Promise((resolve) => proxy.close(resolve));
  }
}

async function waitUntil(predicate, ms) {
  const deadline = Date.now() + ms;
  while (!predicate()) {
    assert(Date.now() < deadline, 'timed out waiting for Redis subscription');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}
main().catch((error) => { console.error(error); process.exitCode = 1; });
