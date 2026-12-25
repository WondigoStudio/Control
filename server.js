require('dotenv').config();
const express = require('express');
const cron = require('node-cron');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');

const { runCheck } = require('./checker');
const { diagnose } = require('./diagnosis');
const { checkMultiLocation } = require('./multiLocationCheck');
const { checkTrend } = require('./trendDetection');
const { maybeSendInactivityReport, touchActivity } = require('./inactivityReport');
const { runCrawl, getCrawlProgress } = require('./crawler');
const { updateCategories, categoriesView, salesView, parseTicketUrl, thresholdOf, MIN_INTERVAL_SEC } = require('./tickets');
const {
  initDb, dbs, getDbStatus, setDbSwitchHandler, recheckDbs,
  getLastCheck, getHistory, getHistoryAggregated, getUptimePercent,
  getResponseStats, getSSLStatus, getDailyUptime, getMonitorSummary,
  getRestartLog, saveMultiLocationResult, getMultiLocationResult, getIncidentsForMonitor,
  getAllMonitorConfigs, upsertMonitorConfig, deleteMonitorConfig, countMonitorConfigs,
  getState, closeIncidentManually,
  getCrawlPages, getCrawlChanges, getCrawlState, clearCrawlData, getCrawlChangeById,
  getDomainStatus, getTicketState, getTicketSamples, clearTicketData,
  getEpoch, exportChecks, getMaxCheckId, exportIncidents, exportCrawlChanges, pruneOldData,
} = require('./db');

const app = express();
const PORT = process.env.PORT || 3000;

app.use((req, res, next) => {
  res.setHeader('Access-Control-Allow-Origin', 'null'); // file:// шлёт Origin: null
  res.setHeader('Access-Control-Allow-Credentials', 'true');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  next();
});
// Список мониторов теперь хранится в Turso (таблица monitor_configs),
// а не только в monitors.json — это позволяет добавлять/редактировать/удалять
// мониторы через UI без правки файла и ожидания редеплоя.
// monitors.json используется только для ОДНОРАЗОВОЙ миграции при самом первом
// запуске, если таблица в БД ещё пустая.
let monitors = [];

async function loadMonitorsFromDb() {
  monitors = await getAllMonitorConfigs();
}

async function migrateFromFileIfNeeded() {
  const count = await countMonitorConfigs();
  if (count > 0) return;

  try {
    const fileMonitors = JSON.parse(fs.readFileSync(path.join(__dirname, 'monitors.json'), 'utf-8'));
    for (const m of fileMonitors) {
      await upsertMonitorConfig(m.id, m);
    }
    console.log(`[migrate] Перенесено ${fileMonitors.length} монитор(ов) из monitors.json в базу данных`);
  } catch (e) {
    console.log('[migrate] monitors.json не найден или пуст — начинаем с чистого списка');
  }
}

// --- Авторизация ---
// Простая защита паролем: страница логина + сессия по httpOnly-куке.
// Пароль сравнивается через timingSafeEqual, чтобы не утекала информация
// о совпадении по времени ответа.
const AUTH_PASSWORD = process.env.AUTH_PASSWORD || null;
const SESSION_COOKIE = 'monitor_session';
const activeSessions = new Set(); // в памяти — сбрасывается при рестарте, это ок для личного дашборда

function safeCompare(a, b) {
  const bufA = Buffer.from(String(a));
  const bufB = Buffer.from(String(b));
  if (bufA.length !== bufB.length) {
    // всё равно делаем сравнение фиксированной длины, чтобы не палить длину пароля по времени
    crypto.timingSafeEqual(Buffer.alloc(64), Buffer.alloc(64));
    return false;
  }
  return crypto.timingSafeEqual(bufA, bufB);
}

function parseCookies(req) {
  const header = req.headers.cookie;
  if (!header) return {};
  return Object.fromEntries(
    header.split(';').map((c) => {
      const [k, ...v] = c.trim().split('=');
      return [k, decodeURIComponent(v.join('='))];
    })
  );
}

app.use(express.json());

app.post('/api/login', (req, res) => {
  if (!AUTH_PASSWORD) {
    return res.status(500).json({ error: 'AUTH_PASSWORD не настроен на сервере' });
  }
  const { password } = req.body || {};
  if (typeof password !== 'string' || !safeCompare(password, AUTH_PASSWORD)) {
    return res.status(401).json({ error: 'Неверный пароль' });
  }
  const token = crypto.randomBytes(48).toString('hex');
  activeSessions.add(token);
  res.setHeader('Set-Cookie', `${SESSION_COOKIE}=${token}; HttpOnly; Path=/; Max-Age=${60 * 60 * 24 * 30}; SameSite=None; Secure`);
  res.json({ ok: true });
});

app.post('/api/logout', (req, res) => {
  const cookies = parseCookies(req);
  const token = cookies[SESSION_COOKIE];
  if (token) activeSessions.delete(token);
  res.setHeader('Set-Cookie', `${SESSION_COOKIE}=; HttpOnly; Path=/; Max-Age=0`);
  res.json({ ok: true });
});

// Файлы, нужные для отрисовки самой страницы входа — должны быть доступны
// без авторизации, иначе страница логина останется без стилей.
const PUBLIC_PATHS = ['/api/login', '/login.html', '/style.css'];

// API-токен для машинных клиентов (например, App Hub): заголовок
// "Authorization: Bearer <CONTROL_API_TOKEN>". Даёт доступ ТОЛЬКО на чтение
// (GET, белый список путей ниже) — менять конфиг, запускать проверки и читать
// секреты из /api/config по нему нельзя.
const API_TOKEN = process.env.CONTROL_API_TOKEN || null;

// Белый список путей: /api/config/* (там ключи, токены ботов и deploy hook'и)
// токеном не открывается никогда.
const API_TOKEN_PATHS = /^\/api\/(monitors|summary|time|export\/(meta|checks|incidents|crawl-changes)|monitors\/[^/]+\/(history|incidents|stats|heatmap|restarts|locations|crawl|crawl\/progress|crawl\/changes|crawl\/changes\/[^/]+))$/;

function hasValidApiToken(req) {
  if (!API_TOKEN || req.method !== 'GET' || !API_TOKEN_PATHS.test(req.path)) return false;
  const m = /^Bearer\s+(.+)$/i.exec(req.headers.authorization || '');
  return !!m && safeCompare(m[1].trim(), API_TOKEN);
}

function requireAuth(req, res, next) {
  if (!AUTH_PASSWORD) return next(); // если пароль не настроен — не блокируем (для локальной разработки)
  if (PUBLIC_PATHS.includes(req.path)) return next();
  if (hasValidApiToken(req)) return next();

  const cookies = parseCookies(req);
  const token = cookies[SESSION_COOKIE];
  if (token && activeSessions.has(token)) return next();

  if (req.path.startsWith('/api/')) {
    return res.status(401).json({ error: 'Требуется авторизация' });
  }
  return res.redirect('/login.html');
}

app.use(requireAuth);

// Регистрируем "активность в дашборде" для inactivity-дайджеста: любое
// изменяющее действие (логин, ручная проверка, тумблер обслуживания,
// правка конфига) считается признаком того, что человек сейчас смотрит
// в систему. GET-запросы намеренно не считаются — иначе фоновый
// автообновляющийся опрос (каждые 15с, пока открыта вкладка) никогда не
// дал бы засчитать реальное "тишину", даже если человек давно ушёл спать.
app.use((req, res, next) => {
  if (['POST', 'PUT', 'DELETE'].includes(req.method) && req.path.startsWith('/api/')) {
    touchActivity(Date.now()).catch((e) => console.error('[activity] Ошибка записи активности:', e.message));
  }
  next();
});

app.use(express.static(path.join(__dirname, 'public')));

// --- API ---

app.get('/api/monitors', async (req, res) => {
  const now = Date.now();
  const day = 24 * 60 * 60 * 1000;
  const week = 7 * day;

  let data = await Promise.all(
    monitors.filter((m) => m.type !== 'reminder').map(async (m) => {
      try {
        const [last, ssl, domain, uptime24h, uptime7d, state, tickets] = await Promise.all([
          getLastCheck(m.id),
          getSSLStatus(m.id),
          getDomainStatus(m.id),
          getUptimePercent(m.id, now - day),
          getUptimePercent(m.id, now - week),
          getState(m.id),
          m.type === 'tickets' ? getTicketState(m.id) : null,
        ]);
        return {
          id: m.id,
          name: m.name,
          type: m.type,
          target: m.type === 'tickets' ? 'Яндекс Билеты' : m.url || m.name,
          tickets: m.type === 'tickets'
            ? { remaining: tickets ? tickets.last_remaining : null, saleStatus: tickets ? tickets.last_sale_status : null, updatedAt: tickets ? tickets.updated_ts : null, threshold: thresholdOf(m) }
            : undefined,
          status: last ? (last.ok ? 'up' : 'down') : 'unknown',
          lastResponseMs: last ? last.response_ms : null,
          lastCheckedAt: last ? last.ts : null,
          lastError: last ? last.error : null,
          lastErrorDiagnosis: last && !last.ok ? diagnose({ error: last.error, statusCode: last.status_code, responseMs: last.response_ms, timeoutMs: m.timeoutMs, hosting: m.hosting }) : null,
          hosting: m.hosting || 'other',
          group: m.group || null,
          uptime24h,
          uptime7d,
          ssl: ssl ? { valid: !!ssl.valid, daysLeft: ssl.days_left, error: ssl.error } : null,
          domain: domain ? { domain: domain.domain, valid: !!domain.valid, daysLeft: domain.days_left, expiresAt: domain.expires_at, error: domain.error } : null,
          lastStatusCode: last ? last.status_code : null,
          intervalSec: m.intervalSec || 60,
          hasAutoRestart: !!(m.recovery && m.recovery.provider && m.recovery.provider !== 'none' && m.recovery.enabled !== false) || !!m.deployHookUrl,
          maintenance: (m.maintenance && m.maintenance.enabled && (!m.maintenance.until || Date.now() < m.maintenance.until))
            ? { enabled: true, until: m.maintenance.until }
            : { enabled: false, until: null },
          recoveryProvider: m.recovery ? m.recovery.provider : (m.deployHookUrl ? 'render' : 'none'),
          flapping: !!(state && state.flapping_active),
          crawlEnabled: !!(m.crawl && m.crawl.enabled),
        };
      } catch (e) {
        console.error(`[api/monitors] Ошибка получения данных для монитора "${m.id}":`, e.message);
        return {
          id: m.id,
          name: m.name,
          type: m.type,
          target: m.type === 'tickets' ? 'Яндекс Билеты' : m.url || m.name,
          status: 'unknown',
          lastResponseMs: null,
          lastCheckedAt: null,
          lastError: 'Ошибка получения данных из БД',
          lastErrorDiagnosis: null,
          hosting: m.hosting || 'other',
          group: m.group || null,
          uptime24h: null,
          uptime7d: null,
          ssl: null,
          hasAutoRestart: false,
          maintenance: { enabled: false, until: null },
          recoveryProvider: 'none',
          flapping: false,
        };
      }
    })
  );

  if (req.query.sort === 'reliability') {
    data = data.sort((a, b) => (b.uptime7d ?? -1) - (a.uptime7d ?? -1));
  }

  res.json(data);
});

// --- Состояние баз данных (основная и запасные) ---
app.get('/api/db-status', (req, res) => res.json({ now: Date.now(), busy: dbs.busy, job: dbs.job, nodes: getDbStatus() }));

// Операции идут в фоне: копирование может занять минуты. Ход виден в /api/db-status (job).
const DB_ACTIONS = { switch: 'switchTo', merge: 'merge', replace: 'replace' };
app.post('/api/db/:index/:action', (req, res) => {
  const method = DB_ACTIONS[req.params.action];
  const index = Number(req.params.index);
  const node = Number.isInteger(index) ? getDbStatus()[index] : null;
  if (!method || !node) return res.status(404).json({ error: 'Нет такой базы или действия' });
  if (node.active) return res.status(400).json({ error: 'Эта база уже активна' });
  if (dbs.busy) return res.status(409).json({ error: 'Сейчас уже идёт операция с базами, попробуйте через минуту' });
  dbs[method](index).catch((e) => console.error(`[db] ${req.params.action}:`, e.message));
  res.status(202).json({ ok: true });
});
app.post('/api/db/sync', async (req, res) => {
  if (dbs.busy) return res.status(409).json({ error: 'Сейчас уже идёт операция с базами, попробуйте через минуту' });
  try { await recheckDbs(); await dbs.sync(); res.json({ ok: true }); } catch (e) { res.status(500).json({ error: e.message }); }
});
app.post('/api/db-status/recheck', async (req, res) => {
  try { res.json({ now: Date.now(), nodes: await recheckDbs() }); } catch (e) { res.status(500).json({ error: e.message }); }
});

// --- Экспорт для App Hub (по курсору, только чтение) ---
// Хаб забирает новые записи пачками и хранит у себя; Control старое чистит
// (см. RETENTION_DAYS ниже), так что базе лимит не грозит.
const EXPORT_MAX = 5000;
const clampLimit = (v) => Math.max(1, Math.min(parseInt(v || '2000', 10) || 2000, EXPORT_MAX));
const intParam = (v) => Math.max(0, parseInt(v || '0', 10) || 0);

app.get('/api/export/meta', async (req, res) => {
  try {
    res.json({
      epoch: await getEpoch(),
      now: Date.now(),
      maxCheckId: await getMaxCheckId(),
      retentionDays: RETENTION_DAYS,
    });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.get('/api/export/checks', async (req, res) => {
  try {
    res.json(await exportChecks(intParam(req.query.after), clampLimit(req.query.limit)));
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.get('/api/export/incidents', async (req, res) => {
  try {
    res.json(await exportIncidents(intParam(req.query.since), clampLimit(req.query.limit)));
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.get('/api/export/crawl-changes', async (req, res) => {
  try {
    res.json(await exportCrawlChanges(intParam(req.query.after), clampLimit(req.query.limit)));
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.get('/api/monitors/:id/restarts', async (req, res) => {
  const log = await getRestartLog(req.params.id, 10);
  res.json(log);
});

app.get('/api/monitors/:id/locations', async (req, res) => {
  const cached = await getMultiLocationResult(req.params.id);
  res.json(cached);
});

app.post('/api/monitors/:id/locations', async (req, res) => {
  const monitor = monitors.find((m) => m.id === req.params.id);
  if (!monitor) return res.status(404).json({ error: 'Монитор не найден' });
  if (monitor.type !== 'http' || !monitor.url) {
    return res.status(400).json({ error: 'Проверка из разных локаций доступна только для http-мониторов' });
  }
  try {
    const results = await checkMultiLocation(monitor.url);
    await saveMultiLocationResult(monitor.id, results);
    res.json({ ts: Date.now(), results });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// --- Паутина: слежка за изменениями на сайте ---
// Обходит сайт от главной ссылки вглубь, хранит hash содержимого каждой
// найденной страницы и на каждом обходе сравнивает с предыдущим.

app.get('/api/monitors/:id/crawl', async (req, res) => {
  const monitor = monitors.find((m) => m.id === req.params.id);
  if (!monitor) return res.status(404).json({ error: 'Монитор не найден' });
  const [pages, state] = await Promise.all([
    getCrawlPages(req.params.id),
    getCrawlState(req.params.id),
  ]);
  let debugLog = [];
  if (state && state.debug_log) {
    try { debugLog = JSON.parse(state.debug_log); } catch (e) { debugLog = []; }
  }
  // ?light=1 — без тяжёлых колонок (снимки текста страниц): для App Hub и обзоров
  const HEAVY = ['hash_snapshot', 'items_json', 'raw_lines_json'];
  const outPages = req.query.light
    ? pages.map((p) => Object.fromEntries(Object.entries(p).filter(([k]) => !HEAVY.includes(k))))
    : pages;
  res.json({
    enabled: !!(monitor.crawl && monitor.crawl.enabled),
    config: monitor.crawl || null,
    state: state || null,
    debugLog: req.query.light ? [] : debugLog,
    pages: outPages,
  });
});

app.get('/api/monitors/:id/crawl/progress', (req, res) => {
  res.json(getCrawlProgress(req.params.id));
});

app.get('/api/monitors/:id/crawl/changes', async (req, res) => {
  const limit = parseInt(req.query.limit || '100', 10);
  const changes = await getCrawlChanges(req.params.id, limit);
  res.json(changes);
});

app.get('/api/monitors/:id/crawl/changes/:changeId', async (req, res) => {
  const monitor = monitors.find((m) => m.id === req.params.id);
  if (!monitor) return res.status(404).json({ error: 'Монитор не найден' });
  const change = await getCrawlChangeById(req.params.id, req.params.changeId);
  if (!change) return res.status(404).json({ error: 'Изменение не найдено' });
  res.json({ ...change, monitorName: monitor.name });
});

app.post('/api/monitors/:id/crawl/run', async (req, res) => {
  const monitor = monitors.find((m) => m.id === req.params.id);
  if (!monitor) return res.status(404).json({ error: 'Монитор не найден' });
  if (monitor.type !== 'http' || !monitor.url) {
    return res.status(400).json({ error: 'Слежка за изменениями доступна только для http-мониторов' });
  }
  try {
    const result = await runCrawl(monitor);
    res.status(result.busy ? 409 : result.ok === false ? 500 : 200).json(result);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.delete('/api/monitors/:id/crawl', async (req, res) => {
  await clearCrawlData(req.params.id);
  res.json({ ok: true });
});

// Остаток билетов: точки для графика за период
app.get('/api/monitors/:id/tickets', async (req, res) => {
  const monitor = monitors.find((m) => m.id === req.params.id);
  if (!monitor || monitor.type !== 'tickets') return res.status(404).json({ error: 'Монитор билетов не найден' });
  const hours = Math.min(Math.max(parseInt(req.query.hours || '24', 10) || 24, 1), 24 * 90);
  try {
    const [samples, state] = await Promise.all([getTicketSamples(monitor.id, Date.now() - hours * 60 * 60 * 1000), getTicketState(monitor.id)]);
    res.json({ threshold: thresholdOf(monitor), samples, categories: categoriesView(state), sales: salesView(monitor, state) });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Остаток по видам билетов: человек вставляет ссылку, полученную на странице билетов
app.post('/api/monitors/:id/tickets/categories', async (req, res) => {
  const monitor = monitors.find((m) => m.id === req.params.id);
  if (!monitor || monitor.type !== 'tickets') return res.status(404).json({ error: 'Монитор билетов не найден' });
  try {
    const r = await updateCategories(monitor, req.body && req.body.text);
    res.json({ ok: true, changed: r.changed, updatedAt: r.ts });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

app.get('/api/monitors/:id/history', async (req, res) => {
  const hours = parseInt(req.query.hours || '24', 10);
  const since = Date.now() - hours * 60 * 60 * 1000;

  let history;
  if (hours <= 24) {
    history = await getHistory(req.params.id, since);
  } else if (hours <= 168) {
    history = await getHistoryAggregated(req.params.id, since, 60);
  } else {
    history = await getHistoryAggregated(req.params.id, since, 240);
  }

  res.json(history);
});

app.get('/api/monitors/:id/incidents', async (req, res) => {
  const days = parseInt(req.query.days || '7', 10);
  const since = Date.now() - days * 24 * 60 * 60 * 1000;

  const rows = await getIncidentsForMonitor(req.params.id, since, 100);

  const incidents = rows.map((inc) => ({
    id: inc.id,
    start: inc.started_at,
    end: inc.ended_at,
    ongoing: !inc.ended_at,
    durationMs: (inc.ended_at || Date.now()) - inc.started_at,
    error: inc.last_error,
    checksFailed: inc.checks_failed,
    diagnosis: {
      category: inc.cause_category || 'UNKNOWN',
      label: inc.cause_label || 'Неизвестная ошибка',
      explanation: inc.cause_explanation || inc.last_error || 'Причина не определена',
      suggestion: inc.cause_suggestion || 'Проверь логи хостинга вручную за это время.',
    },
    recovery: {
      attempted: !!inc.recovery_attempted,
      provider: inc.recovery_provider,
      result: inc.recovery_result,
    },
    notificationSent: !!inc.notification_sent,
  }));

  res.json(incidents);
});

app.post('/api/monitors/:id/incidents/:incidentId/close', async (req, res) => {
  // Ручное закрытие зависшего инцидента — на случай багов вроде "инцидент
  // восстановился во время режима обслуживания и остался ONGOING навсегда"
  // (см. фикс в checker.js), или просто если что-то ещё пошло не так и
  // инцидент не закрылся сам. Показывается в UI только для ONGOING.
  const incidentId = parseInt(req.params.incidentId, 10);
  if (!Number.isInteger(incidentId)) {
    return res.status(400).json({ error: 'Некорректный id инцидента' });
  }
  const closed = await closeIncidentManually(req.params.id, incidentId);
  if (!closed) {
    return res.status(404).json({ error: 'Инцидент не найден, чужой монитор, или уже закрыт' });
  }
  res.json({ ok: true });
});

app.get('/api/monitors/:id/stats', async (req, res) => {
  const hours = parseInt(req.query.hours || '24', 10);
  const since = Date.now() - hours * 60 * 60 * 1000;
  const stats = await getResponseStats(req.params.id, since);
  res.json(stats);
});

app.get('/api/monitors/:id/heatmap', async (req, res) => {
  const days = parseInt(req.query.days || '90', 10);
  const heatmap = await getDailyUptime(req.params.id, days);
  res.json(heatmap);
});

app.get('/api/time', (req, res) => {
  res.json({ now: Date.now() });
});

app.get('/api/summary', async (req, res) => {
  const week = 7 * 24 * 60 * 60 * 1000;
  const since = Date.now() - week;

  const data = await Promise.all(
    monitors.filter((m) => m.type !== 'reminder').map(async (m) => {
      const s = await getMonitorSummary(m.id, since);
      return { id: m.id, name: m.name, uptime7d: s.uptime, avgResponseMs: s.avgResponseMs, incidentsCount: s.incidentsCount };
    })
  );

  data.sort((a, b) => (a.uptime7d ?? 101) - (b.uptime7d ?? 101));

  res.json(data);
});

// Лёгкий эндпоинт специально для регистрации активности "просмотра" —
// открытие/закрытие карточки монитора не мутирует никаких данных, но с
// точки зрения человека "я открыл дашборд и что-то смотрю" — это тоже
// активность, и это осознанный клик (в отличие от фонового опроса).
// Сама запись активности уже происходит в общем middleware выше (он ловит
// любой POST /api/*) — этот роут просто даёт фронтенду легальный повод
// сделать такой POST для чисто "просмотровых" действий.
app.post('/api/activity/touch', (req, res) => {
  res.json({ ok: true });
});

app.post('/api/monitors/:id/check-now', async (req, res) => {
  const monitor = monitors.find((m) => m.id === req.params.id);
  if (!monitor) return res.status(404).json({ error: 'Монитор не найден' });
  const result = await runCheck(monitor);
  res.json(result);
});

// --- Управление мониторами (Этап 9) ---
// Добавление/редактирование/удаление прямо из UI, без правки monitors.json
// на GitHub и ожидания редеплоя — изменения сразу пишутся в Turso.

app.get('/api/config/monitors', (req, res) => {
  res.json(monitors);
});

app.post('/api/monitors/:id/maintenance', async (req, res) => {
  const existing = monitors.find((m) => m.id === req.params.id);
  if (!existing) return res.status(404).json({ error: 'Монитор не найден' });

  const { enabled, minutes } = req.body || {};
  const until = enabled && minutes ? Date.now() + minutes * 60 * 1000 : null;

  const merged = { ...existing, maintenance: { enabled: !!enabled, until } };
  await upsertMonitorConfig(req.params.id, merged);
  await loadMonitorsFromDb();

  res.json({ ok: true, maintenance: merged.maintenance });
});

function validateMonitorConfig(body) {
  if (!body || typeof body !== 'object') return 'Пустые данные монитора';
  if (!body.id || typeof body.id !== 'string' || !/^[a-z0-9-]+$/.test(body.id)) {
    return 'id обязателен и может содержать только строчные латинские буквы, цифры и дефис';
  }
  if (!body.name || typeof body.name !== 'string') return 'name обязателен';
  if (body.group !== undefined && body.group !== null && (typeof body.group !== 'string' || body.group.length > 60)) {
    return 'group должна быть строкой до 60 символов';
  }
  if (!['http', 'telegram_bot', 'tickets'].includes(body.type)) return 'type должен быть "http", "telegram_bot" или "tickets"';
  if (body.type === 'tickets') {
    if (!parseTicketUrl(body.url)) return 'Нужна ссылка на виджет вида https://widget.afisha.yandex.kz/w/sessions/...?clientKey=...';
    if (!Number.isInteger(body.intervalSec) || body.intervalSec < MIN_INTERVAL_SEC) return `Для билетов интервал проверки должен быть не меньше ${MIN_INTERVAL_SEC} секунд`;
    const t = body.tickets && body.tickets.threshold;
    if (t !== undefined && (!Number.isInteger(t) || t < 0 || t > 1000000)) return 'Порог билетов должен быть целым числом от 0';
    const c = body.tickets && body.tickets.changeStep;
    const b = body.tickets && body.tickets.soldBefore;
    if (b !== undefined && (!Number.isInteger(b) || b < 0 || b > 10000000)) return 'Число ранее проданных билетов должно быть целым числом от 0';
    if (c !== undefined && (!Number.isInteger(c) || c < 0 || c > 1000000)) return 'Шаг изменения остатка должен быть целым числом от 0';
  }
  if (body.type === 'http' && !body.url) return 'url обязателен для type: "http"';
  if (body.type === 'telegram_bot' && !body.botToken) return 'botToken обязателен для type: "telegram_bot"';
  if (body.crawl && typeof body.crawl === 'object') {
    if (body.crawl.maxDepth !== undefined && (!Number.isInteger(body.crawl.maxDepth) || body.crawl.maxDepth < 0 || body.crawl.maxDepth > 5)) {
      return 'crawl.maxDepth должен быть целым числом от 0 до 5';
    }
    if (body.crawl.maxPages !== undefined && (!Number.isInteger(body.crawl.maxPages) || body.crawl.maxPages < 1 || body.crawl.maxPages > 300)) {
      return 'crawl.maxPages должен быть целым числом от 1 до 300';
    }
    if (body.crawl.intervalSec !== undefined && (!Number.isInteger(body.crawl.intervalSec) || body.crawl.intervalSec < 60)) {
      return 'crawl.intervalSec должен быть не меньше 60';
    }
    if (body.crawl.hashMode !== undefined && !['text', 'markup'].includes(body.crawl.hashMode)) {
      return 'crawl.hashMode должен быть "text" (по видимому тексту и ссылкам, по умолчанию) или "markup" (по всей разметке)';
    }
    if (body.crawl.removeAfterMisses !== undefined && (!Number.isInteger(body.crawl.removeAfterMisses) || body.crawl.removeAfterMisses < 1 || body.crawl.removeAfterMisses > 10)) {
      return 'crawl.removeAfterMisses должен быть целым числом от 1 до 10';
    }
  }
  return null;
}

app.post('/api/config/monitors', async (req, res) => {
  const error = validateMonitorConfig(req.body);
  if (error) return res.status(400).json({ error });

  const exists = monitors.find((m) => m.id === req.body.id);
  if (exists) return res.status(409).json({ error: `Монитор с id "${req.body.id}" уже существует` });

  await upsertMonitorConfig(req.body.id, req.body);
  await loadMonitorsFromDb();
  lastRunMap[req.body.id] = 0; // проверим в ближайший тик планировщика

  res.status(201).json({ ok: true });
});

app.put('/api/config/monitors/:id', async (req, res) => {
  const existing = monitors.find((m) => m.id === req.params.id);
  if (!existing) return res.status(404).json({ error: 'Монитор не найден' });

  const merged = { ...existing, ...req.body, id: req.params.id };
  const error = validateMonitorConfig(merged);
  if (error) return res.status(400).json({ error });

  await upsertMonitorConfig(req.params.id, merged);
  await loadMonitorsFromDb();

  res.json({ ok: true });
});

app.delete('/api/config/monitors/:id', async (req, res) => {
  const existing = monitors.find((m) => m.id === req.params.id);
  if (!existing) return res.status(404).json({ error: 'Монитор не найден' });

  await deleteMonitorConfig(req.params.id);
  await loadMonitorsFromDb();
  delete lastRunMap[req.params.id];
  delete lastCrawlRunMap[req.params.id];
  await clearCrawlData(req.params.id).catch(() => {});
  await clearTicketData(req.params.id).catch(() => {});

  res.json({ ok: true });
});

// --- Планировщик ---
const lastRunMap = {};

cron.schedule('* * * * *', () => {
  const now = Date.now();
  monitors.filter((m) => m.type !== 'reminder').forEach(async (m) => {
    const interval = (m.intervalSec || 60) * 1000;
    const last = lastRunMap[m.id] || 0;
    if (now - last >= interval) {
      lastRunMap[m.id] = now;
      try {
        await runCheck(m);
      } catch (e) {
        console.error(`Ошибка проверки ${m.id}:`, e.message);
      }
    }
  });
});

// --- Очистка старых данных ---
// RETENTION_DAYS: сколько дней хранить проверки/инциденты/изменения (по
// умолчанию 90 — столько показывает карта аптайма; 0 — не удалять).
// SLIM_AFTER_DAYS: через сколько дней выбрасывать тяжёлые JSON (заголовки,
// тайминги) из старых проверок (по умолчанию 2).
const RETENTION_DAYS = process.env.RETENTION_DAYS !== undefined ? parseInt(process.env.RETENTION_DAYS, 10) || 0 : 90;
const SLIM_AFTER_DAYS = process.env.SLIM_AFTER_DAYS !== undefined ? parseInt(process.env.SLIM_AFTER_DAYS, 10) || 0 : 2;

async function runPrune() {
  try {
    const r = await pruneOldData(RETENTION_DAYS, SLIM_AFTER_DAYS);
    console.log(`[prune] облегчено проверок: ${r.slimmed}; удалено: проверок ${r.checks}, изменений crawler ${r.crawlChanges}, инцидентов ${r.incidents}, перезапусков ${r.restarts}`);
  } catch (e) {
    console.error('[prune] Ошибка очистки:', e.message);
  }
}

cron.schedule('30 3 * * *', runPrune);
setTimeout(runPrune, 2 * 60 * 1000);

// --- Predictive Failure Detection ---
// Отдельный, более редкий цикл: сравнивать почасовые окна имеет смысл не
// каждую минуту (шумно и дорого по чтению истории), а раз в 15 минут —
// тренд за 4 часа физически не может измениться за минуту.
cron.schedule('*/15 * * * *', () => {
  monitors.filter((m) => m.type === 'http').forEach(async (m) => {
    try {
      const state = await getState(m.id);
      const currentStatus = state ? state.last_status : 'unknown';
      await checkTrend(m, currentStatus);
    } catch (e) {
      console.error(`Ошибка проверки тренда ${m.id}:`, e.message);
    }
  });
});

// --- Планировщик паутины (слежка за изменениями) ---
// Обход сайта — операция дороже обычного пинга (десятки запросов вместо
// одного), поэтому тикаем реже (раз в 5 минут) и внутри сравниваем с
// собственным интервалом каждого монитора (crawl.intervalSec, по умолчанию
// раз в час — гораздо реже, чем проверка доступности).
const lastCrawlRunMap = {};

cron.schedule('*/5 * * * *', () => {
  const now = Date.now();
  monitors.filter((m) => m.type === 'http' && m.crawl && m.crawl.enabled && m.url).forEach(async (m) => {
    const interval = (m.crawl.intervalSec || 3600) * 1000;
    const last = lastCrawlRunMap[m.id] || 0;
    if (now - last >= interval) {
      lastCrawlRunMap[m.id] = now;
      try {
        await runCrawl(m);
      } catch (e) {
        console.error(`Ошибка обхода паутины ${m.id}:`, e.message);
      }
    }
  });
});

// --- Inactivity-дайджест ---
// Проверяем сам факт "достаточно долго не было активности" раз в 15 минут —
// отчёт же не по расписанию, а от порога тишины, так что часто дёргать
// эту проверку смысла нет (максимум опоздает на 15 мин относительно
// точного момента, когда порог пройден — это некритично).
cron.schedule('*/15 * * * *', () => {
  maybeSendInactivityReport(monitors).catch((e) => console.error('[inactivityReport] Ошибка:', e.message));
});

// --- Запуск: сначала инициализируем БД, потом стартуем сервер и проверки ---
async function start() {
  // при переключении на запасную базу сообщаем владельцу (если уведомления настроены)
  setDbSwitchHandler(async (from, to, err) => {
    const { notify } = require('./notifier');
    await notify('База данных переключена', `Основная база ${from.label} недоступна (${String(err && err.message || err).slice(0, 200)}). Теперь Control работает на ${to.label}. История и настройки там есть по состоянию на последнее копирование. Когда прежняя база снова заработает, Control сам вернёт из неё недостающие строки.`);
  });
  dbs.onForeign = async (node, info) => {
    const { notify } = require('./notifier');
    await notify('⚠️ Найдена база со своими данными', `В базе ${node.label} лежит своя история: проверок ${info.checks}, мониторов, которых нет в активной базе: ${info.newMonitors}. Control её не трогает. Откройте в панели «Базы данных» и выберите, объединить данные или заменить копией.`);
  };
  dbs.onData = loadMonitorsFromDb;
  await initDb();
  await migrateFromFileIfNeeded();
  await loadMonitorsFromDb();

  // Диагностика для режима "обход через браузер" (Puppeteer) — печатаем те
  // же самые пути, что и в scripts/ensure-chrome.js на этапе сборки. Если
  // process.cwd() тут и там отличается — значит build и runtime на хостинге
  // это разные окружения, и PUPPETEER_CACHE_DIR нужно указывать одинаково
  // в обоих местах (переменной окружения, а не относительным путём).
  console.log(`[server] диагностика: process.cwd()=${process.cwd()}`);
  console.log(`[server] диагностика: PUPPETEER_CACHE_DIR=${process.env.PUPPETEER_CACHE_DIR || '(не задана — используется путь по умолчанию)'}`);
  try {
    const puppeteer = require('puppeteer');
    const chromePath = puppeteer.executablePath();
    const fs = require('fs');
    console.log(`[server] диагностика: puppeteer.executablePath()=${chromePath} · существует=${fs.existsSync(chromePath)}`);
  } catch (e) {
    console.log(`[server] диагностика: puppeteer недоступен в рантайме (${e.message})`);
  }

  for (const m of monitors.filter((x) => x.type !== 'reminder')) {
    lastRunMap[m.id] = Date.now();
    try {
      await runCheck(m);
    } catch (e) {
      console.error(`Ошибка первой проверки ${m.id}:`, e.message);
    }
  }

  app.listen(PORT, () => {
    console.log(`Status Monitor запущен: http://localhost:${PORT}`);
  });
}

start().catch((e) => {
  console.error('Не удалось запустить сервер:', e);
  process.exit(1);
});
