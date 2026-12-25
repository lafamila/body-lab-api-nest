import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { AppModule } from '../src/app.module';
import { labRequestParser } from '../src/lab/request-parser';
import { BodyLabSessionService } from '../src/auth/body-lab-session.service';
import { DatabaseService } from '../src/database/database.service';
import { SyncService } from '../src/sync/sync.service';

describe('Health e2e', () => {
  let app: INestApplication;
  const sync = new SyncService({ redisUrl: undefined } as never);

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    }).overrideProvider(SyncService).useValue(sync).compile();

    app = moduleRef.createNestApplication();
    app.use(labRequestParser());
    await app.init();
  });

  it('creates the standard catalog for a member without exposing actor metadata', async () => {
    const accountId = 'member-fixture-id';
    const session = jest.spyOn(app.get(BodyLabSessionService), 'requireSession').mockResolvedValueOnce({
      account: { accountId, permission:'member', claims:{ privateClaim:'fixture' } },
    } as never);
    const document = { schemaVersion:1, goals:[], days:{}, favorites:[], bests:{}, calibrations:[], basalFactor:1,
      exercises:['pushup','knee','assisted','pullup','squat','walk','uphill','stairs'].map(id => ({
        id, name:id, unit:'min', factor:1, kcalPerUnit:1, sprite:1,
      })) };
    const query = jest.spyOn(app.get(DatabaseService), 'query')
      .mockResolvedValueOnce({rows:[]} as never)
      .mockImplementationOnce(async (_sql, params) => ({rows:[{revision:1, document:params![1]}]} as never));
    const received = jest.fn();
    const subscription = sync.stream(accountId).subscribe(received);
    try {
      await request(app.getHttpServer()).put('/lab/state').set('X-Body-Lab-Session', 'member-session-fixture')
        .send({revision:0, document}).expect(200, {revision:1, document});
      expect(session).toHaveBeenCalledWith('member-session-fixture');
      expect(query.mock.calls[1][1]).toEqual([accountId, document]);
      expect(received).toHaveBeenLastCalledWith({type:'sync', data:{
        resource:'days', action:'updated', id:'lab-state', accountHash:sync.accountHash(accountId),
        cursor:expect.any(String), updatedAt:expect.any(String),
      }});
    } finally {
      subscription.unsubscribe();
      session.mockRestore();
      query.mockRestore();
    }
  });

  afterAll(async () => {
    await app.close();
  });

  it('/health returns service status', async () => {
    await request(app.getHttpServer())
      .get('/health')
      .expect(200)
      .expect(({ body }) => {
        expect(body).toMatchObject({
          status: 'ok',
          service: 'body-lab',
          productionBaseUrl: 'https://lab.lafamila.xyz',
        });
      });
  });

  it('rejects missing and unknown sessions on both Lab state routes', async () => {
    for (const method of ['get', 'put'] as const) {
      await request(app.getHttpServer())[method]('/lab/state').expect(401);
      await request(app.getHttpServer())[method]('/lab/state').set('X-Body-Lab-Session', 'unknown-fixture').expect(401);
    }
    await request(app.getHttpServer()).put('/lab/state').set('X-Body-Lab-Features', 'personal-trend-v2').expect(401);
  });

  it('requires an exact feature token for protected state, without granting exercise privileges', async () => {
    const accountId = 'scoped-member';
    const session = jest.spyOn(app.get(BodyLabSessionService), 'requireSession').mockResolvedValue({
      account:{accountId, permission:'member', claims:{}},
    } as never);
    const document = {schemaVersion:1, goals:[], days:{}, favorites:[], exercises:[], bests:{}, basalFactor:1, calibrations:[]};
    const query = jest.spyOn(app.get(DatabaseService), 'query').mockImplementation(async (sql, params) => {
      expect(params![0]).toBe(accountId);
      if (sql.includes('select revision')) {
        return {rows:[{revision:4, exercises:[], upgrade_required:params![1]}]} as never;
      }
      expect(params).toEqual([accountId, document, 4]);
      return {rows:[{revision:5, document}]} as never;
    });
    const put = () => request(app.getHttpServer()).put('/lab/state').set('X-Body-Lab-Session', 'test-session');
    try {
      for (const feature of ['', 'personal-trend-v20']) {
        await put().set('X-Body-Lab-Features', feature).send({revision:4, document}).expect(409)
          .expect(({body}) => expect(body.message).toContain('upgrade required'));
      }
      expect(query).toHaveBeenCalledTimes(2);
      const custom = {id:'custom', name:'Test', unit:'min', factor:1, kcalPerUnit:1, sprite:1};
      await put().set('X-Body-Lab-Features', 'personal-trend-v2')
        .send({revision:4, document:{...document, exercises:[custom]}}).expect(403);
      await put().set('X-Body-Lab-Features', 'other, personal-trend-v2')
        .send({revision:4, document}).expect(200, {revision:5, document});
    } finally {
      session.mockRestore();
      query.mockRestore();
    }
  });

  it('accepts a large Lab body up to the guard while keeping legacy JSON limits', async () => {
    const body = { note: 'x'.repeat(256 * 1024) };
    await request(app.getHttpServer()).put('/lab/state').send(body).expect(401);
    await request(app.getHttpServer()).post('/session/oidc/start').send(body).expect(413);
  });
});
