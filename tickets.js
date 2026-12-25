// Монитор остатка билетов в виджете Яндекс Билетов (type: "tickets").
//
// Берёт общий остаток из открытого запроса, который делает сама страница виджета:
//   GET /api/tickets/v1/sessions/{ключ сеанса}?clientKey=...
// Остаток по видам билетов Яндекс отдаёт только с антибот-токеном, поэтому здесь его нет.
const { timingFetch } = require('./timingFetch');
const { getTicketState, setTicketState, addTicketSample, getLastTicketSample } = require('./db');
const { notifyTickets, formatNotifyTime } = require('./notifier');

const DEFAULT_THRESHOLD = 100;
const MIN_INTERVAL_SEC = 300; // чаще опрашивать чужой сервис незачем
const SAMPLE_EVERY_MS = 60 * 60 * 1000; // без изменений пишем точку раз в час, иначе только при изменении

const HOST_RE = /^widget\.(?:afisha|tickets)\.yandex\.(?:kz|ru|com|by|uz)$/;

// Из ссылки на виджет достаём хост, ключ сеанса и clientKey. null - ссылка не подходит.
function parseTicketUrl(raw) {
  let u;
  try { u = new URL(String(raw || '').trim()); } catch { return null; }
  if (u.protocol !== 'https:' || !HOST_RE.test(u.hostname)) return null;
  const m = /^\/w\/sessions\/([A-Za-z0-9_=-]{8,200})\/?$/.exec(u.pathname);
  const clientKey = u.searchParams.get('clientKey') || '';
  if (!m || !/^[A-Za-z0-9-]{8,80}$/.test(clientKey)) return null;
  return { host: u.hostname, sessionKey: m[1], clientKey };
}

function thresholdOf(monitor) {
  const t = monitor.tickets && monitor.tickets.threshold;
  return Number.isInteger(t) && t >= 0 ? t : DEFAULT_THRESHOLD;
}

// Разбор ответа. Бросает ошибку, если остатка в ответе нет: тихо записать 0 было бы хуже.
function parseTicketResponse(body) {
  let json;
  try { json = JSON.parse(body); } catch { throw new Error('Яндекс Билеты вернули не JSON (возможно, страницу проверки)'); }
  const s = json && json.result && json.result.session;
  if (!s) throw new Error(`Яндекс Билеты не отдали сеанс: ${(json && (json.statusCode || json.status)) || 'неизвестный ответ'}`);
  if (!Number.isInteger(s.availableSeatCount) || s.availableSeatCount < 0) {
    throw new Error('В ответе Яндекс Билетов нет остатка (availableSeatCount)');
  }
  return {
    remaining: s.availableSeatCount,
    saleStatus: typeof s.saleStatus === 'string' ? s.saleStatus : 'unknown',
  };
}

async function checkTickets(monitor) {
  const start = Date.now();
  const target = parseTicketUrl(monitor.url);
  if (!target) return { ok: false, responseMs: 0, statusCode: null, error: 'Неверная ссылка на виджет Яндекс Билетов', contentOk: null };
  const url = `https://${target.host}/api/tickets/v1/sessions/${encodeURIComponent(target.sessionKey)}?clientKey=${encodeURIComponent(target.clientKey)}`;
  try {
    const res = await timingFetch(url, { timeoutMs: monitor.timeoutMs || 8000 });
    const base = { responseMs: Date.now() - start, statusCode: res.statusCode, timing: res.timing, contentOk: null };
    if (res.statusCode !== 200) return { ...base, ok: false, error: `Яндекс Билеты ответили HTTP ${res.statusCode}` };
    try {
      return { ...base, ok: true, error: null, contentOk: true, tickets: parseTicketResponse(res.body) };
    } catch (e) {
      return { ...base, ok: false, error: e.message, contentOk: false };
    }
  } catch (e) {
    return { ok: false, responseMs: Date.now() - start, statusCode: null, error: e.message, contentOk: null };
  }
}

// Какие уведомления нужны. Чистая функция: prev - сохранённое состояние или null.
// Возвращает { alerts: [...], lowNotified, notifiedSaleStatus }.
// lowNotified: 0 - не сообщали, 1 - сообщили о пороге, 2 - сообщили, что билетов нет.
function decideAlerts(prev, cur, threshold) {
  const alerts = [];
  const open = cur.saleStatus === 'available';
  let lowNotified = (prev && prev.low_notified) || 0;
  const prevStatus = prev ? prev.notified_sale_status : null;

  // О смене статуса пишем только при изменении, а не при первом запуске.
  if (prevStatus && prevStatus !== cur.saleStatus) {
    if (prevStatus === 'available') alerts.push('closed');
    else if (open) alerts.push('opened');
  }

  // Остаток колеблется из-за брони и возвратов, поэтому сбрасываем отметку с запасом в 10%.
  if (cur.remaining > threshold * 1.1) lowNotified = 0;
  else if (open) {
    const level = cur.remaining === 0 ? 2 : cur.remaining < threshold ? 1 : 0;
    if (level > lowNotified) {
      alerts.push(level === 2 ? 'soldout' : 'low');
      lowNotified = level;
    }
  }
  return { alerts, lowNotified, notifiedSaleStatus: cur.saleStatus };
}

function alertText(kind, monitor, cur, prev, threshold) {
  const change = prev && prev.last_remaining !== null && prev.last_remaining !== undefined && prev.last_remaining !== cur.remaining
    ? ` (было ${prev.last_remaining})` : '';
  const tail = `\nОсталось: ${cur.remaining}${change}\nВремя: ${formatNotifyTime()}\n\nЭто остаток в Яндекс Билетах, у других продавцов он может быть другим.`;
  if (kind === 'soldout') return [`🔴 ${monitor.name}: билеты закончились`, `Свободных билетов не осталось.${tail}`];
  if (kind === 'low') return [`⚠️ ${monitor.name}: мало билетов, осталось ${cur.remaining}`, `Остаток опустился ниже ${threshold}.${tail}`];
  if (kind === 'closed') return [`🔴 ${monitor.name}: продажа закрыта`, `Статус продажи изменился: ${cur.saleStatus}.${tail}`];
  return [`✅ ${monitor.name}: продажа снова открыта`, `Билеты снова можно купить.${tail}`];
}

// Записывает остаток и шлёт уведомления. muted (обслуживание): история пишется, уведомления
// откладываются - после обслуживания сравнение пойдёт с последним сообщённым состоянием.
async function processTickets(monitor, cur, { muted = false, now = Date.now() } = {}) {
  const threshold = thresholdOf(monitor);
  const prev = await getTicketState(monitor.id);
  const last = await getLastTicketSample(monitor.id);
  if (!last || last.remaining !== cur.remaining || last.sale_status !== cur.saleStatus || now - last.ts >= SAMPLE_EVERY_MS) {
    await addTicketSample(monitor.id, now, cur.remaining, cur.saleStatus);
  }

  if (muted) {
    await setTicketState(monitor.id, now, cur.remaining, cur.saleStatus, (prev && prev.low_notified) || 0, prev ? prev.notified_sale_status : null);
    return [];
  }
  const d = decideAlerts(prev, cur, threshold);
  // Состояние сохраняем до отправки: сбой отправки не должен повторять сообщение на каждой проверке.
  await setTicketState(monitor.id, now, cur.remaining, cur.saleStatus, d.lowNotified, d.notifiedSaleStatus);
  for (const kind of d.alerts) await notifyTickets(...alertText(kind, monitor, cur, prev, threshold));
  return d.alerts;
}

module.exports = { checkTickets, processTickets, parseTicketUrl, parseTicketResponse, decideAlerts, thresholdOf, DEFAULT_THRESHOLD, MIN_INTERVAL_SEC };
