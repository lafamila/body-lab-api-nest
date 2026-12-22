import { ConflictException, HttpException, Injectable, NotFoundException, OnModuleDestroy,
  OnModuleInit, ServiceUnavailableException } from '@nestjs/common';
import { createHash, randomUUID } from 'node:crypto';
import { DatabaseService } from '../database/database.service';
import { SyncService } from '../sync/sync.service';
import { LabPhotoStorage } from './photo-storage';

type Query = DatabaseService['query'];
type Photo = { status: string; digest: string; object_key: string };
const scope = 'account_id=$1 and meal_id=$2 and photo_id=$3';
const unavailable = () => new ServiceUnavailableException('Meal photo storage unavailable');

@Injectable()
export class MealPhotoService implements OnModuleInit, OnModuleDestroy {
  private timer?: NodeJS.Timeout;
  private cleaning = false;
  constructor(private readonly db: DatabaseService, private readonly storage: LabPhotoStorage,
    private readonly sync: SyncService) {}

  onModuleInit() {
    if (this.storage.enabled) {
      this.timer = setInterval(() => { void this.cleanup().catch(() => {}); }, 30_000);
      this.timer.unref();
    }
  }
  onModuleDestroy() { clearInterval(this.timer); }

  async available<T>(work: () => Promise<T>) {
    if (!this.storage.enabled) throw unavailable();
    try { return await work(); }
    catch (e) {
      if (e instanceof HttpException) throw e;
      throw unavailable();
    }
  }

  private forMeal<T>(account: string, meal: string, work: (q: Query) => Promise<T>) {
    return this.db.transaction(async q => {
      await q("set local lock_timeout='3s'");
      // Serialize reservations with state CAS/restore and other reservations.
      const found = await q(`select 1 from lab_states where account_id=$1
        and $2::uuid in (select * from lab_document_meals(document)) for update`, [account, meal]);
      if (!found.rowCount) throw new NotFoundException();
      return work(q);
    });
  }

  list(account: string, meal: string) {
    return this.forMeal(account, meal, async q => ({
      photoIds: (await q<{ photo_id: string }>(`select photo_id from lab_meal_photos
        where account_id=$1 and meal_id=$2 and status in ('ready','deleting') order by photo_id`, [account, meal])).rows.map(p => p.photo_id),
    }));
  }

  async get(account: string, meal: string, photo: string) {
    const key = await this.forMeal(account, meal, async q => {
      const row = (await q<Photo>(`select object_key from lab_meal_photos where ${scope} and status in ('ready','deleting')`,
        [account, meal, photo])).rows[0];
      if (!row) throw new NotFoundException();
      return row.object_key;
    });
    try { return await this.storage.get(key); } catch { throw unavailable(); }
  }

  private notify(account: string, meal: string) {
    return this.sync.publish(account, 'days', 'updated', { id: 'meal-photos:' + meal.toLowerCase(), updatedAt: new Date().toISOString() });
  }

  async put(account: string, meal: string, photo: string, read: () => Promise<Buffer>) {
    await this.forMeal(account, meal, async () => {});
    const bytes = await read();
    const digest = createHash('sha256').update(bytes).digest('hex');
    const key = 'body-lab/' + randomUUID() + '.jpg';
    const ids = [account, meal, photo];
    const reserved = await this.forMeal(account, meal, async q => {
      const row = (await q<Photo>(`select status,digest from lab_meal_photos where ${scope}`, ids)).rows[0];
      if (row?.status === 'ready' && row.digest === digest) return false;
      if (row) throw new ConflictException();
      const { rows } = await q<{ n: number }>(`select count(*)::int n from lab_meal_photos
        where account_id=$1 and meal_id=$2 and status <> 'retired'`, [account, meal]);
      if (rows[0].n >= 12) throw new ConflictException('Meal photo limit reached');
      await q(`insert into lab_meal_photos(account_id,meal_id,photo_id,object_key,digest,status,retry_at)
        values($1,$2,$3,$4,$5,'uploading',now()+interval '10 minutes')`, [...ids, key, digest]);
      return true;
    });
    if (!reserved) return;
    try { await this.storage.put(key, bytes); }
    catch {
      // DELETE trigger queues even an ambiguous or partially successful PUT.
      await this.db.query("delete from lab_meal_photos where object_key=$1 and status='uploading'", [key]);
      throw unavailable();
    }
    const saved = await this.db.query(`update lab_meal_photos set status='ready',retry_at=null
      where object_key=$1 and status='uploading'`, [key]);
    if (!saved.rowCount) {
      // The meal disappeared or the reservation expired during transport.
      await this.db.query('insert into lab_photo_garbage values ($1,now()) on conflict do nothing', [key]);
      throw new ConflictException();
    }
    await this.notify(account, meal);
  }

  async remove(account: string, meal: string, photo: string) {
    const key = await this.forMeal(account, meal, async q => {
      const ids = [account, meal, photo];
      const row = (await q<Photo>(`select status,object_key from lab_meal_photos where ${scope}`, ids)).rows[0];
      if (!row || row.status === 'retired') return;
      if (row.status === 'uploading') throw new ConflictException();
      await q(`update lab_meal_photos set status='deleting',retry_at=now()+interval '1 minute' where ${scope} and status <> 'retired'`, ids);
      return row.object_key;
    });
    if (key) await this.finishDelete(key, account, meal);
  }

  private async finishDelete(key: string, account: string, meal: string) {
    try { await this.storage.delete(key); } catch { throw unavailable(); }
    const done = await this.db.query(`update lab_meal_photos set status='retired',retry_at=null
      where object_key=$1 and status='deleting'`, [key]);
    if (done.rowCount) await this.notify(account, meal);
  }

  async cleanup() {
    if (this.cleaning || !this.storage.enabled) return;
    this.cleaning = true;
    try {
      await this.db.query(`delete from lab_meal_photos where object_key in (
        select object_key from lab_meal_photos where status='uploading' and retry_at<=now()
        order by retry_at limit 16 for update skip locked)`);
      const pending = await this.db.query<{ object_key: string; account_id: string; meal_id: string }>(
        `update lab_meal_photos set retry_at=now()+interval '2 minutes' where object_key in (
          select object_key from lab_meal_photos where status='deleting' and retry_at<=now()
          order by retry_at limit 8 for update skip locked) returning object_key,account_id,meal_id`);
      for (const row of pending.rows) {
        await this.finishDelete(row.object_key, row.account_id, row.meal_id).catch(() => {});
      }
      const garbage = await this.db.query<{ object_key: string }>(`update lab_photo_garbage
        set retry_at=now()+interval '2 minutes' where object_key in (select object_key from lab_photo_garbage
        where retry_at<=now() order by retry_at limit 8 for update skip locked) returning object_key`);
      for (const row of garbage.rows) {
        try { await this.storage.delete(row.object_key); } catch { continue; }
        await this.db.query('delete from lab_photo_garbage where object_key=$1', [row.object_key]);
      }
    } finally { this.cleaning = false; }
  }
}
