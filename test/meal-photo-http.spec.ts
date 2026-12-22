import { INestApplication, UnauthorizedException } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { BodyLabSessionService } from '../src/auth/body-lab-session.service';
import { BodyLabConfigService } from '../src/config/config.service';
import { MealPhotoController } from '../src/lab/meal-photo.controller';
import { MealPhotoService } from '../src/lab/meal-photo.service';

describe('meal photo HTTP contract', () => {
  const meal = '22111111-aaaa-4c5f-8222-444444444444', photo = '33111111-bbbb-4c5f-8222-444444444444';
  const url = '/lab/meals/' + meal.toUpperCase() + '/photos';
  const sessions = { requireSession: jest.fn(async (token: string) => {
    if (token !== 'fixture') throw new UnauthorizedException();
    return { account: { accountId: 'fixture-account' } };
  }) };
  const service = { available: jest.fn((f: () => Promise<unknown>) => f()),
    list: jest.fn(() => ({photoIds:[photo]})), get: jest.fn(() => Buffer.from([255,216,255,217])),
    put: jest.fn((_a: string, _m: string, _p: string, read: () => Promise<Buffer>) => read()),
    remove: jest.fn() };
  let app: INestApplication;
  beforeAll(async () => {
    const module = await Test.createTestingModule({ controllers:[MealPhotoController], providers:[
      {provide:MealPhotoService,useValue:service}, {provide:BodyLabSessionService,useValue:sessions},
      {provide:BodyLabConfigService,useValue:{sessionCookieName:'fixture-session'}},
    ]}).compile();
    app = module.createNestApplication();
    await app.init();
  });
  afterAll(async () => { await app?.close(); });

  it('requires an explicit live session before any image handling', async () => {
    for (const [name,value] of [['Cookie','fixture-session=fixture'], ['X-Body-Lab-Session','expired']]) {
      await request(app.getHttpServer()).put(url+'/'+photo).set(name,value)
        .set('Content-Type','image/jpeg').send(Buffer.from('invalid')).expect(401);
    }
    expect(service.put).not.toHaveBeenCalled();
  });

  it('normalizes UUIDs and returns only IDs or private JPEG bytes', async () => {
    const session = {'X-Body-Lab-Session':'fixture'};
    await request(app.getHttpServer()).get(url).set(session).expect(200,{photoIds:[photo]});
    expect(service.list).toHaveBeenCalledWith('fixture-account',meal);
    const response = await request(app.getHttpServer()).get(url+'/'+photo.toUpperCase()).set(session)
      .expect('Content-Type','image/jpeg').expect('Cache-Control',/no-store/).expect(200);
    expect(response.body).toEqual(Buffer.from([255,216,255,217]));
    expect(service.get).toHaveBeenCalledWith('fixture-account',meal,photo);
    await request(app.getHttpServer()).put(url+'/'+photo).set(session)
      .set('Content-Type','image/jpeg').send(Buffer.from('not a jpeg')).expect(400);
    await request(app.getHttpServer()).delete(url+'/'+photo).set(session).expect(204);
    await request(app.getHttpServer()).delete(url+'/invalid').set(session).expect(400);
  });
});
