// Пул Postgres с запасными базами.
//
// Зачем: бесплатная БД (Neon и т.п.) может "умереть" - упереться в лимит места или часов,
// быть приостановлена, недоступна по сети. Тогда Control продолжает работать на следующей базе из списка.
//
// Как задаются базы (по приоритету):
//   DATABASE_URL, DATABASE_URL_2, DATABASE_URL_3 ... DATABASE_URL_9
//   DATABASE_URLS - дополнительно, список через запятую / пробел / перевод строки
//
// Правила:
//  - работает одна "активная" база; остальные - запасные;
//  - если запрос упал по причине самой базы (нет соединения, таймаут, закончилось место/квота, остановлена,
//    только чтение), база на время считается нерабочей, активной становится следующая, запрос повторяется один раз;
//  - ошибки самих запросов (синтаксис, уникальность и т.п.) НЕ переключают базу;
//  - автоматического возврата назад нет: пока новая активная жива, пишем в неё (иначе данные разъехались бы);
//  - при старте выбирается база со свежим "пульсом" (meta.heartbeat пишется в активную раз в минуту), поэтому после
//    перезапуска Control не вернётся на устаревшую базу, которая ожила. DB_PREFER_PRIMARY=1 - всегда первая живая по списку;
//  - запасные базы - полные копии активной: раз в DB_SYNC_MINUTES минут (по умолчанию 10) и сразу после правки мониторов;
//  - если умершая база вернулась, строки, которые она не успела отдать, сначала забираются из неё, потом она снова становится копией;
//  - база со своей историей (не копия активной) никогда не перезаписывается сама: её данные объединяют кнопкой в панели.
// Само копирование - в dbsync.js.
const { Pool } = require('pg');
const S = require('./dbsync');

const HEARTBEAT_MS = 60 * 1000;
const SYNC_MS = Math.max(1, Number(process.env.DB_SYNC_MINUTES) || 10) * 60 * 1000;
const DOWN_COOLDOWN_MS = 5 * 60 * 1000;
const CONNECT_TIMEOUT_MS = 8000;
const QUERY_TIMEOUT_MS = 30000;

const DRAIN_TIMEOUT_MS = 15000;

function parseUrls(env) {
  const list = [];
  const add = (u) => { u = String(u || '').trim(); if (u && !list.includes(u)) list.push(u); };
  add(env.DATABASE_URL);
  for (let i = 2; i <= 9; i++) add(env[`DATABASE_URL_${i}`]);
  String(env.DATABASE_URLS || '').split(/[\s,]+/).forEach(add);
  return list;
}

// pg считает sslmode=require/prefer/verify-ca в строке подключения синонимом verify-full и перекрывает им настройку ssl:
// облачные базы с собственным центром сертификации (Aiven и др.) тогда падают с "self-signed certificate in certificate chain".
// Поэтому параметры ssl* из адреса убираем и задаём TLS сами: шифрование есть, цепочка не проверяется
// (так же было и раньше для Neon). sslmode=disable оставляет соединение без TLS.
function sslFromUrl(raw) {
  try {
    const u = new URL(raw);
    const mode = (u.searchParams.get('sslmode') || '').toLowerCase();
    for (const k of ['sslmode', 'sslrootcert', 'sslcert', 'sslkey', 'uselibpqcompat', 'sslcompat']) u.searchParams.delete(k);
    return { url: u.toString(), ssl: mode === 'disable' ? false : { rejectUnauthorized: false } };
  } catch {
    return { url: raw, ssl: { rejectUnauthorized: false } };
  }
}

function labelOf(url, i) {
  try { const u = new URL(url); return `#${i + 1} ${u.hostname}`; } catch { return `#${i + 1}`; }
}

// Ошибка "базы", а не запроса: имеет смысл пробовать другую базу.
function isInfraError(e) {
  if (!e) return false;
  const code = String(e.code || '');
  const msg = String(e.message || '');
  if (/^(ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|EPIPE|ECONNABORTED|EHOSTUNREACH|ENETUNREACH|CERT_|DEPTH_ZERO|SELF_SIGNED)/.test(code)) return true;
  if (/^(08|53|57P0|28|3D|25006)/.test(code)) return true; // соединение, ресурсы (диск, память, лимит подключений), остановка сервера, доступ, нет БД, только чтение
  return /connection terminated|timeout exceeded when trying to connect|connect ETIMEDOUT|Connection terminated|server closed the connection|too many (clients|connections)|quota|limit (has been )?exceeded|exceeded .*(limit|quota)|size limit|storage limit|compute time|project .*(suspend|disabled|deleted)|endpoint .*(disabled|suspend)|no space left|tenant or user not found|tenant\/user .*not found|max ?clients|read-only transaction|could not extend file/i.test(msg);
}

class FailoverPool {
  constructor(urls, opts = {}) {
    this.log = opts.log || ((...a) => console.log('[db]', ...a));
    this.onSwitch = null;
    this.onForeign = null;
    this.onData = null; // настройки мониторов могли измениться (после объединения)
    this.gate = null; // пока идёт плановый переход, запросы ждут
    this.inflight = 0;
    this.job = null; // идущая или последняя операция с базами
    this.busy = false;
    this.nodes = urls.map((url, i) => {
      const c = sslFromUrl(url);
      const pool = new Pool({
        connectionString: c.url,
        // Neon и большинство облачных Postgres требуют TLS (цепочка через их прокси)
        ssl: c.ssl,
        max: Number(process.env.DB_POOL_MAX) || 5,
        connectionTimeoutMillis: CONNECT_TIMEOUT_MS,
        query_timeout: QUERY_TIMEOUT_MS,
        idleTimeoutMillis: 30000,
      });
      // иначе ошибка на простаивающем соединении (Neon усыпил/оборвал) роняет весь процесс
      pool.on('error', (e) => this.log(`${labelOf(url, i)}: ошибка соединения: ${e.message}`));
      return { url, label: labelOf(url, i), pool, schemaOk: false, downUntil: 0, lastError: null, heartbeat: null, info: null, foreign: false };
    });
    this.active = this.nodes[0];
    this.applySchema = null;
    this.switching = null;
    this.timers = [];
  }

  // ---- запросы -------------------------------------------------------------
  async query(text, params) {
    let lastErr;
    for (let attempt = 0; attempt < this.nodes.length; attempt++) {
      while (this.gate) await this.gate;
      const node = this.active;
      this.inflight++;
      let released = false;
      const release = () => { if (!released) { released = true; this.inflight--; } };
      try {
        return await node.pool.query(text, params);
      } catch (e) {
        release();
        lastErr = e;
        if (this.nodes.length < 2 || !isInfraError(e)) throw e;
        const moved = await this._failover(node, e);
        if (!moved) throw e;
      } finally { release(); }
    }
    throw lastErr;
  }

  // ---- переключение ----------------------------------------------------------
  async _failover(failed, err) {
    if (this.active !== failed) return true; // уже переключились (параллельный запрос)
    if (this.switching) return this.switching;
    this.switching = (async () => {
      failed.downUntil = Date.now() + DOWN_COOLDOWN_MS;
      failed.lastError = String(err && err.message || err).slice(0, 300);
      this.log(`${failed.label} недоступна: ${failed.lastError}`);
      // сначала копии этой базы, базы со своей историей - в последнюю очередь
      const order = this.nodes.filter((n) => n !== failed).sort((a, b) => Number(a.foreign) - Number(b.foreign));
      for (const cand of order) {
        if (cand.downUntil > Date.now()) continue;
        try {
          await this._prepare(cand);
          await this._activate(cand);
          this.active = cand;
          this.log(`переключились на ${cand.label}`);
          await this._beat();
          if (this.onSwitch) { try { await this.onSwitch(failed, cand, err); } catch (e) { this.log('onSwitch:', e.message); } }
          return true;
        } catch (e) {
          cand.downUntil = Date.now() + DOWN_COOLDOWN_MS;
          cand.lastError = String(e.message || e).slice(0, 300);
          this.log(`${cand.label} тоже недоступна: ${cand.lastError}`);
        }
      }
      this.log('нет ни одной рабочей базы');
      return false;
    })().finally(() => { this.switching = null; });
    return this.switching;
  }

  // проверить соединение и создать схему (один раз для базы)
  async _prepare(node) {
    await node.pool.query('SELECT 1');
    if (!node.schemaOk && this.applySchema) {
      await this.applySchema(node.pool);
      node.schemaOk = true;
    }
  }

  // База начинает принимать записи. Если она была копией, старая база могла успеть записать ещё несколько строк:
  // пропускаем отрезок id, чтобы новые строки с ними не столкнулись.
  async _activate(node) {
    const meta = await S.getMeta(node.pool);
    if (meta.role === 'replica') await S.setSequences(node.pool, S.SEQ_GAP);
    await S.setMeta(node.pool, 'role', 'active');
    await S.ensureEpoch(node.pool);
    node.foreign = false;
  }

  // ---- старт -----------------------------------------------------------------
  async start(applySchema) {
    this.applySchema = applySchema;
    const probes = await Promise.all(this.nodes.map(async (node) => {
      try {
        await node.pool.query('SELECT 1');
        node.heartbeat = 0;
        try {
          const m = await S.getMeta(node.pool);
          node.heartbeat = Number(m.heartbeat) || 0;
          node.epoch = m.epoch || null;
          node.monitors = Number((await node.pool.query(`SELECT count(*)::int AS c FROM monitor_configs`)).rows[0].c);
        } catch { /* таблиц ещё нет: свежая база */ }
        return { node, ok: true };
      } catch (e) {
        node.downUntil = Date.now() + DOWN_COOLDOWN_MS;
        node.lastError = String(e.message || e).slice(0, 300);
        this.log(`${node.label} недоступна при старте: ${node.lastError}`);
        return { node, ok: false };
      }
    }));
    const alive = probes.filter((p) => p.ok).map((p) => p.node);
    if (!alive.length) {
      // ни одна не ответила: работаем как раньше, ошибки покажет первый запрос
      this.active = this.nodes[0];
      this.nodes.forEach((n) => { n.downUntil = 0; });
      this.log('ни одна база не ответила при старте');
      const why = this.nodes.map((n) => `${n.label}: ${n.lastError}`).join('; ');
      throw new Error(`Ни одна база данных не отвечает. ${why}`);
    }
    const preferPrimary = /^(1|true|yes)$/i.test(process.env.DB_PREFER_PRIMARY || '');
    let best = alive[0];
    if (!preferPrimary) for (const n of alive) if ((n.heartbeat || 0) > (best.heartbeat || 0)) best = n;
    // Пустая база не должна победить базу с мониторами, если это не её же копия
    if (!preferPrimary && !best.monitors) {
      const full = alive.filter((n) => n.monitors && (!best.epoch || n.epoch !== best.epoch)).sort((a, b) => (b.heartbeat || 0) - (a.heartbeat || 0))[0];
      if (full) best = full;
    }
    this.active = best;
    // схема на всех живых базах (запасные должны быть готовы заранее)
    for (const n of alive) {
      try { await this._prepare(n); } catch (e) { n.downUntil = Date.now() + DOWN_COOLDOWN_MS; n.lastError = String(e.message || e).slice(0, 300); this.log(`${n.label}: схема не создана: ${n.lastError}`); }
    }
    if (this.active.downUntil > Date.now()) { // схему на выбранной создать не удалось: берём любую готовую
      const ok = alive.find((n) => n.schemaOk);
      if (ok) this.active = ok;
    }
    await this._activate(this.active);
    this.log(`активная база: ${this.active.label}; всего баз: ${this.nodes.length}`);
    await this._beat();
    this._timers();
    this.sync().catch((e) => this.log('синхронизация:', e.message));
  }

  _timers() {
    const t1 = setInterval(() => this._beat().catch(() => {}), HEARTBEAT_MS);
    const t2 = setInterval(() => this.sync().catch((e) => this.log('синхронизация:', e.message)), SYNC_MS);
    t1.unref(); t2.unref();
    this.timers.push(t1, t2);
  }

  // "пульс": запись во включённую базу раз в минуту; заодно ловит смерть базы, пока Control простаивает
  async _beat() {
    try {
      const now = String(Date.now());
      await this.query(`INSERT INTO meta (key, value) VALUES ('heartbeat', $1) ON CONFLICT (key) DO UPDATE SET value = excluded.value`, [now]);
      this.active.heartbeat = Number(now);
    } catch (e) { this.log('пульс не записан:', e.message); }
  }

  // ---- копии, переход и объединение ---------------------------------------------
  // Одновременно идёт только одна операция. Повторный вызов sync во время другой операции просто пропускается.
  async _exclusive(kind, node, fn) {
    if (this.busy) { const e = new Error('Сейчас уже идёт операция с базами, подождите её окончания'); e.busy = true; throw e; }
    this.busy = true;
    const job = { kind, label: node ? node.label : null, step: null, rows: 0, startedAt: Date.now(), finishedAt: null, error: null, result: null };
    if (kind !== 'sync') this.job = job;
    try {
      job.result = await fn(job);
      return job.result;
    } catch (e) {
      job.error = String(e.message || e).slice(0, 300);
      throw e;
    } finally {
      job.finishedAt = Date.now();
      this.busy = false;
    }
  }

  _opts(src, job) {
    return {
      check: () => { if (this.active !== src) throw new Error('активная база сменилась во время копирования'); },
      progress: (table, rows) => { if (job) { job.step = table; job.rows = rows; } },
    };
  }

  // Сделать dst копией активной базы. false - у dst своя история, её не трогаем.
  async _replicate(src, dst, job) {
    await this._prepare(dst);
    const epoch = await S.ensureEpoch(src.pool);
    let info = await S.describe(dst.pool);
    if (info.epoch !== epoch) {
      const own = info.checks || info.incidents;
      const ids = new Set((await src.pool.query(`SELECT id FROM monitor_configs`)).rows.map((r) => r.id));
      if (own || info.monitorIds.some((id) => !ids.has(id))) {
        const isNew = !dst.foreign;
        dst.foreign = true;
        dst.info = { ...info, newMonitors: info.monitorIds.filter((id) => !ids.has(id)).length };
        if (isNew && this.onForeign) { try { await this.onForeign(dst, dst.info); } catch (e) { this.log('onForeign:', e.message); } }
        return false;
      }
      await this._makeReplica(src, dst, epoch);
    } else if (info.role !== 'replica') {
      // эта база сама была активной: сначала забираем то, что есть только в ней
      const n = await S.pullUnique(src.pool, dst.pool, this._opts(src, job));
      if (n) this.log(`${dst.label}: возвращено строк, которых не хватало: ${n}`);
      await S.setMeta(dst.pool, 'role', 'replica');
    }
    dst.foreign = false;
    await S.mirror(src.pool, dst.pool, this._opts(src, job));
    // копия не должна при перезапуске выглядеть старее базы с давно остановившимся пульсом
    await S.setMeta(dst.pool, 'heartbeat', Math.max(0, (src.heartbeat || Date.now()) - 1));
    dst.info = await S.describe(dst.pool);
    dst.lastSync = Date.now();
    dst.lastError = null;
    return true;
  }

  async _makeReplica(src, dst, epoch) {
    await S.wipe(dst.pool);
    await S.setMeta(dst.pool, 'role', 'replica');
    await S.setMeta(dst.pool, 'epoch', epoch);
  }

  // Плановое копирование во все запасные
  async sync() {
    if (this.busy) return { copied: 0, skipped: true };
    return this._exclusive('sync', null, async (job) => {
      const src = this.active;
      let ok = 0;
      for (const dst of this.nodes) {
        if (dst === src || dst.downUntil > Date.now()) continue;
        if (this.active !== src) break;
        try {
          if (await this._replicate(src, dst, job)) ok++;
        } catch (e) {
          dst.lastError = String(e.message || e).slice(0, 300);
          if (isInfraError(e)) dst.downUntil = Date.now() + DOWN_COOLDOWN_MS;
          this.log(`копирование в ${dst.label}: ${dst.lastError}`);
        }
      }
      if (this.active === src) src.info = await S.describe(src.pool);
      return { copied: ok };
    });
  }

  // После правки мониторов: не ждать планового копирования, чтобы при сбое не потерять правку
  requestSync() {
    if (this.nodes.length < 2) return;
    clearTimeout(this.syncSoon);
    this.syncSoon = setTimeout(() => {
      if (this.busy) return this.requestSync();
      this.sync().catch((e) => this.log('синхронизация:', e.message));
    }, 3000);
    this.syncSoon.unref();
  }

  _node(index) {
    const node = this.nodes[index];
    if (!node) throw new Error('Такой базы нет');
    if (node === this.active) throw new Error('Эта база уже активна');
    return node;
  }

  // Переход без потерь: копия, короткая пауза записи, докопирование последних строк, сверка, переключение.
  async switchTo(index) {
    const dst = this._node(index);
    return this._exclusive('switch', dst, async (job) => {
      const src = this.active;
      job.step = 'копирование';
      if (!(await this._replicate(src, dst, job))) throw new Error('В этой базе своя история. Сначала объедините данные');
      let open;
      this.gate = new Promise((resolve) => { open = resolve; });
      try {
        job.step = 'проверка';
        const until = Date.now() + DRAIN_TIMEOUT_MS;
        while (this.inflight > 0) {
          if (Date.now() > until) throw new Error('Не дождались окончания текущих запросов, переход отменён');
          await new Promise((r) => setTimeout(r, 50));
        }
        if (this.active !== src) throw new Error('Активная база сменилась сама, переход отменён');
        await S.mirror(src.pool, dst.pool, this._opts(src, null));
        if (!(await S.sameHistory(src.pool, dst.pool))) throw new Error('Копия не совпала с оригиналом, переход отменён');
        await S.setSequences(dst.pool, 0);
        await S.setMeta(dst.pool, 'role', 'active');
        await S.setMeta(dst.pool, 'heartbeat', Date.now() + 1000); // при перезапуске выберется именно она
        this.active = dst;
        dst.heartbeat = Date.now();
        src.lastSync = Date.now(); // сверка выше показала, что базы совпадают
        try { await S.setMeta(src.pool, 'role', 'replica'); } catch (e) { this.log(`${src.label}: роль не обновлена: ${e.message}`); }
      } finally { this.gate = null; open(); }
      this.requestSync();
      this.log(`плановый переход: ${src.label} -> ${dst.label}`);
      return { from: src.label, to: dst.label };
    });
  }

  // Забрать данные из базы со своей историей в активную, затем сделать её копией. Активная ничего не теряет.
  async merge(index) {
    const node = this._node(index);
    return this._exclusive('merge', node, async (job) => {
      const src = this.active;
      await this._prepare(node);
      const epoch = await S.ensureEpoch(src.pool);
      if ((await S.getMeta(node.pool)).epoch === epoch) { await this._replicate(src, node, job); return { rows: 0, monitors: [] }; }
      const res = await S.importForeign(src.pool, node.pool, this._opts(src, job));
      if (this.onData) await this.onData();
      this._opts(src, null).check();
      await this._makeReplica(src, node, epoch);
      await this._replicate(src, node, job);
      this.log(`${node.label}: данные объединены, строк ${res.rows}, мониторов ${res.monitors.length}`);
      return res;
    });
  }

  // Отказаться от данных в запасной базе: стереть их и сделать её копией активной
  async replace(index) {
    const node = this._node(index);
    return this._exclusive('replace', node, async (job) => {
      const src = this.active;
      await this._prepare(node);
      await this._makeReplica(src, node, await S.ensureEpoch(src.pool));
      await this._replicate(src, node, job);
      return {};
    });
  }

  status() {
    const now = Date.now();
    return this.nodes.map((n, index) => ({
      index,
      label: n.label,
      active: n === this.active,
      state: n === this.active ? 'active' : n.downUntil > now ? 'down' : n.foreign ? 'foreign' : n.lastSync ? 'standby' : 'pending',
      lastError: n.lastError,
      lastSync: n.lastSync || null,
      heartbeat: n.heartbeat,
      sizeBytes: n.info ? n.info.sizeBytes : null,
      checks: n.info ? n.info.checks : null,
      monitors: n.info ? n.info.monitorIds.length : null,
      newMonitors: n.info && n.foreign ? n.info.newMonitors : null,
    }));
  }

  // Для тестов и ручной проверки: сбросить признак "нерабочая" и проверить все базы заново
  async recheck() {
    for (const n of this.nodes) {
      if (n === this.active) continue;
      try { await this._prepare(n); n.downUntil = 0; n.lastError = null; } catch (e) { n.downUntil = Date.now() + DOWN_COOLDOWN_MS; n.lastError = String(e.message || e).slice(0, 300); }
    }
    return this.status();
  }
}

function create(env = process.env) {
  const urls = parseUrls(env);
  if (!urls.length) {
    throw new Error(
      'Не задан DATABASE_URL в переменных окружения. ' +
      'Создай бесплатную базу (neon.tech и др.) и укажи connection string сюда; запасные - DATABASE_URL_2, DATABASE_URL_3. См. README.'
    );
  }
  return new FailoverPool(urls);
}

module.exports = { create, parseUrls, sslFromUrl, isInfraError, FailoverPool };
