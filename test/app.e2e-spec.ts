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
        return {rows:[{revision:4, exercises:[], upgrade_required:params![1] ? 'personal-trend-v2' : null}]} as never;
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

  it('blocks a v2 writer even after it downloads and decodes a v3 forecast', async () => {
    const accountId = 'morning-fixture';
    const session = jest.spyOn(app.get(BodyLabSessionService), 'requireSession').mockResolvedValue({
      account:{accountId, permission:'member', claims:{}},
    } as never);
    const day = {meals:[], history:[], sets:[], challenges:[], slept:false, inputVersion:1};
    const forecast = {date:'2026-12-22T17:00:00Z', targetDay:'2026-12-24', version:3, model:'morning-09-v3',
      predictedKg:70, weightKg:70, basalKcal:1500, complete:false, inputVersion:1};
    const oldEvidence = {samples:0, personalized:false};
    const oldDoc = {schemaVersion:1, goals:[], favorites:[], exercises:[], bests:{}, basalFactor:1, calibrations:[],
      days:{'2026-12-23':{...day, forecast:{...forecast, evidence:oldEvidence}}}};
    const document = {...oldDoc, days:{'2026-12-23':{...day, forecast:{...forecast,
      evidence:{...oldEvidence, targetAt:'2026-12-24T00:00:00Z', learningPaused:true}}}}};
    const required = 'personal-trend-v2, morning-09-v3';
    const query = jest.spyOn(app.get(DatabaseService), 'query').mockImplementation(async (sql, params) => {
      expect(params![0]).toBe(accountId);
      if (sql.includes('exercises')) return {rows:[{revision:6, exercises:[], upgrade_required:params![2] ? required : null}]} as never;
      if (sql.startsWith('select')) return {rows:[{revision:6, document}]} as never;
      expect(params).toEqual([accountId, document, 6]);
      return {rows:[{revision:7, document}]} as never;
    });
    const put = (features:string) => request(app.getHttpServer()).put('/lab/state')
      .set('X-Body-Lab-Session', 'test-session').set('X-Body-Lab-Features', features);
    try {
      await request(app.getHttpServer()).get('/lab/state').set('X-Body-Lab-Session', 'test-session')
        .expect(200, {revision:6, document});
      for (const features of ['', 'personal-trend-v2', 'morning-09-v3', 'personal-trend-v2, morning-09-v30']) {
        await put(features).send({revision:6, document:oldDoc}).expect(409)
          .expect(({body}) => expect(body.message).toContain('upgrade required'));
      }
      await put(required).send({revision:6, document:oldDoc}).expect(400);
      await put(required).send({revision:6, document}).expect(200, {revision:7, document});
    } finally {
      query.mockRestore();
      session.mockRestore();
    }
  });

  it('accepts a large Lab body up to the guard while keeping legacy JSON limits', async () => {
    const body = { note: 'x'.repeat(256 * 1024) };
    await request(app.getHttpServer()).put('/lab/state').send(body).expect(401);
    await request(app.getHttpServer()).post('/session/oidc/start').send(body).expect(413);
  });
});
