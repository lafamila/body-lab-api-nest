import { BadRequestException, ConflictException, ForbiddenException, Injectable } from '@nestjs/common';
import { DatabaseService } from '../database/database.service';
import { SyncService } from '../sync/sync.service';
import { isRecord, LabDocument, MORNING_FORECAST, morningEvidenceKeys, PERSONAL_TREND, validateDocument } from './lab-document';

export interface LabState { revision: number; document: LabDocument | null }
type WriteSnapshot = {revision: number; exercises: {id: string}[]; upgrade_required: string | null};
const standardExercises = ['pushup', 'knee', 'assisted', 'pullup', 'squat', 'walk', 'uphill', 'stairs'];

@Injectable()
export class LabStateService {
  constructor(private readonly db: DatabaseService, private readonly sync: SyncService) {}

  async read(accountId: string): Promise<LabState> {
    const result = await this.db.query<LabState>(
      'select revision, document from lab_states where account_id = $1', [accountId]);
    return result.rows[0] ?? { revision: 0, document: null };
  }

  async write(accountId: string, input: unknown, permission = '', supportsTrend = false, supportsMorning = false): Promise<LabState> {
    if (!isRecord(input) || Object.keys(input).some(k => !['revision', 'document'].includes(k))
      || typeof input.revision !== 'number' || !Number.isSafeInteger(input.revision)
      || input.revision < 0 || input.revision > 2147483646) {
      throw new BadRequestException('Expected revision and document');
    }
    const query = this.db.query.bind(this.db);
    const checkMorning = !supportsTrend || !supportsMorning;
    const current = await this.snapshot(query, accountId, !supportsTrend, checkMorning);
    if (current?.upgrade_required) throw new ConflictException('Client upgrade required: ' + current.upgrade_required);
    if (input.revision !== (current?.revision ?? 0)) throw new ConflictException('Stale Lab revision; fetch current state');
    const document = validateDocument(input.document);
    if (checkMorning && isRecord(document.days) && Object.values(document.days).some(day => {
      if (!isRecord(day)) return false;
      if (Array.isArray(day.drinks) && day.drinks.some(d => typeof d.name === 'string')) return true;
      if (!isRecord(day.forecast)) return false;
      const {model, evidence} = day.forecast;
      return model === MORNING_FORECAST || (isRecord(evidence) && morningEvidenceKeys.some(key => Object.hasOwn(evidence, key)));
    })) throw new ConflictException('Client upgrade required: ' + PERSONAL_TREND + ', ' + MORNING_FORECAST);
    const saved = await this.save(query, accountId, document, permission, current);
    await this.notify(accountId);
    return saved;
  }

  private async snapshot(query: DatabaseService['query'], accountId: string, checkTrend: boolean, checkMorning: boolean) {
    return (await query<WriteSnapshot>(
      `select revision, document->'exercises' as exercises,
         case when $3::boolean and exists (
           select 1 from jsonb_each(document->'days') as d(key, day)
           where day#>>'{forecast,model}' = $4 or (day#>'{forecast,evidence}') ?| $5::text[]
              or day @? '$.drinks[*].name ? (@.type() == "string")'
         ) then '${PERSONAL_TREND}, ${MORNING_FORECAST}'
         when $2::boolean and exists (
           select 1 from jsonb_each(document->'days') as d(key, day)
           where jsonb_typeof(day->'drinks') = 'array' or jsonb_typeof(day#>'{forecast,evidence}') = 'object'
         ) then '${PERSONAL_TREND}' end as upgrade_required
       from lab_states where account_id = $1`, [accountId, checkTrend, checkMorning, MORNING_FORECAST, morningEvidenceKeys])).rows[0];
  }

  private async save(query: DatabaseService['query'], accountId: string, document: LabDocument, permission: string,
    current: WriteSnapshot | undefined) {
    const revision = current?.revision ?? 0;
    if (!['admin', 'superadmin'].includes(permission.toLowerCase())) {
      const allowed = new Set(standardExercises);
      for (const {id} of current?.exercises ?? []) allowed.add(id);
      if (document.exercises.some(({id}) => !allowed.has(id))) {
        throw new ForbiddenException('Adding a custom exercise requires admin permission');
      }
    }
    // Bind authorization to the revision inspected above, including on backup restore.
    const insert = revision === 0;
    const result = await query<LabState>(insert
      ? 'insert into lab_states (account_id, document, revision) values ($1, $2, 1) on conflict (account_id) do nothing returning revision, document'
      : 'update lab_states set document = $2, revision = revision + 1 where account_id = $1 and revision = $3 returning revision, document',
    insert ? [accountId, document] : [accountId, document, revision]).catch((error: unknown) => {
      if (isRecord(error) && error.code === '23514' && error.constraint === 'no_legacy_meal_templates') {
        throw new BadRequestException('This legacy meal preset is retired');
      }
      throw error;
    });
    if (!result.rows.length) throw new ConflictException('Stale Lab revision; fetch current state');
    return result.rows[0];
  }

  async restore(query: DatabaseService['query'], accountId: string, document: LabDocument, permission = '') {
    await this.save(query, accountId, document, permission, await this.snapshot(query, accountId, false, false));
  }

  notify(accountId: string) {
    return this.sync.publish(accountId, 'days', 'updated', { id: 'lab-state', updatedAt: new Date().toISOString() });
  }
}
