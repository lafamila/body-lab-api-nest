// Requires a built dist and PostgreSQL tools on PATH. Never uses DATABASE_URL.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { Pool } = require('pg');
const { LabStateService } = require('../dist/lab/lab-state.service');
const { LogsRepository } = require('../dist/logs/logs.repository');
const { PredictionsRepository } = require('../dist/predictions/predictions.repository');
const { ExportImportService } = require('../dist/export-import/export-import.service');

test('migration preserves legacy rows; create/update races and restore isolate accounts', async () => {
  const dir = fs.mkdtempSync('/tmp/lab-state-pg-');
  const cluster = path.join(dir, 'pg');
  let started = false;
  const pool = new Pool({ host: dir, port: 5432, database: 'postgres', user: 'fixture', ssl: false });
  const query = pool.query.bind(pool);
  const events = [];
  const state = new LabStateService({query}, {publish: (...args) => events.push(args)});
  const document = {schemaVersion: 1, days: {}, goals: [], favorites: [], exercises: [], bests: {}, basalFactor: 1, calibrations: []};
  try {
    execFileSync('initdb', ['-D', cluster, '--no-locale', '-E', 'UTF8', '-U', 'fixture', '-A', 'trust']);
    execFileSync('pg_ctl', ['-D', cluster, '-l', path.join(dir, 'test.log'), '-w', '-o', `-p 5432 -k ${dir} -c listen_addresses=''`, 'start']);
    started = true;
    const migrations = path.join(__dirname, '../src/database/migrations');
    for (const file of fs.readdirSync(migrations).filter(f => f.endsWith('.sql')).sort()) {
      if (file.startsWith('018_')) {
        await query("insert into body_weight_logs(account_id, measured_at, value_kg) values ('a', now(), 70)");
      }
      await query(fs.readFileSync(path.join(migrations, file), 'utf8'));
    }
    for (const revision of [0, 1]) {
      const results = await Promise.allSettled([1, 2].map(basalFactor => state.write('a', {
        revision, document: {...document, basalFactor},
      })));
      assert.equal(results.filter(r => r.status === 'fulfilled').length, 1);
      assert.equal(results.find(r => r.status === 'rejected').reason.getStatus(), 409);
      assert.equal((await state.read('a')).revision, revision + 1);
      assert.deepEqual(await state.read('b'), {revision: 0, document: null});
    }
    await assert.rejects(state.write('b', {revision: 2, document}), e => e.getStatus() === 409);
    const before = await state.read('a');
    await state.write('b', {revision: 0, document});
    await state.restore(query, 'b', {...document, basalFactor: 2});
    assert.equal((await state.read('b')).revision, 2);
    assert.deepEqual(await state.read('a'), before);
    assert.deepEqual(events.map(e => e.slice(0,3)), [['a','days','updated'],['a','days','updated'],['b','days','updated']]);
    const db = { query, transaction: async work => {
      const client = await pool.connect();
      try {
        await client.query('begin');
        const result = await work(client.query.bind(client));
        await client.query('commit');
        return result;
      } catch (err) { await client.query('rollback'); throw err; }
      finally { client.release(); }
    }};
    const backup = new ExportImportService(new LogsRepository(db), new PredictionsRepository(db),
      {publish: () => {}}, state, db);
    const exported = await backup.export('a');
    assert.equal(exported.data.weights[0].valueKg, 70);
    await backup.import('b', exported);
    assert.equal((await state.read('b')).revision, 3);
    await assert.rejects(backup.import('b', {...exported, data:{...exported.data, weights:[], predictions:[{}]}}));
    assert.equal((await backup.export('b')).data.weights[0].valueKg, 70);
    assert.equal((await state.read('b')).revision, 3);
    assert.deepEqual(await state.read('a'), before);

    const exercise = id => ({id, name:id, unit:'min', kcalPerUnit:2, factor:1, sprite:1});
    const catalog = {...document, exercises:['pushup','knee','assisted','pullup','walk','uphill','stairs'].map(exercise)};
    const custom = {...catalog, exercises:[...catalog.exercises, exercise('custom')]};
    const denied = e => e.getStatus() === 403;
    const stale = e => e.getStatus() === 409;
    for (const role of ['admin', 'SUPERADMIN']) {
      await assert.rejects(state.write(role, {revision:0, document:custom}, 'member'), denied);
      await state.write(role, {revision:0, document:catalog}, 'member');
      await state.write(role, {revision:1, document:custom}, role);
      const tuned = {...custom, exercises:custom.exercises.map(x => ({...x, factor:1.25}))};
      await state.write(role, {revision:2, document:tuned}, 'member');
      const snapshot = await backup.export(role);
      await backup.import(role, snapshot, 'member');
      await state.write(role, {revision:4, document:catalog}, 'member');
      await assert.rejects(state.write(role, {revision:4, document:tuned}, 'member'), stale);
      await assert.rejects(state.write(role, {revision:5, document:tuned}, 'member'), denied);
      await assert.rejects(backup.import('b', snapshot, 'member'), denied);
      assert.equal((await state.read('b')).revision, 3);
      assert.equal((await backup.export('b')).data.weights[0].valueKg, 70);
      await backup.import(role, snapshot, role);
      assert.deepEqual((await state.read(role)).document, tuned);
    }
  } finally {
    await pool.end();
    if (started) execFileSync('pg_ctl', ['-D', cluster, '-w', 'stop']);
    fs.rmSync(dir, {recursive: true, force: true});
  }
});
