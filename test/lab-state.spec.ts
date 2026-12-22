import { BadRequestException, ConflictException, PayloadTooLargeException } from '@nestjs/common';
import { DOCUMENT_BYTES, validateDocument } from '../src/lab/lab-document';
import { LabStateService } from '../src/lab/lab-state.service';

const document = { schemaVersion: 1, days: {}, bests: {}, goals: [], exercises: [], favorites: [], basalFactor: 1, calibrations: [] };
const day = { meals: [], sets: [], challenges: [], history: [], slept: false, inputVersion: 0 };

describe('Lab state wire contract', () => {
  it('preserves ISO timestamps and Swift-omitted or null measurements', () => {
    const date = '2026-12-23T05:06:07.123+09:00';
    const fixture = { ...document, days: { '2026-12-23': {
      ...day, measuredAt: date,
      meals: [{ id: '35C06224-227C-43D1-B0A6-EA77532ECB39', date, name: 'fixture', unit:'g',
        base:100, amount:120, nutrients:{ protein:null }, ingredients:[], sprite:2, source:'manual' }],
      health: { fetchedAt:date, source:'test', workouts:[], steps:0 },
    } } };
    expect(validateDocument(fixture)).toEqual(fixture);
  });
  it('preserves unknown, measured zero and known calories in trend-only forecasts', () => {
    const forecast = {date:'2026-12-23T00:00:00Z', targetDay:'2026-12-24', predictedKg:72, weightKg:72,
      basalKcal:1500, version:1, model:'trend', inputVersion:1, complete:false};
    const fixture = (energy: object) => ({...document, days:{'2026-12-23':{...day, forecast:{...forecast, ...energy}}}});
    for (const energy of [{}, {intakeKcal:null}, {intakeKcal:0, activityKcal:null}, {activityKcal:100}]) {
      expect(validateDocument(fixture(energy))).toEqual(fixture(energy));
    }
    expect(() => validateDocument(fixture({activityKcal:'unknown'}))).toThrow(BadRequestException);
  });
  it('preserves the chosen body-mass sample timestamp independently of fetch time', () => {
    const fetchedAt = '2026-12-23T23:00:00Z';
    const weightMeasuredAt = '2026-12-23T07:15:00Z';
    const fixture = { ...document, days: { '2026-12-23': { ...day, health: {
      source:'test', workouts:[], weightKg:70, fetchedAt, weightMeasuredAt,
    } } } };
    expect(validateDocument(fixture).days).toMatchObject({
      '2026-12-23': { health: { fetchedAt, weightMeasuredAt } },
    });
  });
  it('accepts exactly 4 MiB and refuses one extra byte', () => {
    const exercise = { id: '0000', name: 'w'.repeat(8190), unit: 'min', kcalPerUnit: 1, factor: 1, sprite: 1 };
    const large = { ...document, exercises: [] as typeof exercise[] };
    const cost = JSON.stringify(exercise).length + 1;
    large.exercises = Array.from({length: Math.floor((DOCUMENT_BYTES - 500) / cost)}, () => exercise);
    while (Buffer.byteLength(JSON.stringify(large)) < DOCUMENT_BYTES - 8192) large.exercises.push({...exercise, name:'w'.repeat(500)});
    large.exercises.push({...exercise, name:''});
    large.exercises = large.exercises.map((item, i) => ({...item, id: String(i).padStart(4, '0')}));
    large.exercises.at(-1)!.name = 'w'.repeat(DOCUMENT_BYTES - Buffer.byteLength(JSON.stringify(large)));
    expect(validateDocument(large)).toBe(large);
    large.exercises.at(-1)!.name += 'x';
    expect(() => validateDocument(large)).toThrow(PayloadTooLargeException);
  });

  it.each([{ schemaVersion: 3 }, { profile: [] }, { accountId: 'a' }, { days: { '2026-02-30': day } },
    { days: { '2026-12-23': { ...day, rawHealthKit: [] } } }, { days: { '2026-12-23': { ...day, photoBytes: [] } } },
    { bests: { walk: 0.3 } }])('refuses invalid structure', patch => {
    expect(() => validateDocument({...document, ...patch})).toThrow(BadRequestException);
  });

  it('does not publish failed writes; reads a missing row as revision zero', async () => {
    const db = { query: jest.fn().mockResolvedValue({ rows: [] }) };
    const sync = { publish: jest.fn() };
    const state = new LabStateService(db as never, sync as never);
    await expect(state.read('new')).resolves.toEqual({ revision: 0, document: null });
    await expect(state.write('new', {revision: 2, document})).rejects.toThrow(ConflictException);
    await expect(state.write('new', {revision: -1, document})).rejects.toThrow(BadRequestException);
    expect(sync.publish).not.toHaveBeenCalled();
  });
});
