import { BadRequestException, ConflictException, ForbiddenException, PayloadTooLargeException } from '@nestjs/common';
import { DOCUMENT_BYTES, validateDocument } from '../src/lab/lab-document';
import { LabStateService } from '../src/lab/lab-state.service';

const document = { schemaVersion: 1, days: {}, bests: {}, goals: [], exercises: [], favorites: [], basalFactor: 1, calibrations: [] };
const day = { meals: [], sets: [], challenges: [], history: [], slept: false, inputVersion: 0 };
const ingredient = {id:'35C06224-227C-43D1-B0A6-EA77532ECB39', name:'fixture', unit:'g', base:100, amount:50, sprite:2};
const meal = {...ingredient, date:'2026-12-23T00:00:00Z', source:'manual', ingredients:[]};
const drink = {id:'4CC9E54C-1696-4E42-ACBB-B1449CFB0FA7', date:'2026-12-22T15:00:00Z', kind:'other', ml:1};
const dayDoc = (patch: object) => ({...document, days:{'2026-12-23':{...day, ...patch}}});
const trend = {date:meal.date, targetDay:'2026-12-24', predictedKg:72, weightKg:72, basalKcal:1500,
  version:2, model:'personal-trend-v2', inputVersion:1, complete:false};

describe('Lab state wire contract', () => {
  it.each([{}, {kcal:0}, {carbs:12}, {kcal:100000, carbs:100000}, {ml:10000, kind:'water', kcal:null},
    {kind:'coffee', kcal:0, carbs:0}, {date:'2026-12-23T23:59:59.999+09:00'}])(
    'preserves a drink with independently optional totals: %j', patch => {
      const input = dayDoc({drinks:[{...drink, ...patch}]});
      expect(validateDocument(structuredClone(input))).toEqual(input);
    });
  it.each([{ml:0}, {ml:10001}, {ml:20.5}, {ml:'200'}, {kcal:-1}, {carbs:Infinity}, {kcal:100001},
    {kind:'milk'}, {kind:'water', carbs:1}, {kind:'coffee', kcal:1}, {id:'not-a-uuid'}, {accountId:'other'},
    {date:'2026-12-22T14:59:59Z'}, {date:'2026-12-23T24:00:00+14:00'}, {date:'bad'}, {date:Infinity}])(
    'rejects invalid drink %j', patch => {
      expect(() => validateDocument(dayDoc({drinks:[{...drink, ...patch}]}))).toThrow(BadRequestException);
    });
  it('rejects nonexistent dates even when Date.parse normalizes to the declared day', () => {
    const drinks = [{...drink, date:'2026-02-29T01:00:00Z'}];
    expect(() => validateDocument({...document, days:{'2026-03-01':{...day, drinks}}})).toThrow(BadRequestException);
  });
  it('rejects case-insensitive duplicate drink IDs across days and legacy records', () => {
    const input = dayDoc({drinks:[drink]});
    const repeated = {...drink, id:drink.id.toLowerCase(), date:'2026-12-24T06:00:00Z'};
    expect(() => validateDocument({...input, days:{...input.days, '2026-12-24':{...day, drinks:[repeated]}}}))
      .toThrow(BadRequestException);
    expect(() => validateDocument({...input, favorites:[{...meal, id:drink.id, nutrients:{}}]})).toThrow(BadRequestException);
    expect(() => validateDocument(dayDoc({meals:[{...meal, id:drink.id, nutrients:{}}], drinks:[drink]})))
      .toThrow(BadRequestException);
  });
  it.each([null, {samples:0, personalized:false},
    {samples:1000000, personalized:true, lowerKg:72, upperKg:72, adjustmentKg:-1000000, baselineKg:1000000},
    {samples:7, personalized:true, baselineKg:null, lowerKg:0, upperKg:1500, maeKg:221,
      weeklyMeanKg:81, dailyTrendKg:-10, adjustmentKg:-500, waterMl:0, coffeeMl:null, lateMl:1900,
      waterHour:10.5, coffeeHour:0, carbDeltaG:-70, fastHours:14, overnightHours:8}])('round-trips partial evidence %j', evidence => {
    const input = dayDoc({drinks:null, forecast:{...trend, evidence}});
    expect(validateDocument(structuredClone(input))).toEqual(input);
  });
  it.each([{samples:undefined}, {personalized:null}, {samples:-1}, {samples:0.5}, {personalized:'false'},
    {waterHour:24}, {coffeeHour:-1}, {dailyTrendKg:NaN}, {maeKg:-1}, {coffeeMl:-1}, {waterMl:-1}, {lateMl:-1}, {baselineKg:-1},
    {weeklyMeanKg:-1}, {fastHours:-1}, {overnightHours:-1}, {adjustmentKg:-Infinity},
    {samples:7, lowerKg:72, upperKg:70}, {samples:6, lowerKg:70, upperKg:73}, {samples:7, upperKg:73},
    {samples:7, lowerKg:70, upperKg:null}, {samples:7, lowerKg:73, upperKg:75}, {samples:7, lowerKg:65, upperKg:70},
    {samples:1000001}, {baselineKg:1000001}, {dailyTrendKg:1000001}, {carbDeltaG:-1000001}, {external:{}}])('rejects invalid evidence %j', patch => {
    const forecast = {...trend, evidence:{samples:0, personalized:false, ...patch}};
    expect(() => validateDocument(dayDoc({forecast}))).toThrow(BadRequestException);
  });
  it.each([
    [{sugars:3.5}, {carbs:3.5, sugars:3.5}],
    [{sugars:0, carbs:null}, {carbs:0, sugars:0}],
    [{sugars:3, carbs:3}, {carbs:3, sugars:3}],
    [{sugars:3, carbs:12}, {carbs:12, sugars:3}],
    [{carbs:12}, {carbs:12}],
    [{sugars:null}, {sugars:null}],
  ])('stores meal nutrients %j without double counting or replacing unknowns', (nutrients, expected) => {
    const meals = [{...meal, nutrients}];
    const validated = validateDocument({...document, days:{'2026-12-23':{...day, meals}}});
    expect(validated.days).toEqual({'2026-12-23':{...day, meals:[{...meal, nutrients:expected}]}});
  });
  it.each([{sugars:-1}, {sugars:Infinity}, {sugars:NaN}, {sugars:'3'}, {carbs:0, sugars:1}])(
    'rejects invalid favorite ingredient nutrients %j', nutrients => {
      const favorites = [{...meal, nutrients:{}, ingredients:[{...ingredient, nutrients}]}];
      expect(() => validateDocument({...document, favorites})).toThrow(BadRequestException);
    });
  it('keeps member catalog additions limited to standard exercise IDs', async () => {
    const db = {query:jest.fn().mockResolvedValue({rows:[]})};
    const state = new LabStateService(db as never, {publish:jest.fn()} as never);
    const exercise = (id: string) => ({id, name:id, unit:'reps', kcalPerUnit:1, factor:1, sprite:1});
    const catalog = {...document, exercises:['squat','walk'].map(exercise)};
    db.query.mockResolvedValueOnce({rows:[]}).mockResolvedValueOnce({rows:[{revision:1, document:catalog}]});
    await expect(state.write('new', {revision:0, document:catalog}, 'member')).resolves.toEqual({revision:1, document:catalog});
    const custom = {...catalog, exercises:[...catalog.exercises, exercise('custom')]};
    await expect(state.write('other', {revision:0, document:custom}, 'member')).rejects.toThrow(ForbiddenException);
  });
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
