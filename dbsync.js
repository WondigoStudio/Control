// Копирование данных Control между базами. Работает напрямую с пулами pg, решения принимает dbpool.js.
//
// Понятия:
//  - meta.epoch: "родословная" базы. У основной базы и её копий она одна, поэтому одинаковый id означает одну и ту же строку.
//  - meta.role:  'active' - в базу писали напрямую, в ней могут быть строки, которых нет больше нигде;
//                'replica' - только копия, своих данных нет.
//
// Три операции:
//  - mirror:     сделать dst точной копией src (добавить, обновить, лишнее удалить);
//  - pullUnique: забрать из dst строки, которых нет в src (база умерла, не успев отдать последние минуты, и вернулась);
//  - importForeign: забрать данные из базы с другой родословной, выдав строкам новые id.
const crypto = require('crypto');

const BUCKET = 5000; // сравниваем таблицы отрезками id, чтобы не гонять по сети весь список
const BATCH = 500;
const PAGE_BATCH = 50; // в страницах паутины лежат большие снимки текста
const SEQ_GAP = 100000;

// Маленькие таблицы с настройками и состояниями: заменяются целиком.
const LIGHT_TABLES = [
  'monitor_configs', 'monitor_state', 'ssl_status', 'domain_status', 'multi_location_results',
  'trend_state', 'bot_queue_state', 'activity_state', 'crawl_state', 'ticket_state',
];

// Таблицы с id. sig - по чему замечаем, что уже скопированная строка изменилась.
// natural - по каким полям узнаём ту же запись в базе с другой родословной.
const ID_TABLES = {
  checks: { sig: `(response_headers IS NOT NULL OR timing_breakdown IS NOT NULL OR bot_health IS NOT NULL)::int`, natural: ['monitor_id', 'ts'] },
  incidents: {
    sig: `hashtext(concat_ws('|', status, ended_at, checks_failed, last_error, recovery_attempted, recovery_result, notification_sent, length(evidence_json)))::bigint`,
    natural: ['monitor_id', 'started_at'],
  },
  restart_log: { sig: `coalesce(incident_id, 0)::bigint`, natural: ['monitor_id', 'ts'] },
  crawl_changes: { sig: `0`, natural: ['monitor_id', 'ts', 'url', 'change_type'] },
  ticket_samples: { sig: `0`, natural: ['monitor_id', 'ts'] },
};

const KEY_TABLES = {
  crawl_pages: ['monitor_id', 'url'],
  crawl_images: ['monitor_id', 'page_url', 'img_url'],
};
// last_checked_ts меняется у каждой страницы на каждом обходе; ради него снимки заново не копируем
const PAGE_SIG = {
  crawl_pages: `md5(concat_ws('|', status, content_hash, hash_ver, missed_runs, pending_hash, status_code, title, last_changed_ts, error))`,
  crawl_images: `md5(concat_ws('|', status, content_hash, last_changed_ts, error))`,
};

const rowsOf = async (pool, sql, args) => (await pool.query(sql, args)).rows;

async function getMeta(pool) {
  const m = {};
  for (const r of await rowsOf(pool, `SELECT key, value FROM meta`)) m[r.key] = r.value;
  return m;
}

async function setMeta(pool, key, value) {
  await pool.query(`INSERT INTO meta (key, value) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value = excluded.value`, [key, String(value)]);
}

async function ensureEpoch(pool) {
  await pool.query(`INSERT INTO meta (key, value) VALUES ('epoch', $1) ON CONFLICT (key) DO NOTHING`, [crypto.randomBytes(8).toString('hex')]);
  return (await getMeta(pool)).epoch;
}

async function describe(pool) {
  const [meta, configs, c] = await Promise.all([
    getMeta(pool),
    rowsOf(pool, `SELECT id FROM monitor_configs`),
    rowsOf(pool, `SELECT (SELECT count(*) FROM checks)::int AS checks, (SELECT count(*) FROM incidents)::int AS incidents,
                         pg_database_size(current_database())::float8 AS size`),
  ]);
  return { epoch: meta.epoch || null, role: meta.role || null, monitorIds: configs.map((r) => r.id), checks: c[0].checks, incidents: c[0].incidents, sizeBytes: c[0].size };
}

// Следующий id после максимального. gap оставляет место для строк, которые старая база не успела отдать.
async function setSequences(pool, gap) {
  for (const t of Object.keys(ID_TABLES)) {
    await pool.query(`SELECT setval(pg_get_serial_sequence('${t}', 'id'), (SELECT coalesce(max(id), 0) FROM ${t}) + $1::int, false)`, [gap + 1]);
  }
}

// Вставка пачкой: строки уходят одним JSON-параметром, типы восстанавливает сам Postgres.
async function insertRows(client, table, rows, { conflict = '', skipId = false, where = '' } = {}) {
  if (!rows.length) return 0;
  const cols = Object.keys(rows[0]).filter((c) => !(skipId && c === 'id'));
  const list = cols.join(', ');
  const set = cols.map((c) => `${c} = excluded.${c}`).join(', ');
  const r = await client.query(
    `INSERT INTO ${table} (${list}) SELECT ${cols.map((c) => `r.${c}`).join(', ')} FROM json_populate_recordset(NULL::${table}, $1::json) r ${where} ${conflict.replace('$SET', set)}`,
    [JSON.stringify(rows)]
  );
  return r.rowCount;
}

async function tx(pool, fn) {
  const client = await pool.connect();
  let broken;
  try {
    await client.query('BEGIN');
    const out = await fn(client);
    await client.query('COMMIT');
    return out;
  } catch (e) {
    broken = e;
    try { await client.query('ROLLBACK'); } catch { /* соединение уже мертво */ }
    throw e;
  } finally { client.release(broken); }
}

// Отрезки id, в которых таблицы различаются
async function differingBuckets(a, b, table) {
  const sql = `SELECT id / ${BUCKET} AS b, count(*)::text || ':' || sum(id)::text || ':' || sum(${ID_TABLES[table].sig})::text AS s FROM ${table} GROUP BY 1`;
  const [ra, rb] = await Promise.all([rowsOf(a, sql), rowsOf(b, sql)]);
  const ma = new Map(ra.map((r) => [r.b, r.s]));
  const mb = new Map(rb.map((r) => [r.b, r.s]));
  return [...new Set([...ma.keys(), ...mb.keys()])].filter((k) => ma.get(k) !== mb.get(k)).sort((x, y) => x - y);
}

async function idSigs(pool, table, bucket) {
  const rows = await rowsOf(pool, `SELECT id, (${ID_TABLES[table].sig})::text AS s FROM ${table} WHERE id >= $1 AND id < $2 ORDER BY id`, [bucket * BUCKET, (bucket + 1) * BUCKET]);
  return new Map(rows.map((r) => [r.id, r.s]));
}

const chunks = (arr, n) => Array.from({ length: Math.ceil(arr.length / n) }, (_, i) => arr.slice(i * n, i * n + n));

async function isEmpty(pool, table) {
  return !(await rowsOf(pool, `SELECT 1 FROM ${table} LIMIT 1`)).length;
}

// Точная копия src -> dst. check() вызывается перед каждой записью и бросает ошибку, если копировать больше нельзя.
async function mirror(src, dst, { check = () => {}, progress = () => {} } = {}) {
  let copied = 0;
  for (const table of LIGHT_TABLES) {
    const rows = await rowsOf(src, `SELECT * FROM ${table}`);
    // Пустые настройки не переносим: это скорее новая или очищенная база, чем желание всё стереть.
    if (table === 'monitor_configs' && !rows.length) continue;
    await tx(dst, async (c) => {
      await c.query(`DELETE FROM ${table}`);
      for (const part of chunks(rows, BATCH)) await insertRows(c, table, part);
      check();
    });
  }

  for (const table of Object.keys(ID_TABLES)) {
    const buckets = await differingBuckets(src, dst, table);
    if (!buckets.length) continue;
    const srcEmpty = await isEmpty(src, table);
    for (const b of buckets) {
      const [s, d] = await Promise.all([idSigs(src, table, b), idSigs(dst, table, b)]);
      const extra = srcEmpty ? [] : [...d.keys()].filter((id) => !s.has(id));
      if (extra.length) { check(); await dst.query(`DELETE FROM ${table} WHERE id = ANY($1::int[])`, [extra]); }
      const need = [...s.keys()].filter((id) => d.get(id) !== s.get(id));
      for (const ids of chunks(need, BATCH)) {
        const rows = await rowsOf(src, `SELECT * FROM ${table} WHERE id = ANY($1::int[])`, [ids]);
        check();
        copied += await insertRows(dst, table, rows, { conflict: 'ON CONFLICT (id) DO UPDATE SET $SET' });
        progress(table, copied);
      }
    }
  }

  for (const [table, key] of Object.entries(KEY_TABLES)) {
    const sql = `SELECT ${key.join(', ')}, ${PAGE_SIG[table]} AS s FROM ${table}`;
    const [ra, rb] = await Promise.all([rowsOf(src, sql), rowsOf(dst, sql)]);
    const k = (r) => JSON.stringify(key.map((c) => r[c]));
    const mb = new Map(rb.map((r) => [k(r), r.s]));
    const ma = new Set(ra.map(k));
    const match = key.map((c) => `t.${c} = k.${c}`).join(' AND ');
    const keys = `json_populate_recordset(NULL::${table}, $1::json) k`;
    const pick = (list) => JSON.stringify(list.map((r) => Object.fromEntries(key.map((c) => [c, r[c]]))));
    const extra = ra.length ? rb.filter((r) => !ma.has(k(r))) : [];
    for (const part of chunks(extra, BATCH)) { check(); await dst.query(`DELETE FROM ${table} t USING ${keys} WHERE ${match}`, [pick(part)]); }
    for (const part of chunks(ra.filter((r) => mb.get(k(r)) !== r.s), PAGE_BATCH)) {
      const rows = await rowsOf(src, `SELECT t.* FROM ${table} t JOIN ${keys} ON ${match}`, [pick(part)]);
      check();
      copied += await insertRows(dst, table, rows, { conflict: `ON CONFLICT (${key.join(', ')}) DO UPDATE SET $SET` });
      progress(table, copied);
    }
  }
  return copied;
}

// Незакрытый инцидент из старой базы никто уже не закроет сам, поэтому закрываем его при переносе.
const closeOpen = (table, rows) => (table === 'incidents' ? rows.map((r) => (r.ended_at ? r : { ...r, status: 'recovered', ended_at: r.started_at })) : rows);

// Строки, которые есть только в dst, возвращаем в src. Ничего не удаляет и не перезаписывает.
async function pullUnique(src, dst, { check = () => {}, progress = () => {} } = {}) {
  let pulled = 0;
  for (const table of Object.keys(ID_TABLES)) {
    for (const b of await differingBuckets(src, dst, table)) {
      const [s, d] = await Promise.all([idSigs(src, table, b), idSigs(dst, table, b)]);
      for (const ids of chunks([...d.keys()].filter((id) => !s.has(id)), BATCH)) {
        const rows = await rowsOf(dst, `SELECT * FROM ${table} WHERE id = ANY($1::int[])`, [ids]);
        check();
        pulled += await insertRows(src, table, closeOpen(table, rows), { conflict: 'ON CONFLICT (id) DO NOTHING' });
        progress(table, pulled);
      }
    }
  }
  if (pulled) {
    // у возвращённых строк id мог оказаться больше текущего счётчика
    for (const t of Object.keys(ID_TABLES)) {
      await src.query(`SELECT setval(pg_get_serial_sequence('${t}', 'id'), greatest((SELECT coalesce(max(id), 1) FROM ${t}), nextval(pg_get_serial_sequence('${t}', 'id'))))`);
    }
  }
  return pulled;
}

// Перенос из базы с другой родословной. Повторный запуск безопасен: уже перенесённое узнаётся по natural.
async function importForeign(src, foreign, { check = () => {}, progress = () => {} } = {}) {
  const have = new Set((await rowsOf(src, `SELECT id FROM monitor_configs`)).map((r) => r.id));
  const fresh = (await rowsOf(foreign, `SELECT id FROM monitor_configs`)).map((r) => r.id).filter((id) => !have.has(id));
  let rowsAdded = 0;

  for (const [table, { natural }] of Object.entries(ID_TABLES)) {
    const where = `WHERE NOT EXISTS (SELECT 1 FROM ${table} t WHERE ${natural.map((c) => `t.${c} IS NOT DISTINCT FROM r.${c}`).join(' AND ')}) ORDER BY r.id`;
    let after = 0;
    for (;;) {
      const rows = await rowsOf(foreign, `SELECT * FROM ${table} WHERE id > $1 ORDER BY id LIMIT ${BATCH}`, [after]);
      if (!rows.length) break;
      after = rows[rows.length - 1].id;
      const ready = closeOpen(table, table === 'restart_log' ? rows.map((r) => ({ ...r, incident_id: null })) : rows);
      check();
      rowsAdded += await insertRows(src, table, ready, { skipId: true, where });
      progress(table, rowsAdded);
    }
  }
  for (const table of Object.keys(KEY_TABLES)) {
    for (const id of fresh) {
      const urls = await rowsOf(foreign, `SELECT ctid::text AS c FROM ${table} WHERE monitor_id = $1`, [id]);
      for (const part of chunks(urls, PAGE_BATCH)) {
        const rows = await rowsOf(foreign, `SELECT * FROM ${table} WHERE ctid = ANY($1::tid[])`, [part.map((r) => r.c)]);
        check();
        rowsAdded += await insertRows(src, table, rows, { conflict: 'ON CONFLICT DO NOTHING' });
      }
    }
  }
  // Настройки последними: монитор появится, когда его история уже на месте. Состояния не переносим,
  // кроме обхода паутины: статус и инциденты Control определит первой же проверкой.
  if (fresh.length) {
    check();
    await insertRows(src, 'crawl_state', await rowsOf(foreign, `SELECT * FROM crawl_state WHERE monitor_id = ANY($1::text[])`, [fresh]), { conflict: 'ON CONFLICT DO NOTHING' });
    await insertRows(src, 'monitor_configs', await rowsOf(foreign, `SELECT * FROM monitor_configs WHERE id = ANY($1::text[])`, [fresh]), { conflict: 'ON CONFLICT DO NOTHING' });
  }
  return { rows: rowsAdded, monitors: fresh };
}

async function wipe(pool) {
  await pool.query(`TRUNCATE TABLE ${[...LIGHT_TABLES, ...Object.keys(ID_TABLES), ...Object.keys(KEY_TABLES)].join(', ')}`);
}

// Совпадает ли история в двух базах до строки
async function sameHistory(a, b) {
  for (const t of Object.keys(ID_TABLES)) if ((await differingBuckets(a, b, t)).length) return false;
  return true;
}

module.exports = { mirror, pullUnique, importForeign, wipe, sameHistory, describe, getMeta, setMeta, ensureEpoch, setSequences, SEQ_GAP, LIGHT_TABLES };
