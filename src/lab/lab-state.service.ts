import { BadRequestException, ConflictException, ForbiddenException, Injectable } from '@nestjs/common';
import { DatabaseService } from '../database/database.service';
import { SyncService } from '../sync/sync.service';
import { isRecord, LabDocument, validateDocument } from './lab-document';

export interface LabState { revision: number; document: LabDocument | null }
const standardExercises = ['pushup', 'knee', 'assisted', 'pullup', 'squat', 'walk', 'uphill', 'stairs'];

@Injectable()
export class LabStateService {
  constructor(private readonly db: DatabaseService, private readonly sync: SyncService) {}

  async read(accountId: string): Promise<LabState> {
    const result = await this.db.query<LabState>(
      'select revision, document from lab_states where account_id = $1', [accountId]);
    return result.rows[0] ?? { revision: 0, document: null };
  }

  async write(accountId: string, input: unknown, permission = '', supportsTrend = false): Promise<LabState> {
    if (!isRecord(input) || Object.keys(input).some(k => !['revision', 'document'].includes(k))
      || typeof input.revision !== 'number' || !Number.isSafeInteger(input.revision)
      || input.revision < 0 || input.revision > 2147483646) {
      throw new BadRequestException('Expected revision and document');
    }
    const document = validateDocument(input.document);
    const saved = await this.save(this.db.query.bind(this.db), accountId, document, permission, input.revision, supportsTrend);
    await this.notify(accountId);
    return saved;
  }

  private async save(query: DatabaseService['query'], accountId: string, document: LabDocument, permission: string,
    expected?: number, supportsTrend = false) {
    const checkFeatures = expected !== undefined && !supportsTrend;
    const current = (await query<{revision: number; exercises: {id: string}[]; upgrade_required: boolean}>(
      `select revision, document->'exercises' as exercises,
         case when $2::boolean then exists (
           select 1 from jsonb_each(document->'days') as d(key, day)
           where jsonb_typeof(day->'drinks') = 'array' or jsonb_typeof(day#>'{forecast,evidence}') = 'object'
         ) else false end as upgrade_required
       from lab_states where account_id = $1`, [accountId, checkFeatures])).rows[0];
    if (current?.upgrade_required) throw new ConflictException('Client upgrade required: personal-trend-v2');
    const revision = current?.revision ?? 0;
    if (expected !== undefined && expected !== revision) throw new ConflictException('Stale Lab revision; fetch current state');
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
    await this.save(query, accountId, document, permission);
  }

  notify(accountId: string) {
    return this.sync.publish(accountId, 'days', 'updated', { id: 'lab-state', updatedAt: new Date().toISOString() });
  }
}
