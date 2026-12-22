// Built API (or node -r ts-node/register) + throwaway PostgreSQL over a private unix socket only.
const {test} = require('node:test');
const assert = require('node:assert/strict');
const {execFileSync} = require('node:child_process');
const {randomUUID} = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const {Pool} = require('pg');
const {MealPhotoService} = require(require.extensions['.ts']
  ? '../src/lab/meal-photo.service.ts' : '../dist/lab/meal-photo.service');

test('reservations, immutable photos, CAS cleanup and failure recovery', async () => {
  const dir = fs.mkdtempSync('/tmp/meal-photo-pg-'), cluster = path.join(dir,'db');
  const pool = new Pool({host:dir, port:5432, database:'postgres', user:'fixture', ssl:false});
  const query = pool.query.bind(pool);
  const db = {query, transaction: async work => {
    const c = await pool.connect();
    try {
      await c.query('begin');
      const result = await work(c.query.bind(c));
      await c.query('commit');
      return result;
    } catch(e) { await c.query('rollback'); throw e; }
    finally { c.release(); }
  }};
  let started=false, failDelete=false;
  const objects = new Map(), events=[];
  const storage = {enabled:true, put: async(k,b) => {objects.set(k,b);}, get: async k => objects.get(k),
    delete: async k => {if(failDelete) throw Error('private transport error'); objects.delete(k);}};
  const api = new MealPhotoService(db,storage,{publish:(...args)=>events.push(args)});
  const id=randomUUID(), meal=randomUUID(), favorite=randomUUID(), bytes=Buffer.from('fixture');
  const read=async()=>bytes, status=n=>e=>e.getStatus()===n;
  try {
    execFileSync('initdb',['-D',cluster,'--no-locale','-E','UTF8','-U','fixture','-A','trust']);
    execFileSync('pg_ctl',['-D',cluster,'-l',path.join(dir,'log'),'-w','-o',`-p 5432 -k ${dir} -c listen_addresses=''`,'start']);
    started=true;
    const migrations=path.join(__dirname,'../src/database/migrations');
    for(const n of ['018','019']) {
      const name=fs.readdirSync(migrations).find(f=>f.startsWith(n+'_'));
      await query(fs.readFileSync(path.join(migrations,name),'utf8'));
    }
    const doc={days:{'2026-01-01':{meals:[{id:meal.toUpperCase()}]}}, favorites:[{id:favorite}]};
    for(const a of ['a','b']) await query('insert into lab_states values ($1,1,$2)',[a,doc]);
    storage.enabled=false;
    await assert.rejects(api.available(()=>assert.fail('read while disabled')),status(503));
    storage.enabled=true;
    await assert.rejects(api.put('a',favorite,id,()=>assert.fail('read before authorization')),status(404));
    await api.put('a',meal,id,read);
    await api.put('a',meal.toUpperCase(),id.toUpperCase(),read);
    assert.equal(objects.size,1);
    assert.match([...objects.keys()][0],/^body-lab\/[a-f0-9-]{36}\.jpg$/);
    assert.deepEqual(await api.list('a',meal),{photoIds:[id]});
    assert.deepEqual(await api.list('b',meal),{photoIds:[]});
    await assert.rejects(api.get('b',meal,id),status(404));
    await api.remove('b',meal,id);
    assert.deepEqual(await api.get('a',meal,id),bytes);
    await assert.rejects(api.put('a',meal,id,async()=>Buffer.from('changed')),status(409));
    assert.equal(events.length,1);
    failDelete=true;
    await assert.rejects(api.remove('a',meal,id),status(503));
    assert.deepEqual(await api.list('a',meal),{photoIds:[id]});
    assert.equal(objects.size,1);
    failDelete=false;
    await query("update lab_meal_photos set retry_at=now() where status='deleting'");
    await api.cleanup();
    await api.remove('a',meal,id);
    assert.equal(events.length,2);
    assert.deepEqual(events[1].slice(0,3),['a','days','updated']);
    assert.deepEqual(events[1][3],{id:'meal-photos:'+meal,updatedAt:events[1][3].updatedAt});
    assert.equal(objects.size,0);
    await assert.rejects(api.put('a',meal,id,read),status(409));

    const batch=await Promise.allSettled(Array.from({length:14},()=>api.put('a',meal,randomUUID(),read)));
    assert.equal(batch.filter(x=>x.status==='fulfilled').length,12);
    assert.ok(batch.filter(x=>x.status==='rejected').every(x=>status(409)(x.reason)));
    const removed={days:{},favorites:[{id:meal}]};
    const cas='update lab_states set document=$1,revision=revision+1 where account_id=$2 and revision=$3';
    await query(cas,[removed,'a',0]);
    assert.equal((await api.list('a',meal)).photoIds.length,12);
    await query(cas,[removed,'a',1]);
    await assert.rejects(api.list('a',meal),status(404));
    assert.equal((await query('select * from lab_photo_garbage')).rowCount,12);
    failDelete=true;
    await api.cleanup();
    assert.equal(objects.size,12);
    failDelete=false;
    await query('update lab_photo_garbage set retry_at=now()');
    await api.cleanup(); await api.cleanup();
    assert.equal(objects.size,0);
    assert.equal((await query('select * from lab_photo_garbage')).rowCount,0);

    // Simulate lost PUT acknowledgement after the object store accepted the bytes.
    const put=storage.put;
    storage.put=async(k,b)=>{ await put(k,b); throw Error('synthetic backend failure'); };
    await assert.rejects(api.put('b',meal,id,read),status(503));
    assert.deepEqual(await api.list('b',meal),{photoIds:[]});
    storage.put=put;
    await api.put('b',meal,id,read);
    assert.equal(objects.size,2);
    await query('update lab_photo_garbage set retry_at=now()');
    await api.cleanup();
    assert.equal(objects.size,1);
    assert.deepEqual(await api.get('b',meal,id),bytes);

    // Old client retains a favorite, removes the meal while an R2 write is in flight.
    storage.put=async(k,b)=>{ await query(cas,[removed,'b',1]); await put(k,b); };
    await assert.rejects(api.put('b',meal,randomUUID(),read),status(409));
    await assert.rejects(api.list('b',meal),status(404));
    await query('update lab_photo_garbage set retry_at=now()');
    await api.cleanup();
    assert.equal(objects.size,0);
  } finally {
    await pool.end();
    if(started) execFileSync('pg_ctl',['-D',cluster,'-w','stop']);
    fs.rmSync(dir,{recursive:true,force:true});
  }
});
