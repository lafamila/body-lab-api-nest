import { BadRequestException, PayloadTooLargeException } from '@nestjs/common';
import { isLegacyMealName } from '../prediction-config/retired-meal-keys';

export type LabDocument = Record<string, unknown> & { exercises: {id: string}[] };
export const DOCUMENT_BYTES = 4 * 1024 * 1024;
export const PERSONAL_TREND = 'personal-trend-v2';
export const MORNING_FORECAST = 'morning-09-v3';
const morningEvidence = {
  targetAt:'date', learningPaused:'bool', trainingCount:'count', routineKcal:'magnitude', routineSamples:'count',
  mealHour:'hour', carbsG:'magnitude', proteinG:'magnitude', fatG:'magnitude', sugarsG:'magnitude',
  estimatedMeals:'count', exerciseKcal:'magnitude', otherMl:'magnitude', otherHour:'hour',
};
export const morningEvidenceKeys = Object.keys(morningEvidence);
const EVIDENCE_LIMIT = 1_000_000;
const seoulDay = new Intl.DateTimeFormat('sv-SE', {
  timeZone: 'Asia/Seoul', year: 'numeric', month: '2-digit', day: '2-digit',
});

// A wire schema, not a second prediction engine. Preserve ISO timestamps and
// nullable or omitted measurements; never substitute a measured zero.
const shapes: Record<string, string> = {
  document: 'schemaVersion:int profile?:profile goals:goal[] days:days favorites:meal[] exercises:exercise[] bests:bests basalFactor:num calibrations:calibration[]',
  profile: 'heightCm:num goalKg:num goalDay:dayKey bedtime:text activityMinutes:int restDays:int[] restingKcal?:num',
  goal: 'id:uuid date:date profile:profile',
  nutrition: 'kcal?:num carbs?:num sugars?:num protein?:num fat?:num',
  drink: 'id:uuid date:date kind:drinkKind ml:ml kcal?:drinkNutrient carbs?:drinkNutrient name?:text',
  ingredient: 'id:uuid name:text unit:text base:num amount:num nutrients:nutrition sprite:int',
  meal: 'id:uuid date:date name:text unit:text base:num amount:num nutrients:nutrition ingredients:ingredient[] sprite:int source:text',
  exercise: 'id:text name:text unit:text kcalPerUnit:num factor:num sprite:int',
  set: 'id:uuid exerciseID:text date:date amount:int condition:text notes:text durationMinutes?:num distanceMeters?:num',
  health: 'fetchedAt:date source:text steps?:int distanceMeters?:num strideMeters?:num speedMetersPerSecond?:num activeKcal?:num restingKcal?:num weightKg?:num weightMeasuredAt?:date sleepStart?:date sleepEnd?:date workouts:text[]',
  challenge: 'exerciseID:text condition:text baseline:int best:int',
  quest: 'id:text name:text sprite:int amount:int target:int unit:text',
  evidence: 'baselineKg?:magnitude lowerKg?:magnitude upperKg?:magnitude maeKg?:magnitude weeklyMeanKg?:magnitude dailyTrendKg?:signed adjustmentKg?:signed waterMl?:magnitude coffeeMl?:magnitude lateMl?:magnitude waterHour?:hour coffeeHour?:hour carbDeltaG?:signed fastHours?:magnitude overnightHours?:magnitude samples:count personalized:bool '
    + Object.entries(morningEvidence).map(([key, kind]) => `${key}?:${kind}`).join(' '),
  forecast: 'date:date targetDay:dayKey predictedKg:num weightKg:num intakeKcal?:num basalKcal:num activityKcal?:num version:int model:text inputVersion:int complete:bool evidence?:evidence',
  history: 'id:uuid date:date reason:text detail:text quests:quest[] recordIDs:uuid[]',
  day: 'weightKg?:num measuredAt?:date meals:meal[] drinks?:drink[] sets:set[] health?:health slept:bool sleepAt?:date history:history[] challenges:challenge[] targetKg?:num forecast?:forecast inputVersion:int',
  calibration: 'id:uuid date:date priorFactor:num factor:num reason:text meanError?:num samples:int',
};

const fields = new Map(Object.entries(shapes).map(([type, shape]) => [type,
  new Map(shape.split(' ').map(spec => {
    const [name, kind] = spec.split(':');
    return [name.replace(/\?$/, ''), { kind, optional: name.endsWith('?') }];
  })),
]));

export function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function invalid(): never { throw new BadRequestException('Invalid or unsupported Lab document'); }

type DocumentIds = { records: Set<string>; drinks: Set<string> };

function check(kind: string, value: unknown, ids: DocumentIds): void {
  if (kind.endsWith('[]')) {
    if (!Array.isArray(value)) invalid();
    for (const item of value) check(kind.slice(0, -2), item, ids);
  } else if (kind === 'days' || kind === 'bests') {
    if (!isRecord(value)) invalid();
    for (const [key, item] of Object.entries(value)) {
      if (kind === 'days') check('dayKey', key, ids);
      else {
        check('text', key, ids);
        if (!key || key.length > 512 || ['accountId','account_id','__proto__','constructor','prototype'].includes(key)) invalid();
      }
      check(kind === 'days' ? 'day' : 'int', item, ids);
      if (kind === 'days' && isRecord(item)) {
        if (Array.isArray(item.drinks)) {
          for (const drink of item.drinks) {
            if (seoulDay.format(new Date(drink.date)) !== key) invalid();
          }
        }
        const f = item.forecast;
        if (isRecord(f) && f.model === MORNING_FORECAST) {
          const e = f.evidence;
          // 09:00 KST is midnight UTC on the same target date.
          const target = Date.parse(key) + 86_400_000;
          if (seoulDay.format(new Date(f.date as string)) !== key || Date.parse(f.targetDay as string) !== target
            || !isRecord(e) || typeof e.targetAt !== 'string' || Date.parse(e.targetAt) !== target
            || /\.\d*[1-9]/.test(e.targetAt) || typeof e.learningPaused !== 'boolean') invalid();
        }
      }
    }
  } else if (fields.has(kind)) {
    if (!isRecord(value)) invalid();
    if (kind === 'meal' && value.source === 'legacy' && isLegacyMealName(value.name)) {
      throw new BadRequestException('This legacy meal preset is retired');
    }
    const shape = fields.get(kind)!;
    if (Object.keys(value).some(key => !shape.has(key))) invalid();
    for (const [key, field] of shape) {
      if (field.optional && value[key] == null) continue;
      check(field.kind, value[key], ids);
    }
    // Legacy records can share IDs (e.g. favorite copies); only new drink IDs must be globally fresh.
    if (typeof value.id === 'string') {
      const id = value.id.toLowerCase();
      if (ids.drinks.has(id) || (kind === 'drink' && ids.records.has(id))) invalid();
      ids.records.add(id);
      if (kind === 'drink') ids.drinks.add(id);
    }
    if (kind === 'drink' && value.kind !== 'other'
      && [value.kcal, value.carbs].some(n => n != null && n !== 0)) invalid();
    if (kind === 'drink' && typeof value.name === 'string') {
      const name = value.name;
      if (value.kind !== 'other' || !name || name !== name.trim() || /\p{Cc}/u.test(name)
        || [...name].length > 80) invalid();
    }
    if (kind === 'forecast' && isRecord(value.evidence)) {
      const { lowerKg, upperKg, samples, learningPaused, personalized } = value.evidence;
      if ((value.model !== PERSONAL_TREND && value.model !== MORNING_FORECAST)
        || (lowerKg == null) !== (upperKg == null) || (learningPaused && (value.complete || personalized))) invalid();
      if (typeof lowerKg === 'number' && typeof upperKg === 'number') {
        const predicted = value.predictedKg as number;
        if ((samples as number) < 7 || predicted < lowerKg || predicted > upperKg) invalid();
      }
    }
    if (kind === 'nutrition' && typeof value.sugars === 'number') {
      if (value.sugars < 0 || (typeof value.carbs === 'number' && value.carbs < value.sugars)) invalid();
      value.carbs ??= value.sugars;
    }
  } else {
    switch (kind) {
      case 'int': if (!Number.isSafeInteger(value)) invalid(); break;
      case 'num': if (!Number.isFinite(value)) invalid(); break;
      case 'hour': if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value >= 24) invalid(); break;
      case 'signed': case 'magnitude': case 'count':
        if (typeof value !== 'number' || !Number.isFinite(value) || Math.abs(value) > EVIDENCE_LIMIT
          || (kind !== 'signed' && value < 0) || (kind === 'count' && !Number.isInteger(value))) invalid();
        break;
      case 'ml': if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > 10000) invalid(); break;
      case 'drinkNutrient':
        if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 100000) invalid();
        break;
      case 'drinkKind': if (value !== 'water' && value !== 'coffee' && value !== 'other') invalid(); break;
      case 'bool': if (typeof value !== 'boolean') invalid(); break;
      case 'uuid':
        if (typeof value !== 'string' || !/^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i.test(value)) invalid();
        break;
      case 'text':
        if (typeof value !== 'string' || value.length > 8192 || /[\u0000\uD800-\uDFFF]/u.test(value) || /^data:/i.test(value)) invalid();
        break;
      case 'dayKey':
        if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)
          || !Number.isFinite(Date.parse(value)) || new Date(value).toISOString().slice(0,10) !== value) invalid();
        break;
      case 'date':
        if (typeof value !== 'string' || value.length > 64 || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/i.test(value)
          || Number(value.slice(11, 13)) > 23 || !Number.isFinite(Date.parse(value))) invalid();
        // Date.parse accepts impossible dates such as February 30 by rolling into March.
        check('dayKey', value.slice(0, 10), ids);
        break;
      default: invalid();
    }
  }
}

export function validateDocument(value: unknown): LabDocument {
  if (!isRecord(value) || value.schemaVersion !== 1) invalid();
  check('document', value, {records: new Set(), drinks: new Set()});
  if (Buffer.byteLength(JSON.stringify(value)) > DOCUMENT_BYTES) throw new PayloadTooLargeException();
  const document = value as LabDocument;
  const ids = document.exercises.map(exercise => exercise.id);
  if (ids.some(id => !id.trim()) || new Set(ids).size !== ids.length) invalid();
  return document;
}
