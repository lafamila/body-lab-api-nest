import { BadRequestException } from '@nestjs/common';
import { ExportImportService } from '../src/export-import/export-import.service';

describe('ExportImportService', () => {
  const transaction = { transaction: (run: (q: unknown) => unknown) => run(jest.fn()) };
  const document = { schemaVersion: 1, goals: [], days: {}, favorites: [], exercises: [], bests: {}, basalFactor: 1, calibrations: [] };
  const state = { read: jest.fn(), restore: jest.fn(), notify: jest.fn() };
  it.each(['personal-trend-v2', 'morning-09-v3'])('exports and imports account-scoped data with %s', async model => {
    jest.clearAllMocks();
    const logs = {
      list: jest.fn(async (resource: string) => [{ clientEventId: `${resource}-1` }]),
      replaceAll: jest.fn(async (_resource: string, _accountId: string, rows: unknown[]) => rows),
    };
    const predictions = {
      list: jest.fn(async () => [{ clientSnapshotId: 'prediction-1' }]),
      replaceAll: jest.fn(async (_accountId: string, rows: unknown[]) => rows),
    };
    const sync = { publish: jest.fn(async () => undefined) };
    const service = new ExportImportService(logs as never, predictions as never, sync as never, state as never, transaction as never);
    state.read.mockResolvedValue({ revision: 0, document: null });

    const exported = await service.export('account-1');
    const imported = await service.import('account-2', exported);

    expect(exported.schemaVersion).toBe(1);
    expect(logs.list).toHaveBeenCalledWith('weights', 'account-1');
    expect(logs.replaceAll).toHaveBeenCalledWith('weights', 'account-2', [{ clientEventId: 'weights-1' }], expect.any(Function));
    expect(state.restore).not.toHaveBeenCalled();
    expect(imported.imported.predictions).toBe(1);
    expect(exported.data['daily-checkins']).toBeUndefined();
    expect(sync.publish).toHaveBeenCalledWith('account-2', 'export-import', 'imported', expect.any(Object));
    const date = '2026-12-22T15:00:00Z';
    const native = {...document, days:{'2026-12-23':{
      meals:[], history:[], sets:[], challenges:[], slept:false, inputVersion:1,
      drinks:[{id:'01df46b0-8d57-4015-87a2-8c389101d126', date, kind:'other', ml:300, carbs:10,
        ...(model === 'morning-09-v3' ? {name:'Barley tea'} : {})}],
      forecast:{date, targetDay:'2026-12-24', predictedKg:70, weightKg:70, basalKcal:1500,
        version:model === 'morning-09-v3' ? 3 : 2, model, inputVersion:1, complete:false,
        evidence:{samples:0, personalized:false, fastHours:12, ...(model === 'morning-09-v3' ? {
          targetAt:'2026-12-24T09:00:00+09:00', learningPaused:true, mealHour:10.25, routineSamples:0,
          otherMl:300, otherHour:0} : {})}},
    }}};
    state.read.mockResolvedValue({ revision: 20, document:native });
    const backup = await service.export('account-1');
    expect(backup).toMatchObject({schemaVersion: 2, data: {labDocument:native}});
    await service.import('account-2', JSON.parse(JSON.stringify(backup)), 'member');
    expect(state.restore).toHaveBeenCalledWith(expect.any(Function), 'account-2', native, 'member');
    expect(state.notify).toHaveBeenCalledWith('account-2');
    if (model === 'morning-09-v3') {
      native.days['2026-12-23'].forecast.complete = true;
      await expect(service.import('account-2', backup)).rejects.toThrow(BadRequestException);
      expect(state.restore).toHaveBeenCalledTimes(1);
    }
  });

  it('normalizes sugar-only favorite and ingredient labels on v2 restore and rejects inconsistent totals', async () => {
    const replaceAll = jest.fn().mockResolvedValue([]);
    const restore = jest.fn();
    const service = new ExportImportService({replaceAll} as never, {replaceAll} as never,
      {publish:jest.fn()} as never, {restore, notify:jest.fn()} as never, transaction as never);
    const item = {id:'35C06224-227C-43D1-B0A6-EA77532ECB39', name:'fixture', unit:'g', base:100, amount:50, sprite:2};
    const backup = (carbs: number | null) => ({schemaVersion:2, data:{
      weights:[], meals:[], drinks:[], 'health-imports':[], 'manual-workouts':[], bathroom:[], predictions:[],
      labDocument:{...document, favorites:[{...item, date:'2026-12-23T00:00:00Z', source:'manual',
        nutrients:{sugars:6}, ingredients:[{...item, nutrients:{carbs, sugars:2}}]}]},
    }});
    await expect(service.import('member', backup(1), 'member')).rejects.toThrow(BadRequestException);
    expect(restore).not.toHaveBeenCalled();
    expect(replaceAll).not.toHaveBeenCalled();
    await service.import('member', backup(null), 'member');
    expect(restore.mock.calls[0][2].favorites[0]).toMatchObject({
      nutrients:{carbs:6, sugars:6}, ingredients:[{nutrients:{carbs:2, sugars:2}}],
    });
  });

  it('rejects import rows that carry account ownership fields', async () => {
    const service = new ExportImportService({} as never, {} as never, {} as never, state as never, transaction as never);

    await expect(
      service.import('account-1', {
        schemaVersion: 1,
        data: { weights: [{ accountId: 'other', measuredAt: '2026-06-10T00:00:00.000Z', valueKg: 72 }] },
      }),
    ).rejects.toThrow(BadRequestException);
  });
});
