// Переходы между базами на настоящем Postgres. Нужны две ПУСТЫЕ базы: всё в них стирается.
//   TEST_DB_A=postgres://... TEST_DB_B=postgres://... node test/db-failover.js
const assert = require('assert');
const { TEST_DB_A, TEST_DB_B } = process.env;
if (!TEST_DB_A || !TEST_DB_B) { console.log('Задайте TEST_DB_A и TEST_DB_B (пустые базы, данные в них будут стёрты)'); process.exit(1); }
process.env.DATABASE_URL = TEST_DB_A;
process.env.DATABASE_URL_2 = TEST_DB_B;
const db = require('../db');
const S = require('../dbsync');
const P = db.dbs;
const [A, B] = P.nodes;
const one = async (n, sql) => Object.values((await n.pool.query(sql)).rows[0])[0];
const add = (id, n) => Promise.all(Array.from({ length: n }, () => db.insertCheck(id, true, 5, 200, null, { server: 'x' })));
const count = (n) => one(n, 'SELECT count(*)::int FROM checks');
// "база умерла": обычные запросы падают, как при исчерпанной квоте
const kill = (n) => { n.realQuery = n.pool.query; n.pool.query = async () => { throw new Error('exceeded the quota'); }; };
const revive = (n) => { n.pool.query = n.realQuery; n.downUntil = 0; };

(async () => {
  for (const n of [A, B]) await n.pool.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public');
  P.log = () => {};
  await db.initDb();
  while (P.busy) await new Promise((r) => setTimeout(r, 20));
  await db.upsertMonitorConfig('one', { id: 'one', name: 'Один' });
  await add('one', 1200);
  await A.pool.query(`INSERT INTO crawl_pages (monitor_id, url, content_hash, raw_lines_json) VALUES ('one', 'https://x/', 'h1', '["a\\"b","ё"]')`);
  const inc = await db.openIncident('one', Date.now(), 'C', 'l', 'e', 's', 'err');
  await P.sync();
  assert.strictEqual(await count(B), 1200, 'история скопирована');
  assert.ok(await S.sameHistory(A.pool, B.pool));
  assert.strictEqual(await one(B, 'SELECT raw_lines_json FROM crawl_pages'), '["a\\"b","ё"]');

  // изменившийся инцидент и удалённое доходят до копии
  await db.closeIncident('one', inc, Date.now());
  await A.pool.query('DELETE FROM checks WHERE id <= 200');
  await P.sync();
  assert.strictEqual(await one(B, 'SELECT status FROM incidents'), 'recovered');
  assert.strictEqual(await count(B), 1000, 'очищенное удалено и в копии');

  // плановый переход под нагрузкой: ничего не теряется, эпоха прежняя
  const epoch = await db.getEpoch();
  let stop = false; let written = 0;
  const writer = (async () => { while (!stop) { await add('one', 3); written += 3; } })();
  await P.switchTo(1);
  await new Promise((r) => setTimeout(r, 200));
  stop = true; await writer;
  assert.strictEqual(P.active, B);
  assert.strictEqual(await count(B), 1000 + written, 'ни одна запись не потеряна при переходе');
  assert.strictEqual(await db.getEpoch(), epoch);
  await P.sync();
  assert.ok(await S.sameHistory(A.pool, B.pool), 'старая база стала копией');

  // авария: последние строки не успели скопироваться, база умерла и вернулась
  const before = await count(B);
  await add('one', 7);
  kill(B);
  await add('one', 5);
  assert.strictEqual(P.active, A, 'переключились на копию');
  assert.strictEqual(await count(A), before + 5);
  revive(B);
  await P.sync();
  assert.strictEqual(await count(A), before + 12, 'недостающие 7 строк вернулись');
  assert.ok(await S.sameHistory(A.pool, B.pool));
  await add('one', 1);

  // база со своей историей: сама не перезаписывается, объединение ничего не теряет
  await S.setMeta(B.pool, 'epoch', 'other');
  await B.pool.query(`DELETE FROM checks WHERE id > 300; INSERT INTO monitor_configs VALUES ('two', '{"id":"two","name":"Два"}', 1, 1);
    INSERT INTO checks (id, monitor_id, ts, ok) SELECT 500000 + g, 'two', 1000 + g, 1 FROM generate_series(1, 700) g;
    INSERT INTO incidents (monitor_id, started_at, status) VALUES ('two', 77, 'ongoing')`);
  const foreignChecks = await count(B);
  const activeChecks = await count(A);
  await P.sync();
  assert.strictEqual(db.getDbStatus()[1].state, 'foreign');
  assert.strictEqual(await count(B), foreignChecks, 'чужая история цела');
  await assert.rejects(P.switchTo(1), /своя история/);
  const res = await P.merge(1);
  assert.deepStrictEqual(res.monitors, ['two']);
  assert.strictEqual(await count(A), activeChecks + 700, 'добавлено только то, чего не было');
  assert.strictEqual(await one(A, `SELECT status FROM incidents WHERE monitor_id = 'two'`), 'recovered');
  assert.ok(await S.sameHistory(A.pool, B.pool));
  await add('two', 2);

  // замена копией по явной команде
  await S.setMeta(B.pool, 'epoch', 'other2');
  await P.sync();
  await P.replace(1);
  assert.ok(await S.sameHistory(A.pool, B.pool));

  // одновременно только одна операция
  const first = P.switchTo(1);
  await assert.rejects(P.switchTo(1), /уже идёт/);
  await first;
  console.log('ok, записано во время перехода:', written);
  process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
