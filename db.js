const { Pool, types } = require('pg');

// pg по умолчанию возвращает BIGINT (OID 20) как строку — чтобы не терять
// точность за пределами Number.MAX_SAFE_INTEGER. Наши BIGINT-колонки — это
// ts в миллисекундах эпохи (~1.7e12 сейчас, безопасно вплоть до года
// 287396) и inc id — с запасом в пределах safe integer. Без этой настройки
// весь код ниже (new Date(ts), арифметика с датами и т.д.) получал бы
// строки там, где раньше (Turso/SQLite) были числа, и часть мест сломалась
// бы тихо — например, new Date('1787033560876') не парсится как эпоха.
types.setTypeParser(20, (val) => parseInt(val, 10));

// Бесплатный Neon Postgres вместо Turso/локального SQLite: у Neon нет
// метрики row-read (в отличие от Turso) и нет проблемы "файл стирается при
// каждом засыпании контейнера" (в отличие от локального SQLite на Render
// Free — там ephemeral filesystem теряется при каждом spin-down простоя,
// не только при деплое, см. https://render.com/docs/free).
//
// Баз может быть несколько: DATABASE_URL, DATABASE_URL_2, DATABASE_URL_3 ...
// Если активная умерла (нет соединения, кончилось место/квота), Control сам переключается на следующую.
// Подробности и правила: dbpool.js и README ("Запасные базы").
const pool = require('./dbpool').create();

// Все функции ниже по файлу написаны с плейсхолдерами `?` (наследие от
// SQLite/libSQL) — конвертируем в позиционные $1, $2... для pg на лету,
// чтобы не переписывать вручную полсотни SQL-запросов ниже.
function toPgQuery(sql) {
  let i = 0;
  return sql.replace(/\?/g, () => `$${++i}`);
}

async function q(sql, args) {
  const res = await pool.query(toPgQuery(sql), args || []);
  return res.rows;
}

async function qOne(sql, args) {
  const rows = await q(sql, args);
  return rows[0] || null;
}

async function run(sql, args) {
  return pool.query(toPgQuery(sql), args || []);
}

async function applySchema(pool) {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS checks (
      id SERIAL PRIMARY KEY,
      monitor_id TEXT NOT NULL,
      ts BIGINT NOT NULL,
      ok INTEGER NOT NULL,
      response_ms INTEGER,
      status_code INTEGER,
      error TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_checks_monitor_ts ON checks(monitor_id, ts);
    CREATE TABLE IF NOT EXISTS monitor_state (
      monitor_id TEXT PRIMARY KEY,
      last_status TEXT NOT NULL DEFAULT 'unknown',
      last_change_ts BIGINT
    );
    CREATE TABLE IF NOT EXISTS ssl_status (
      monitor_id TEXT PRIMARY KEY,
      valid INTEGER,
      expires_at BIGINT,
      days_left INTEGER,
      checked_at BIGINT,
      error TEXT
    );
    CREATE TABLE IF NOT EXISTS domain_status (
      monitor_id TEXT PRIMARY KEY,
      domain TEXT,
      valid INTEGER,
      expires_at BIGINT,
      days_left INTEGER,
      checked_at BIGINT,
      error TEXT
    );
    CREATE TABLE IF NOT EXISTS restart_log (
      id SERIAL PRIMARY KEY,
      monitor_id TEXT NOT NULL,
      ts BIGINT NOT NULL,
      success INTEGER,
      error TEXT
    );
    CREATE TABLE IF NOT EXISTS multi_location_results (
      monitor_id TEXT PRIMARY KEY,
      ts BIGINT NOT NULL,
      results_json TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS incidents (
      id SERIAL PRIMARY KEY,
      monitor_id TEXT NOT NULL,
      started_at BIGINT NOT NULL,
      ended_at BIGINT,
      status TEXT NOT NULL DEFAULT 'ongoing',
      cause_category TEXT,
      cause_label TEXT,
      cause_explanation TEXT,
      cause_suggestion TEXT,
      last_error TEXT,
      checks_failed INTEGER DEFAULT 1,
      recovery_attempted INTEGER DEFAULT 0,
      recovery_provider TEXT,
      recovery_result TEXT,
      notification_sent INTEGER DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS monitor_configs (
      id TEXT PRIMARY KEY,
      config_json TEXT NOT NULL,
      created_at BIGINT,
      updated_at BIGINT
    );
    CREATE TABLE IF NOT EXISTS trend_state (
      monitor_id TEXT PRIMARY KEY,
      last_notified_ts BIGINT,
      baseline_ms INTEGER,
      last_ratio REAL
    );
    CREATE TABLE IF NOT EXISTS bot_queue_state (
      monitor_id TEXT PRIMARY KEY,
      last_notified_ts BIGINT,
      last_pending_count INTEGER
    );
    CREATE TABLE IF NOT EXISTS activity_state (
      id TEXT PRIMARY KEY,
      last_activity_ts BIGINT,
      last_report_sent_ts BIGINT,
      last_report_covers_from BIGINT
    );
    CREATE TABLE IF NOT EXISTS crawl_pages (
      monitor_id TEXT NOT NULL,
      url TEXT NOT NULL,
      parent_url TEXT,
      depth INTEGER NOT NULL DEFAULT 0,
      title TEXT,
      status_code INTEGER,
      content_hash TEXT,
      content_length INTEGER,
      status TEXT NOT NULL DEFAULT 'new',
      first_seen_ts BIGINT,
      last_checked_ts BIGINT,
      last_changed_ts BIGINT,
      error TEXT,
      PRIMARY KEY (monitor_id, url)
    );
    CREATE TABLE IF NOT EXISTS crawl_changes (
      id SERIAL PRIMARY KEY,
      monitor_id TEXT NOT NULL,
      url TEXT NOT NULL,
      ts BIGINT NOT NULL,
      change_type TEXT NOT NULL,
      old_hash TEXT,
      new_hash TEXT,
      diff_summary TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_crawl_changes_monitor_ts ON crawl_changes(monitor_id, ts);
    CREATE TABLE IF NOT EXISTS crawl_state (
      monitor_id TEXT PRIMARY KEY,
      last_run_ts BIGINT,
      last_run_status TEXT,
      pages_count INTEGER DEFAULT 0,
      truncated INTEGER DEFAULT 0,
      debug_log TEXT
    );
    CREATE TABLE IF NOT EXISTS crawl_images (
      monitor_id TEXT NOT NULL,
      page_url TEXT NOT NULL,
      img_url TEXT NOT NULL,
      content_hash TEXT,
      status TEXT NOT NULL DEFAULT 'new',
      first_seen_ts BIGINT,
      last_checked_ts BIGINT,
      last_changed_ts BIGINT,
      error TEXT,
      PRIMARY KEY (monitor_id, page_url, img_url)
    );
  `);

  // В отличие от SQLite, Postgres 9.6+ поддерживает "ADD COLUMN IF NOT
  // EXISTS" нативно — не нужен try/catch на каждую миграцию, как раньше.
  const migrations = [
    `ALTER TABLE checks ADD COLUMN IF NOT EXISTS response_headers TEXT`,
    `ALTER TABLE checks ADD COLUMN IF NOT EXISTS content_ok INTEGER`,
    `ALTER TABLE checks ADD COLUMN IF NOT EXISTS timing_breakdown TEXT`,
    `ALTER TABLE checks ADD COLUMN IF NOT EXISTS bot_health TEXT`,
    `ALTER TABLE checks ADD COLUMN IF NOT EXISTS response_size INTEGER`,
    `ALTER TABLE checks ADD COLUMN IF NOT EXISTS size_anomaly INTEGER DEFAULT 0`,
    `ALTER TABLE monitor_state ADD COLUMN IF NOT EXISTS consecutive_fails INTEGER DEFAULT 0`,
    `ALTER TABLE monitor_state ADD COLUMN IF NOT EXISTS restart_attempted INTEGER DEFAULT 0`,
    `ALTER TABLE monitor_state ADD COLUMN IF NOT EXISTS recovery_attempts INTEGER DEFAULT 0`,
    `ALTER TABLE monitor_state ADD COLUMN IF NOT EXISTS recovery_exhausted_notified INTEGER DEFAULT 0`,
    `ALTER TABLE monitor_state ADD COLUMN IF NOT EXISTS last_flapping_notified_ts BIGINT`,
    `ALTER TABLE monitor_state ADD COLUMN IF NOT EXISTS current_incident_id INTEGER`,
    `ALTER TABLE monitor_state ADD COLUMN IF NOT EXISTS flapping_active INTEGER DEFAULT 0`,
    `ALTER TABLE restart_log ADD COLUMN IF NOT EXISTS incident_id INTEGER`,
    `ALTER TABLE incidents ADD COLUMN IF NOT EXISTS evidence_json TEXT`,
    `ALTER TABLE crawl_state ADD COLUMN IF NOT EXISTS debug_log TEXT`,
    `ALTER TABLE crawl_pages ADD COLUMN IF NOT EXISTS items_json TEXT`,
    `ALTER TABLE crawl_pages ADD COLUMN IF NOT EXISTS hash_snapshot TEXT`,
    `ALTER TABLE crawl_changes ADD COLUMN IF NOT EXISTS diff_json TEXT`,
    `ALTER TABLE crawl_pages ADD COLUMN IF NOT EXISTS raw_lines_json TEXT`,
    // версия способа подсчёта hash (при смене способа база страниц переучивается молча, без "изменилась")
    `ALTER TABLE crawl_pages ADD COLUMN IF NOT EXISTS hash_ver INTEGER`,
    // сколько обходов подряд страница отвечала 404/410 (удалённой считается только после нескольких)
    `ALTER TABLE crawl_pages ADD COLUMN IF NOT EXISTS missed_runs INTEGER DEFAULT 0`,
    // hash подозрительного резкого изменения: принимается, только если повторится в следующем обходе
    `ALTER TABLE crawl_pages ADD COLUMN IF NOT EXISTS pending_hash TEXT`,
  ];
  for (const sql of migrations) {
    await pool.query(sql);
  }

  await pool.query(`CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT)`);

  // Остаток билетов (type: "tickets"): история для графика и последнее состояние для уведомлений.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS ticket_samples (
      id SERIAL PRIMARY KEY,
      monitor_id TEXT NOT NULL,
      ts BIGINT NOT NULL,
      remaining INTEGER NOT NULL,
      sale_status TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_ticket_samples_monitor_ts ON ticket_samples(monitor_id, ts);
    CREATE TABLE IF NOT EXISTS ticket_state (
      monitor_id TEXT PRIMARY KEY,
      updated_ts BIGINT,
      last_remaining INTEGER,
      last_sale_status TEXT,
      low_notified INTEGER DEFAULT 0,
      notified_sale_status TEXT
    );
    ALTER TABLE ticket_state ADD COLUMN IF NOT EXISTS notified_remaining INTEGER;
    ALTER TABLE ticket_state ADD COLUMN IF NOT EXISTS prices_json TEXT;
    ALTER TABLE ticket_state ADD COLUMN IF NOT EXISTS known_json TEXT;
    ALTER TABLE ticket_state ADD COLUMN IF NOT EXISTS categories_json TEXT;
    ALTER TABLE ticket_state ADD COLUMN IF NOT EXISTS sales_json TEXT;
  `);

  console.log('[db] Postgres: схема инициализирована');
}

// Выбирает рабочую базу из списка, создаёт схему на всех живых и запускает пульс/копирование в запасные.
async function initDb() {
  await pool.start(applySchema);
}

function getDbStatus() { return pool.status(); }
function setDbSwitchHandler(fn) { pool.onSwitch = fn; }
async function recheckDbs() { return pool.recheck(); }
const dbs = pool; // операции с базами: switchTo, merge, replace, sync, job

// --- Экспорт для App Hub и очистка ---------------------------------------
// Control не обязан хранить историю вечно: App Hub забирает записи по курсору
// (id) и складывает у себя, а здесь старое чистится, чтобы бесплатная БД
// не упёрлась в лимит.

// "Эпоха" БД: случайный id, который создаётся один раз. Если базу пересоздали,
// id в таблицах начнутся заново — по смене эпохи хаб понимает, что курсоры
// нужно сбросить, а не молча терять записи.
async function getEpoch() {
  const row = await qOne(`SELECT value FROM meta WHERE key = 'epoch'`);
  if (row) return row.value;
  const epoch = require('crypto').randomBytes(8).toString('hex');
  await run(`INSERT INTO meta (key, value) VALUES ('epoch', ?) ON CONFLICT (key) DO NOTHING`, [epoch]);
  return (await qOne(`SELECT value FROM meta WHERE key = 'epoch'`)).value;
}

async function exportChecks(afterId, limit) {
  return q(
    `SELECT id, monitor_id, ts, ok, response_ms, status_code, error, content_ok, response_size
       FROM checks WHERE id > ? ORDER BY id LIMIT ?`,
    [afterId, limit]
  );
}

async function getMaxCheckId() {
  const row = await qOne(`SELECT COALESCE(MAX(id), 0) AS m FROM checks`);
  return Number(row.m);
}

// Инциденты меняются после создания (закрываются, получают результат
// восстановления), поэтому курсор по id тут не годится: отдаём всё, что
// началось/закончилось после since, плюс ещё открытые.
async function exportIncidents(sinceTs, limit) {
  return q(
    `SELECT id, monitor_id, started_at, ended_at, status, cause_category, cause_label,
            cause_explanation, cause_suggestion, last_error, checks_failed,
            recovery_attempted, recovery_provider, recovery_result
       FROM incidents
      WHERE started_at > ? OR ended_at > ? OR ended_at IS NULL
      ORDER BY id LIMIT ?`,
    [sinceTs, sinceTs, limit]
  );
}

async function exportCrawlChanges(afterId, limit) {
  return q(
    `SELECT id, monitor_id, url, ts, change_type, old_hash, new_hash, diff_summary
       FROM crawl_changes WHERE id > ? ORDER BY id LIMIT ?`,
    [afterId, limit]
  );
}

// Очистка: (1) у старых проверок выбрасываем тяжёлые JSON-колонки (заголовки,
// тайминги) — для графиков и аптайма они не нужны, а занимают большую часть
// места; (2) совсем старое удаляем. retentionDays <= 0 — не удалять ничего.
async function pruneOldData(retentionDays, slimAfterDays) {
  const day = 24 * 60 * 60 * 1000;
  const out = { slimmed: 0, checks: 0, crawlChanges: 0, incidents: 0, restarts: 0 };
  if (slimAfterDays > 0) {
    const r = await run(
      `UPDATE checks SET response_headers = NULL, timing_breakdown = NULL, bot_health = NULL
        WHERE ts < ? AND (response_headers IS NOT NULL OR timing_breakdown IS NOT NULL OR bot_health IS NOT NULL)`,
      [Date.now() - slimAfterDays * day]
    );
    out.slimmed = r.rowCount || 0;
  }
  if (retentionDays > 0) {
    const cutoff = Date.now() - retentionDays * day;
    out.checks = (await run(`DELETE FROM checks WHERE ts < ?`, [cutoff])).rowCount || 0;
    out.crawlChanges = (await run(`DELETE FROM crawl_changes WHERE ts < ?`, [cutoff])).rowCount || 0;
    out.incidents = (await run(`DELETE FROM incidents WHERE ended_at IS NOT NULL AND ended_at < ?`, [cutoff])).rowCount || 0;
    await run(`DELETE FROM ticket_samples WHERE ts < ?`, [cutoff]);
    out.restarts = (await run(`DELETE FROM restart_log WHERE ts < ?`, [cutoff])).rowCount || 0;
  }
  return out;
}

async function insertCheck(monitorId, ok, responseMs, statusCode, error, responseHeaders, contentOk, timing, botHealth, responseSize, sizeAnomaly) {
  await run(
    `INSERT INTO checks (monitor_id, ts, ok, response_ms, status_code, error, response_headers, content_ok, timing_breakdown, bot_health, response_size, size_anomaly)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      monitorId, Date.now(), ok ? 1 : 0, responseMs ?? null, statusCode ?? null, error ?? null,
      responseHeaders ? JSON.stringify(responseHeaders) : null,
      contentOk === undefined || contentOk === null ? null : (contentOk ? 1 : 0),
      timing ? JSON.stringify(timing) : null,
      botHealth ? JSON.stringify(botHealth) : null,
      responseSize ?? null,
      sizeAnomaly ? 1 : 0,
    ]
  );
}

async function getRecentResponseSizes(monitorId, limit) {
  const rows = await q(
    `SELECT response_size FROM checks WHERE monitor_id = ? AND ok = 1 AND response_size IS NOT NULL ORDER BY ts DESC LIMIT ?`,
    [monitorId, limit || 30]
  );
  return rows.map((r) => r.response_size);
}

async function getLastCheck(monitorId) {
  return qOne(`SELECT * FROM checks WHERE monitor_id = ? ORDER BY ts DESC LIMIT 1`, [monitorId]);
}

async function getHistory(monitorId, sinceTs) {
  return q(`SELECT * FROM checks WHERE monitor_id = ? AND ts >= ? ORDER BY ts ASC`, [monitorId, sinceTs]);
}

async function getHistoryAggregated(monitorId, sinceTs, bucketMinutes) {
  const bucketMs = bucketMinutes * 60 * 1000;
  const rows = await q(`SELECT * FROM checks WHERE monitor_id = ? AND ts >= ? ORDER BY ts ASC`, [monitorId, sinceTs]);

  const buckets = new Map();
  for (const row of rows) {
    const bucketKey = Math.floor(row.ts / bucketMs) * bucketMs;
    if (!buckets.has(bucketKey)) {
      buckets.set(bucketKey, { ts: bucketKey, sumMs: 0, count: 0, total: 0, okCount: 0, lastError: null });
    }
    const b = buckets.get(bucketKey);
    if (row.response_ms !== null) {
      b.sumMs += row.response_ms;
      b.count += 1;
    }
    b.total += 1;
    if (row.ok) b.okCount += 1;
    if (!row.ok) b.lastError = row.error;
  }

  return [...buckets.values()]
    .sort((a, b) => a.ts - b.ts)
    .map((b) => ({
      ts: b.ts,
      response_ms: b.count ? Math.round(b.sumMs / b.count) : null,
      ok: b.okCount === b.total ? 1 : 0,
      error: b.lastError,
    }));
}

async function getUptimePercent(monitorId, sinceTs) {
  const row = await qOne(
    `SELECT COUNT(*) as total, SUM(ok) as up FROM checks WHERE monitor_id = ? AND ts >= ?`,
    [monitorId, sinceTs]
  );
  if (!row || !row.total) return null;
  return Math.round((Number(row.up) / Number(row.total)) * 10000) / 100;
}

async function getResponseStats(monitorId, sinceTs) {
  const row = await qOne(
    `SELECT AVG(response_ms) as avg, MIN(response_ms) as min, MAX(response_ms) as max
     FROM checks WHERE monitor_id = ? AND ts >= ? AND ok = 1`,
    [monitorId, sinceTs]
  );
  return {
    avg: row && row.avg !== null ? Math.round(row.avg) : null,
    min: row ? row.min ?? null : null,
    max: row ? row.max ?? null : null,
  };
}

async function getHourlyResponseBuckets(monitorId, sinceTs) {
  // Только успешные проверки — падения не должны искажать картину задержки,
  // для них уже есть отдельный incident lifecycle.
  const rows = await q(
    `SELECT ts, response_ms FROM checks WHERE monitor_id = ? AND ts >= ? AND ok = 1 AND response_ms IS NOT NULL ORDER BY ts ASC`,
    [monitorId, sinceTs]
  );
  const bucketMs = 60 * 60 * 1000;
  const buckets = new Map();
  for (const row of rows) {
    const key = Math.floor(row.ts / bucketMs) * bucketMs;
    if (!buckets.has(key)) buckets.set(key, { ts: key, sum: 0, count: 0 });
    const b = buckets.get(key);
    b.sum += row.response_ms;
    b.count += 1;
  }
  return [...buckets.values()]
    .sort((a, b) => a.ts - b.ts)
    .map((b) => ({ ts: b.ts, avgMs: Math.round(b.sum / b.count), count: b.count }));
}

async function getTrendState(monitorId) {
  return qOne(`SELECT * FROM trend_state WHERE monitor_id = ?`, [monitorId]);
}

async function upsertTrendState(monitorId, ts, baselineMs, ratio) {
  await run(
    `INSERT INTO trend_state (monitor_id, last_notified_ts, baseline_ms, last_ratio) VALUES (?, ?, ?, ?)
     ON CONFLICT(monitor_id) DO UPDATE SET last_notified_ts = excluded.last_notified_ts, baseline_ms = excluded.baseline_ms, last_ratio = excluded.last_ratio`,
    [monitorId, ts, baselineMs, ratio]
  );
}

async function clearTrendState(monitorId) {
  await run(`DELETE FROM trend_state WHERE monitor_id = ?`, [monitorId]);
}

async function getBotQueueState(monitorId) {
  return qOne(`SELECT * FROM bot_queue_state WHERE monitor_id = ?`, [monitorId]);
}

async function upsertBotQueueState(monitorId, ts, pendingCount) {
  await run(
    `INSERT INTO bot_queue_state (monitor_id, last_notified_ts, last_pending_count) VALUES (?, ?, ?)
     ON CONFLICT(monitor_id) DO UPDATE SET last_notified_ts = excluded.last_notified_ts, last_pending_count = excluded.last_pending_count`,
    [monitorId, ts, pendingCount]
  );
}

async function clearBotQueueState(monitorId) {
  await run(`DELETE FROM bot_queue_state WHERE monitor_id = ?`, [monitorId]);
}

// --- Остаток билетов ---

async function getTicketState(monitorId) {
  return qOne(`SELECT * FROM ticket_state WHERE monitor_id = ?`, [monitorId]);
}

async function setTicketState(monitorId, s) {
  await run(
    `INSERT INTO ticket_state (monitor_id, updated_ts, last_remaining, last_sale_status, low_notified, notified_sale_status, notified_remaining, prices_json, known_json, sales_json)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(monitor_id) DO UPDATE SET updated_ts = excluded.updated_ts, last_remaining = excluded.last_remaining,
       last_sale_status = excluded.last_sale_status, low_notified = excluded.low_notified,
       notified_sale_status = excluded.notified_sale_status, notified_remaining = excluded.notified_remaining,
       prices_json = excluded.prices_json, known_json = excluded.known_json, sales_json = excluded.sales_json`,
    [monitorId, s.ts, s.remaining, s.saleStatus, s.lowNotified || 0, s.notifiedSaleStatus ?? null, s.notifiedRemaining ?? null, s.pricesJson ?? null, s.knownJson ?? null, s.salesJson ?? null]
  );
}

async function setTicketCategories(monitorId, json) {
  await run(
    `INSERT INTO ticket_state (monitor_id, categories_json) VALUES (?, ?)
     ON CONFLICT(monitor_id) DO UPDATE SET categories_json = excluded.categories_json`,
    [monitorId, json]
  );
}

async function addTicketSample(monitorId, ts, remaining, saleStatus) {
  await run(`INSERT INTO ticket_samples (monitor_id, ts, remaining, sale_status) VALUES (?, ?, ?, ?)`, [monitorId, ts, remaining, saleStatus]);
}

async function getLastTicketSample(monitorId) {
  return qOne(`SELECT ts, remaining, sale_status FROM ticket_samples WHERE monitor_id = ? ORDER BY ts DESC, id DESC LIMIT 1`, [monitorId]);
}

// Точки за период плюс одна последняя до него: без неё график начинался бы с пустоты.
async function getTicketSamples(monitorId, since) {
  const before = await qOne(`SELECT ts, remaining, sale_status FROM ticket_samples WHERE monitor_id = ? AND ts < ? ORDER BY ts DESC, id DESC LIMIT 1`, [monitorId, since]);
  const rows = await q(`SELECT ts, remaining, sale_status FROM ticket_samples WHERE monitor_id = ? AND ts >= ? ORDER BY ts, id`, [monitorId, since]);
  return before ? [{ ...before, ts: since }, ...rows] : rows;
}

async function clearTicketData(monitorId) {
  await run(`DELETE FROM ticket_samples WHERE monitor_id = ?`, [monitorId]);
  await run(`DELETE FROM ticket_state WHERE monitor_id = ?`, [monitorId]);
}

// --- Activity / inactivity digest state ---
// Одна строка с фиксированным id='dashboard' — активность отслеживается
// глобально для всего дашборда, не по монитору и не по пользователю
// (авторизация тут одна общая, отдельных аккаунтов нет).

async function getActivityState() {
  const row = await qOne(`SELECT * FROM activity_state WHERE id = 'dashboard'`);
  if (row) return row;
  // Инициализация при первом запуске — считаем, что активность была только что,
  // чтобы отчёт не улетел сразу после деплоя, пока никто ничего не трогал.
  const now = Date.now();
  await run(
    `INSERT INTO activity_state (id, last_activity_ts, last_report_sent_ts, last_report_covers_from) VALUES ('dashboard', ?, NULL, ?)`,
    [now, now]
  );
  return { id: 'dashboard', last_activity_ts: now, last_report_sent_ts: null, last_report_covers_from: now };
}

async function touchActivity(ts) {
  // upsert одной строки
  await run(
    `INSERT INTO activity_state (id, last_activity_ts, last_report_sent_ts, last_report_covers_from) VALUES ('dashboard', ?, NULL, ?)
     ON CONFLICT(id) DO UPDATE SET last_activity_ts = excluded.last_activity_ts`,
    [ts, ts]
  );
}

async function markReportSent(ts, coversFrom) {
  await run(
    `UPDATE activity_state SET last_report_sent_ts = ?, last_report_covers_from = ? WHERE id = 'dashboard'`,
    [ts, coversFrom]
  );
}

async function getDailyUptime(monitorId, days) {
  const since = Date.now() - days * 24 * 60 * 60 * 1000;
  const rows = await q(
    `SELECT to_char(to_timestamp(ts / 1000), 'YYYY-MM-DD') as day, COUNT(*) as total, SUM(ok) as up
     FROM checks WHERE monitor_id = ? AND ts >= ? GROUP BY day ORDER BY day ASC`,
    [monitorId, since]
  );
  return rows.map((r) => ({
    day: r.day,
    uptime: r.total ? Math.round((Number(r.up) / Number(r.total)) * 10000) / 100 : null,
  }));
}

async function getMonitorSummary(monitorId, sinceTs) {
  const uptimeRow = await qOne(
    `SELECT COUNT(*) as total, SUM(ok) as up FROM checks WHERE monitor_id = ? AND ts >= ?`,
    [monitorId, sinceTs]
  );
  const respRow = await qOne(
    `SELECT AVG(response_ms) as avg FROM checks WHERE monitor_id = ? AND ts >= ? AND ok = 1`,
    [monitorId, sinceTs]
  );
  const incidentsCountRow = await qOne(
    `SELECT COUNT(*) as cnt FROM incidents WHERE monitor_id = ? AND started_at >= ?`,
    [monitorId, sinceTs]
  );

  return {
    uptime: uptimeRow && uptimeRow.total ? Math.round((Number(uptimeRow.up) / Number(uptimeRow.total)) * 10000) / 100 : null,
    avgResponseMs: respRow && respRow.avg !== null ? Math.round(respRow.avg) : null,
    incidentsCount: incidentsCountRow ? Number(incidentsCountRow.cnt) : 0,
  };
}

async function getState(monitorId) {
  return qOne(`SELECT * FROM monitor_state WHERE monitor_id = ?`, [monitorId]);
}

async function updateMonitorState(monitorId, ok) {
  const prev = await getState(monitorId);
  const prevStatus = prev ? prev.last_status : 'unknown';
  const newStatus = ok ? 'up' : 'down';
  const consecutiveFails = ok ? 0 : (prev ? (prev.consecutive_fails || 0) : 0) + 1;
  const restartAttempted = ok ? 0 : (prev ? (prev.restart_attempted || 0) : 0);
  const recoveryAttempts = ok ? 0 : (prev ? (prev.recovery_attempts || 0) : 0);
  const recoveryExhaustedNotified = ok ? 0 : (prev ? (prev.recovery_exhausted_notified || 0) : 0);
  const statusChanged = prevStatus !== newStatus;
  const lastChangeTs = statusChanged ? Date.now() : (prev ? prev.last_change_ts : Date.now());

  await run(
    `INSERT INTO monitor_state (monitor_id, last_status, last_change_ts, consecutive_fails, restart_attempted, recovery_attempts, recovery_exhausted_notified)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(monitor_id) DO UPDATE SET
       last_status = excluded.last_status,
       last_change_ts = ?,
       consecutive_fails = excluded.consecutive_fails,
       restart_attempted = excluded.restart_attempted,
       recovery_attempts = excluded.recovery_attempts,
       recovery_exhausted_notified = excluded.recovery_exhausted_notified`,
    [monitorId, newStatus, Date.now(), consecutiveFails, restartAttempted, recoveryAttempts, recoveryExhaustedNotified, lastChangeTs]
  );

  return { prevStatus, newStatus, statusChanged, consecutiveFails, restartAttempted, recoveryAttempts, recoveryExhaustedNotified };
}

async function markRestartAttempted(monitorId) {
  await run(`UPDATE monitor_state SET restart_attempted = 1 WHERE monitor_id = ?`, [monitorId]);
}

async function incrementRecoveryAttempts(monitorId) {
  await run(`UPDATE monitor_state SET recovery_attempts = recovery_attempts + 1 WHERE monitor_id = ?`, [monitorId]);
}

async function markRecoveryExhaustedNotified(monitorId) {
  await run(`UPDATE monitor_state SET recovery_exhausted_notified = 1 WHERE monitor_id = ?`, [monitorId]);
}

async function setSSLStatus(monitorId, valid, expiresAt, daysLeft, error) {
  await run(
    `INSERT INTO ssl_status (monitor_id, valid, expires_at, days_left, checked_at, error)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(monitor_id) DO UPDATE SET
       valid = excluded.valid, expires_at = excluded.expires_at, days_left = excluded.days_left,
       checked_at = excluded.checked_at, error = excluded.error`,
    [monitorId, valid ? 1 : 0, expiresAt ?? null, daysLeft ?? null, Date.now(), error ?? null]
  );
}

async function getSSLStatus(monitorId) {
  return qOne(`SELECT * FROM ssl_status WHERE monitor_id = ?`, [monitorId]);
}

async function setDomainStatus(monitorId, domain, valid, expiresAt, daysLeft, error) {
  await run(
    `INSERT INTO domain_status (monitor_id, domain, valid, expires_at, days_left, checked_at, error)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(monitor_id) DO UPDATE SET
       domain = excluded.domain, valid = excluded.valid, expires_at = excluded.expires_at, days_left = excluded.days_left,
       checked_at = excluded.checked_at, error = excluded.error`,
    [monitorId, domain ?? null, valid ? 1 : 0, expiresAt ?? null, daysLeft ?? null, Date.now(), error ?? null]
  );
}

async function getDomainStatus(monitorId) {
  return qOne(`SELECT * FROM domain_status WHERE monitor_id = ?`, [monitorId]);
}

async function logRestartAttempt(monitorId, success, error, incidentId) {
  await run(
    `INSERT INTO restart_log (monitor_id, ts, success, error, incident_id) VALUES (?, ?, ?, ?, ?)`,
    [monitorId, Date.now(), success ? 1 : 0, error ?? null, incidentId ?? null]
  );
}

async function getRestartLog(monitorId, limit) {
  return q(`SELECT * FROM restart_log WHERE monitor_id = ? ORDER BY ts DESC LIMIT ?`, [monitorId, limit || 10]);
}

async function countRecentRestarts(monitorId, sinceTs) {
  const row = await qOne(`SELECT COUNT(*) as cnt FROM restart_log WHERE monitor_id = ? AND ts >= ?`, [monitorId, sinceTs]);
  return row ? Number(row.cnt) : 0;
}

async function saveMultiLocationResult(monitorId, results) {
  await run(
    `INSERT INTO multi_location_results (monitor_id, ts, results_json)
     VALUES (?, ?, ?)
     ON CONFLICT(monitor_id) DO UPDATE SET ts = excluded.ts, results_json = excluded.results_json`,
    [monitorId, Date.now(), JSON.stringify(results)]
  );
}

async function getMultiLocationResult(monitorId) {
  const row = await qOne(`SELECT * FROM multi_location_results WHERE monitor_id = ?`, [monitorId]);
  if (!row) return null;
  return { ts: row.ts, results: JSON.parse(row.results_json) };
}

async function openIncident(monitorId, startedAt, causeCategory, causeLabel, causeExplanation, causeSuggestion, error) {
  // pg не даёт lastInsertRowid как @libsql/client/better-sqlite3 — берём id
  // явным RETURNING вместо этого.
  const info = await run(
    `INSERT INTO incidents (monitor_id, started_at, status, cause_category, cause_label, cause_explanation, cause_suggestion, last_error, checks_failed)
     VALUES (?, ?, 'ongoing', ?, ?, ?, ?, ?, 1)
     RETURNING id`,
    [monitorId, startedAt, causeCategory ?? null, causeLabel ?? null, causeExplanation ?? null, causeSuggestion ?? null, error ?? null]
  );
  const incidentId = Number(info.rows[0].id);
  await run(`UPDATE monitor_state SET current_incident_id = ? WHERE monitor_id = ?`, [incidentId, monitorId]);
  return incidentId;
}

async function saveIncidentEvidence(incidentId, evidence) {
  if (!incidentId) return;
  await run(`UPDATE incidents SET evidence_json = ? WHERE id = ?`, [JSON.stringify(evidence), incidentId]);
}

async function getIncidentEvidence(incidentId) {
  if (!incidentId) return null;
  const row = await qOne(`SELECT evidence_json FROM incidents WHERE id = ?`, [incidentId]);
  if (!row || !row.evidence_json) return null;
  try {
    return JSON.parse(row.evidence_json);
  } catch (e) {
    return null;
  }
}

async function incrementIncidentChecks(incidentId, error) {
  if (!incidentId) return;
  await run(`UPDATE incidents SET checks_failed = checks_failed + 1, last_error = ? WHERE id = ?`, [error ?? null, incidentId]);
}

async function closeIncident(monitorId, incidentId, endedAt) {
  if (!incidentId) return;
  await run(`UPDATE incidents SET status = 'recovered', ended_at = ? WHERE id = ?`, [endedAt, incidentId]);
  await run(`UPDATE monitor_state SET current_incident_id = NULL WHERE monitor_id = ?`, [monitorId]);
}

// Ручное закрытие зависшего инцидента из UI (кнопка "закрыть вручную" на
// ONGOING-инциденте). В отличие от closeIncident() выше, не трогает
// monitor_state.current_incident_id — тот мог уже указывать на другой,
// более свежий инцидент, если баг/рассинхрон случился давно и монитор с тех
// пор успел упасть и подняться заново. Дополнительно проверяем monitor_id,
// чтобы нельзя было закрыть чужой инцидент, дёрнув другой id в запросе.
async function closeIncidentManually(monitorId, incidentId) {
  const row = await qOne(`SELECT id FROM incidents WHERE id = ? AND monitor_id = ? AND status != 'recovered'`, [incidentId, monitorId]);
  if (!row) return false;
  await run(`UPDATE incidents SET status = 'recovered', ended_at = ? WHERE id = ?`, [Date.now(), incidentId]);
  // Если это и есть текущий "висящий" инцидент монитора — снимаем ссылку,
  // иначе следующий реальный сбой не сможет открыть новый инцидент.
  await run(`UPDATE monitor_state SET current_incident_id = NULL WHERE monitor_id = ? AND current_incident_id = ?`, [monitorId, incidentId]);
  return true;
}

async function markIncidentNotified(incidentId) {
  if (!incidentId) return;
  await run(`UPDATE incidents SET notification_sent = 1 WHERE id = ?`, [incidentId]);
}

async function markIncidentRecovery(incidentId, provider, result) {
  if (!incidentId) return;
  await run(`UPDATE incidents SET recovery_attempted = 1, recovery_provider = ?, recovery_result = ? WHERE id = ?`, [provider, result, incidentId]);
}

async function getIncidentsForMonitor(monitorId, sinceTs, limit) {
  return q(`SELECT * FROM incidents WHERE monitor_id = ? AND started_at >= ? ORDER BY started_at DESC LIMIT ?`, [monitorId, sinceTs, limit || 50]);
}

// Все инциденты по всем мониторам за период — нужно для ночного/inactivity
// дайджеста, где сводка строится сразу по всей системе, а не по одному
// монитору.
async function getAllIncidentsSince(sinceTs) {
  return q(`SELECT * FROM incidents WHERE started_at >= ? ORDER BY started_at ASC`, [sinceTs]);
}

// --- Flapping detection ---
// Использует уже существующую таблицу incidents — просто считает, сколько
// отдельных падений было у монитора за последнее время. Ничего нового
// собирать не нужно.

async function countRecentIncidents(monitorId, sinceTs) {
  const row = await qOne(`SELECT COUNT(*) as cnt FROM incidents WHERE monitor_id = ? AND started_at >= ?`, [monitorId, sinceTs]);
  return row ? Number(row.cnt) : 0;
}

async function markFlappingNotified(monitorId) {
  await run(`UPDATE monitor_state SET last_flapping_notified_ts = ? WHERE monitor_id = ?`, [Date.now(), monitorId]);
}

async function setFlappingActive(monitorId, active) {
  await run(`UPDATE monitor_state SET flapping_active = ? WHERE monitor_id = ?`, [active ? 1 : 0, monitorId]);
}

// --- Конфигурация мониторов (для UI управления, Этап 9) ---

async function getAllMonitorConfigs() {
  const rows = await q(`SELECT * FROM monitor_configs ORDER BY created_at ASC`);
  return rows.map((r) => JSON.parse(r.config_json));
}

async function upsertMonitorConfig(id, configObj) {
  const now = Date.now();
  const existing = await qOne(`SELECT created_at FROM monitor_configs WHERE id = ?`, [id]);
  await run(
    `INSERT INTO monitor_configs (id, config_json, created_at, updated_at)
     VALUES (?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET config_json = excluded.config_json, updated_at = excluded.updated_at`,
    [id, JSON.stringify(configObj), existing ? existing.created_at : now, now]
  );
  pool.requestSync();
}

async function deleteMonitorConfig(id) {
  await run(`DELETE FROM monitor_configs WHERE id = ?`, [id]);
  pool.requestSync();
}

async function countMonitorConfigs() {
  const row = await qOne(`SELECT COUNT(*) as cnt FROM monitor_configs`);
  return row ? Number(row.cnt) : 0;
}

// --- Слежка за изменениями на сайте (краулер / "паутина") ---
// Каждая строка crawl_pages — одна обнаруженная страница монитора.
// content_hash сравнивается на каждом обходе, чтобы понять new/changed/unchanged.
// parent_url — от какой страницы её впервые нашли (для построения дерева-паутины).

async function getCrawlPages(monitorId) {
  return q(`SELECT * FROM crawl_pages WHERE monitor_id = ? ORDER BY depth ASC, first_seen_ts ASC`, [monitorId]);
}

async function upsertCrawlPage(monitorId, url, parentUrl, depth, title, statusCode, contentHash, contentLength, status, error, itemsJson, hashSnapshot, rawLinesJson, hashVer) {
  const now = Date.now();
  const existing = await qOne(`SELECT first_seen_ts, last_changed_ts FROM crawl_pages WHERE monitor_id = ? AND url = ?`, [monitorId, url]);
  const lastChangedTs = status === 'changed' || status === 'new' ? now : (existing ? existing.last_changed_ts : null);
  await run(
    `INSERT INTO crawl_pages (monitor_id, url, parent_url, depth, title, status_code, content_hash, content_length, status, first_seen_ts, last_checked_ts, last_changed_ts, error, items_json, hash_snapshot, raw_lines_json, hash_ver, missed_runs, pending_hash)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, NULL)
     ON CONFLICT(monitor_id, url) DO UPDATE SET
       parent_url = COALESCE(crawl_pages.parent_url, excluded.parent_url),
       depth = LEAST(crawl_pages.depth, excluded.depth),
       title = excluded.title,
       status_code = excluded.status_code,
       content_hash = excluded.content_hash,
       content_length = excluded.content_length,
       status = excluded.status,
       last_checked_ts = excluded.last_checked_ts,
       last_changed_ts = excluded.last_changed_ts,
       error = excluded.error,
       items_json = excluded.items_json,
       hash_snapshot = excluded.hash_snapshot,
       raw_lines_json = excluded.raw_lines_json,
       hash_ver = excluded.hash_ver,
       missed_runs = 0,
       pending_hash = NULL`,
    [monitorId, url, parentUrl ?? null, depth, title ?? null, statusCode ?? null, contentHash ?? null, contentLength ?? null, status, existing ? existing.first_seen_ts : now, now, lastChangedTs, error ?? null, itemsJson ?? null, hashSnapshot ?? null, rawLinesJson ?? null, hashVer ?? null]
  );
}

// Страница проверена, но состояние (hash, текст, снимок) трогать нельзя: ничего не изменилось, либо
// изменение не подтвердилось. Раньше любой сбой обнулял hash и текст страницы, и следующий удачный
// обход рапортовал "изменилась" на весь её размер.
async function touchCrawlPage(monitorId, url, statusCode, note) {
  await run(
    `UPDATE crawl_pages SET status = 'unchanged', status_code = ?, last_checked_ts = ?, error = ?, missed_runs = 0 WHERE monitor_id = ? AND url = ?`,
    [statusCode ?? null, Date.now(), note ?? null, monitorId, url]
  );
}

// Страница не загрузилась или ответила ошибкой: фиксируем ошибку, но НЕ стираем накопленное (hash, текст).
// Для ещё не известной страницы заводим строку-ошибку (например, битая ссылка на сайте).
async function touchCrawlPageError(monitorId, url, parentUrl, depth, statusCode, error) {
  const now = Date.now();
  const r = await run(
    `UPDATE crawl_pages SET status = CASE WHEN status = 'removed' THEN status ELSE 'error' END, status_code = ?, last_checked_ts = ?, error = ?
     WHERE monitor_id = ? AND url = ?`,
    [statusCode ?? null, now, error ?? null, monitorId, url]
  );
  if (!r.rowCount) {
    await run(
      `INSERT INTO crawl_pages (monitor_id, url, parent_url, depth, status, status_code, first_seen_ts, last_checked_ts, error, missed_runs)
       VALUES (?, ?, ?, ?, 'error', ?, ?, ?, ?, 0) ON CONFLICT(monitor_id, url) DO NOTHING`,
      [monitorId, url, parentUrl ?? null, depth, statusCode ?? null, now, now, error ?? null]
    );
  }
}

async function setCrawlPageMissed(monitorId, url, missedRuns, statusCode, error) {
  await run(
    `UPDATE crawl_pages SET status = 'error', status_code = ?, last_checked_ts = ?, error = ?, missed_runs = ? WHERE monitor_id = ? AND url = ?`,
    [statusCode ?? null, Date.now(), error ?? null, missedRuns, monitorId, url]
  );
}

async function setCrawlPagePending(monitorId, url, pendingHash, note) {
  await run(
    `UPDATE crawl_pages SET pending_hash = ?, status = 'unchanged', last_checked_ts = ?, error = ?, missed_runs = 0 WHERE monitor_id = ? AND url = ?`,
    [pendingHash ?? null, Date.now(), note ?? null, monitorId, url]
  );
}

async function markCrawlPageRemoved(monitorId, url, runTs, summary) {
  await run(`UPDATE crawl_pages SET status = 'removed', last_checked_ts = ?, last_changed_ts = ?, missed_runs = 0 WHERE monitor_id = ? AND url = ?`, [runTs, runTs, monitorId, url]);
  await insertCrawlChange(monitorId, url, runTs, 'removed', null, null, summary || 'Страница больше не найдена при обходе');
}

async function markCrawlPagesRemoved(monitorId, seenUrls, runTs) {
  if (!seenUrls.length) return;
  const rows = await q(`SELECT url FROM crawl_pages WHERE monitor_id = ? AND status != 'removed'`, [monitorId]);
  const seen = new Set(seenUrls);
  const toRemove = rows.map((r) => r.url).filter((u) => !seen.has(u));
  for (const url of toRemove) {
    await run(`UPDATE crawl_pages SET status = 'removed', last_checked_ts = ?, last_changed_ts = ? WHERE monitor_id = ? AND url = ?`, [runTs, runTs, monitorId, url]);
    await insertCrawlChange(monitorId, url, runTs, 'removed', null, null, 'Страница больше не найдена при обходе');
  }
  return toRemove;
}

async function insertCrawlChange(monitorId, url, ts, changeType, oldHash, newHash, diffSummary, diffJson) {
  await run(
    `INSERT INTO crawl_changes (monitor_id, url, ts, change_type, old_hash, new_hash, diff_summary, diff_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    [monitorId, url, ts, changeType, oldHash ?? null, newHash ?? null, diffSummary ?? null, diffJson ?? null]
  );
}

async function getCrawlChanges(monitorId, limit) {
  return q(`SELECT * FROM crawl_changes WHERE monitor_id = ? ORDER BY ts DESC LIMIT ?`, [monitorId, limit || 100]);
}

async function getCrawlChangeById(monitorId, changeId) {
  return qOne(`SELECT * FROM crawl_changes WHERE monitor_id = ? AND id = ?`, [monitorId, changeId]);
}

async function getCrawlState(monitorId) {
  return qOne(`SELECT * FROM crawl_state WHERE monitor_id = ?`, [monitorId]);
}

async function setCrawlState(monitorId, ts, status, pagesCount, truncated, debugLog) {
  await run(
    `INSERT INTO crawl_state (monitor_id, last_run_ts, last_run_status, pages_count, truncated, debug_log) VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(monitor_id) DO UPDATE SET last_run_ts = excluded.last_run_ts, last_run_status = excluded.last_run_status, pages_count = excluded.pages_count, truncated = excluded.truncated, debug_log = excluded.debug_log`,
    [monitorId, ts, status, pagesCount, truncated ? 1 : 0, debugLog ? JSON.stringify(debugLog) : null]
  );
}

async function clearCrawlData(monitorId) {
  await run(`DELETE FROM crawl_pages WHERE monitor_id = ?`, [monitorId]);
  await run(`DELETE FROM crawl_changes WHERE monitor_id = ?`, [monitorId]);
  await run(`DELETE FROM crawl_state WHERE monitor_id = ?`, [monitorId]);
  await run(`DELETE FROM crawl_images WHERE monitor_id = ?`, [monitorId]);
}

// --- Отслеживание картинок на страницах (часть слежки за изменениями) ---
// Отдельная таблица: одна строка = одна картинка на одной странице. Хэш
// самих байт картинки (не HTML) — так ловим замену афиши/фото даже если
// текст вокруг не менялся ни на символ.

async function getCrawlImage(monitorId, pageUrl, imgUrl) {
  return qOne(`SELECT * FROM crawl_images WHERE monitor_id = ? AND page_url = ? AND img_url = ?`, [monitorId, pageUrl, imgUrl]);
}

async function upsertCrawlImage(monitorId, pageUrl, imgUrl, contentHash, status, error) {
  const now = Date.now();
  const existing = await getCrawlImage(monitorId, pageUrl, imgUrl);
  const lastChangedTs = status === 'changed' || status === 'new' ? now : (existing ? existing.last_changed_ts : null);
  await run(
    `INSERT INTO crawl_images (monitor_id, page_url, img_url, content_hash, status, first_seen_ts, last_checked_ts, last_changed_ts, error)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(monitor_id, page_url, img_url) DO UPDATE SET
       content_hash = excluded.content_hash,
       status = excluded.status,
       last_checked_ts = excluded.last_checked_ts,
       last_changed_ts = excluded.last_changed_ts,
       error = excluded.error`,
    [monitorId, pageUrl, imgUrl, contentHash ?? null, status, existing ? existing.first_seen_ts : now, now, lastChangedTs, error ?? null]
  );
}

async function getCrawlImagesForPage(monitorId, pageUrl) {
  return q(`SELECT * FROM crawl_images WHERE monitor_id = ? AND page_url = ?`, [monitorId, pageUrl]);
}

module.exports = {
  initDb,
  dbs,
  getDbStatus,
  setDbSwitchHandler,
  recheckDbs,
  getEpoch,
  exportChecks,
  getMaxCheckId,
  exportIncidents,
  exportCrawlChanges,
  pruneOldData,
  insertCheck,
  getRecentResponseSizes,
  getLastCheck,
  getHistory,
  getHistoryAggregated,
  getUptimePercent,
  getResponseStats,
  getDailyUptime,
  getMonitorSummary,
  getState,
  updateMonitorState,
  markRestartAttempted,
  incrementRecoveryAttempts,
  markRecoveryExhaustedNotified,
  setSSLStatus,
  getSSLStatus,
  setDomainStatus,
  getDomainStatus,
  logRestartAttempt,
  getRestartLog,
  countRecentRestarts,
  saveMultiLocationResult,
  getMultiLocationResult,
  openIncident,
  saveIncidentEvidence,
  getIncidentEvidence,
  incrementIncidentChecks,
  closeIncident,
  closeIncidentManually,
  markIncidentNotified,
  markIncidentRecovery,
  getIncidentsForMonitor,
  countRecentIncidents,
  markFlappingNotified,
  setFlappingActive,
  getAllMonitorConfigs,
  upsertMonitorConfig,
  deleteMonitorConfig,
  countMonitorConfigs,
  getHourlyResponseBuckets,
  getTrendState,
  upsertTrendState,
  clearTrendState,
  getTicketState,
  setTicketState,
  setTicketCategories,
  addTicketSample,
  getLastTicketSample,
  getTicketSamples,
  clearTicketData,
  getBotQueueState,
  upsertBotQueueState,
  clearBotQueueState,
  getAllIncidentsSince,
  getActivityState,
  touchActivity,
  markReportSent,
  getCrawlPages,
  upsertCrawlPage,
  markCrawlPagesRemoved,
  touchCrawlPage,
  touchCrawlPageError,
  setCrawlPageMissed,
  setCrawlPagePending,
  markCrawlPageRemoved,
  insertCrawlChange,
  getCrawlChanges,
  getCrawlState,
  setCrawlState,
  clearCrawlData,
  getCrawlImage,
  upsertCrawlImage,
  getCrawlImagesForPage,
  getCrawlChangeById,
};
