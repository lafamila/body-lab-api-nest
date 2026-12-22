// Standalone fixture: private Unix socket, no TCP, app config, credentials or dist.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const { Client } = require('pg');

test('020 removes only legacy preset identities, bumps only changed documents and blocks replay', async () => {
  const dir = fs.mkdtempSync('/tmp/body-lab-020-');
  const pg = path.join(dir, 'pg');
  const db = new Client({host: dir, port: 5432, user: 'fixture', database: 'postgres', ssl: false});
  let started = false;
  try {
    execFileSync('initdb', ['-D', pg, '--no-locale', '-E', 'UTF8', '-U', 'fixture', '-A', 'trust']);
    execFileSync('pg_ctl', ['-D', pg, '-l', path.join(dir, 'server.log'), '-w', '-o',
      `-p 5432 -k ${dir} -c listen_addresses=''`, 'start']);
    started = true;
    await db.connect();
    const query = db.query.bind(db);
    const migrations = path.join(__dirname, '../src/database/migrations');
    const files = fs.readdirSync(migrations).filter(f => /^\d{3}_.*\.sql$/.test(f)).sort();
    const apply = f => query(fs.readFileSync(path.join(migrations, f), 'utf8'));
    for (const f of files.filter(f => f < '020')) await apply(f);
    const category = (await query("select id from taxonomy_categories where kind='meal' and code='breakfast'")).rows[0].id;
    await query("insert into prediction_config_items(account_id,kind,key,label) values ('a','meal','salad','Salad'),('b','meal','protein','Custom shake'),('a','drink','protein','Protein')");
    await query(`insert into meal_logs(account_id,occurred_at,meal_category_id,label,metadata,notes) values
      ('a', now(), $1, null, '{}', null), ('b', now(), null, 'Balanced', '{}', null),
      ('a', now(), $1, null, '{}', 'Handmade eggs'), ('b', now(), null, 'Protein', '{"protein":28}', null),
      ('b', now(), null, 'Garden salad', '{}', null)`, [category]);
    await query("insert into manual_workout_logs(account_id,occurred_at,exercise_category_id) values ('a',now(),$1)", [category]);
    const meal = (name, source) => ({id: randomUUID(), name, source, nutrients: {protein: 28}});
    const manual = meal('Protein', 'manual');
    const custom = meal('My salad', 'legacy');
    const stale = meal(' Balance ', 'legacy');
    const day = {inputVersion: 1, meals: [manual, stale, meal(category,'legacy'), custom], history: []};
    const old = {days: {'2026-01-01': day}, favorites: [meal('HIGH CARB','legacy'), manual]};
    const clean = {days: {}, favorites: [manual]};
    await query("insert into lab_states values ('a',3,$1), ('b',9,$2)", [old, clean]);
    for (const item of [manual, stale]) await query(`insert into lab_meal_photos
      (account_id,meal_id,photo_id,object_key,digest,status) values ('a',$1,$2,$3,'abc','ready')`,
      [item.id, randomUUID(), item.id]);
    await apply(files.find(f => f.startsWith('020_')));
    assert.deepEqual((await query('select revision, document from lab_states order by account_id')).rows, [
      {revision: 4, document: {days: {'2026-01-01': {...day,inputVersion:2,meals:[manual,custom]}}, favorites:[manual]}},
      {revision: 9, document: clean}]);
    assert.deepEqual((await query('select meal_id from lab_meal_photos')).rows, [{meal_id:manual.id}]);
    assert.deepEqual((await query('select object_key from lab_photo_garbage')).rows, [{object_key:stale.id}]);
    assert.deepEqual((await query("select label from prediction_config_items where account_id is not null order by label")).rows.map(r => r.label), ['Custom shake','Protein']);
    assert.deepEqual((await query('select label,notes,metadata from meal_logs order by label')).rows, [
      {label:'Breakfast', notes:'Handmade eggs', metadata:{}}, {label:'Garden salad', notes:null, metadata:{}},
      {label:'Protein', notes:null, metadata:{protein:28}}]);
    assert.deepEqual((await query('select exercise_category_id from manual_workout_logs')).rows, [{exercise_category_id:null}]);
    assert.equal((await query("select 1 from taxonomy_categories where kind='exercise'")).rowCount, 6);
    for (const name of ['dinner',' HIGH SODIUM ',category]) {
      const doc = {...clean, favorites: [meal(name,'legacy')]};
      await assert.rejects(query("update lab_states set document=$1 where account_id='b'", [doc]), {constraint:'no_legacy_meal_templates'});
    }
    await assert.rejects(query("insert into meal_logs(account_id,occurred_at,label) values ('a',now(),'Salad')"), {constraint:'no_bare_retired_meal_key'});
    await assert.rejects(query("insert into prediction_config_items(account_id,kind,key,label) values ('a','meal','salt','Salt')"), {constraint:'no_retired_meal_preset'});
  } finally {
    try { await db.end(); }
    finally {
      if (started) execFileSync('pg_ctl', ['-D', pg, '-m', 'fast', '-w', 'stop']);
      fs.rmSync(dir, {recursive:true, force:true});
    }
  }
});
