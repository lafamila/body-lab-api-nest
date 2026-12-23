import { BadRequestException, PayloadTooLargeException } from '@nestjs/common';
import { isLegacyMealName } from '../prediction-config/retired-meal-keys';

export type LabDocument = Record<string, unknown> & { exercises: {id: string}[] };
export const DOCUMENT_BYTES = 4 * 1024 * 1024;

// A wire schema, not a second prediction engine. Preserve ISO timestamps and
// nullable or omitted measurements; never substitute a measured zero.
const shapes: Record<string, string> = {
  document: 'schemaVersion:int profile?:profile goals:goal[] days:days favorites:meal[] exercises:exercise[] bests:bests basalFactor:num calibrations:calibration[]',
  profile: 'heightCm:num goalKg:num goalDay:dayKey bedtime:text activityMinutes:int restDays:int[] restingKcal?:num',
  goal: 'id:uuid date:date profile:profile',
  nutrition: 'kcal?:num carbs?:num sugars?:num protein?:num fat?:num',
  ingredient: 'id:uuid name:text unit:text base:num amount:num nutrients:nutrition sprite:int',
  meal: 'id:uuid date:date name:text unit:text base:num amount:num nutrients:nutrition ingredients:ingredient[] sprite:int source:text',
  exercise: 'id:text name:text unit:text kcalPerUnit:num factor:num sprite:int',
  set: 'id:uuid exerciseID:text date:date amount:int condition:text notes:text durationMinutes?:num distanceMeters?:num',
  health: 'fetchedAt:date source:text steps?:int distanceMeters?:num strideMeters?:num speedMetersPerSecond?:num activeKcal?:num restingKcal?:num weightKg?:num weightMeasuredAt?:date sleepStart?:date sleepEnd?:date workouts:text[]',
  challenge: 'exerciseID:text condition:text baseline:int best:int',
  quest: 'id:text name:text sprite:int amount:int target:int unit:text',
  forecast: 'date:date targetDay:dayKey predictedKg:num weightKg:num intakeKcal?:num basalKcal:num activityKcal?:num version:int model:text inputVersion:int complete:bool',
  history: 'id:uuid date:date reason:text detail:text quests:quest[] recordIDs:uuid[]',
  day: 'weightKg?:num measuredAt?:date meals:meal[] sets:set[] health?:health slept:bool sleepAt?:date history:history[] challenges:challenge[] targetKg?:num forecast?:forecast inputVersion:int',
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

function check(kind: string, value: unknown): void {
  if (kind.endsWith('[]')) {
    if (!Array.isArray(value)) invalid();
    for (const item of value) check(kind.slice(0, -2), item);
  } else if (kind === 'days' || kind === 'bests') {
    if (!isRecord(value)) invalid();
    for (const [key, item] of Object.entries(value)) {
      if (kind === 'days') check('dayKey', key);
      else {
        check('text', key);
        if (!key || key.length > 512 || ['accountId','account_id','__proto__','constructor','prototype'].includes(key)) invalid();
      }
      check(kind === 'days' ? 'day' : 'int', item);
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
      check(field.kind, value[key]);
    }
    if (kind === 'nutrition' && typeof value.sugars === 'number') {
      if (value.sugars < 0 || (typeof value.carbs === 'number' && value.carbs < value.sugars)) invalid();
      value.carbs ??= value.sugars;
    }
  } else {
    switch (kind) {
      case 'int': if (!Number.isSafeInteger(value)) invalid(); break;
      case 'num': if (!Number.isFinite(value)) invalid(); break;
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
          || !Number.isFinite(Date.parse(value))) invalid();
        break;
      default: invalid();
    }
  }
}

export function validateDocument(value: unknown): LabDocument {
  if (!isRecord(value) || value.schemaVersion !== 1) invalid();
  check('document', value);
  if (Buffer.byteLength(JSON.stringify(value)) > DOCUMENT_BYTES) throw new PayloadTooLargeException();
  const document = value as LabDocument;
  const ids = document.exercises.map(exercise => exercise.id);
  if (ids.some(id => !id.trim()) || new Set(ids).size !== ids.length) invalid();
  return document;
}
