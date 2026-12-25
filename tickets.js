// Монитор остатка билетов в виджете Яндекс Билетов (type: "tickets").
//
// Берёт общий остаток из открытого запроса, который делает сама страница виджета:
//   GET /api/tickets/v1/sessions/{ключ сеанса}?clientKey=...
// Там же есть список цен, а в /events/{id}/venues/sessions - все дни события: по ним узнаём о новых категориях.
//
// Остаток по видам билетов Яндекс отдаёт только с антибот-проверкой, сами мы его не запрашиваем.
// Человек один раз вставляет в панель ссылку из ответа hallplan, дальше числа обновляются, когда он открывает карточку.
const { timingFetch } = require('./timingFetch');
const { getTicketState, setTicketState, setTicketCategories, addTicketSample, getLastTicketSample, getTicketSamples } = require('./db');
const { notifyTickets, formatNotifyTime, notifyDay } = require('./notifier');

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
  // ключ сеанса - это base64 от "площадка|событие|зал|время"
  const eventId = Buffer.from(m[1], 'base64').toString('latin1').split('|')[1];
  return { host: u.hostname, sessionKey: m[1], clientKey, eventId: /^\d+$/.test(eventId || '') ? eventId : null };
}

function thresholdOf(monitor) {
  const t = monitor.tickets && monitor.tickets.threshold;
  return Number.isInteger(t) && t >= 0 ? t : DEFAULT_THRESHOLD;
}

// На сколько билетов должен измениться остаток, чтобы об этом написать. 0 - не писать.
function changeStepOf(monitor) {
  const n = monitor.tickets && monitor.tickets.changeStep;
  return Number.isInteger(n) && n >= 0 ? n : 1;
}

const priceList = (prices) => (Array.isArray(prices) ? prices : [])
  .filter((p) => p && Number.isInteger(p.value))
  .map((p) => ({ value: p.value, currency: String(p.currencyCode || '') }));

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
    prices: priceList(s.prices),
    regionId: (s.venue && s.venue.city && Number.isInteger(s.venue.city.regionId)) ? s.venue.city.regionId : null,
  };
}

// Все сеансы события (дни) из /events/{id}/venues/sessions
function parseEventSessions(body) {
  const json = JSON.parse(body);
  const venues = json && json.result && json.result.venues;
  if (!venues || !Array.isArray(venues.items)) throw new Error('нет списка сеансов');
  return venues.items.flatMap((v) => (Array.isArray(v.sessions) ? v.sessions : []))
    .filter((x) => x && x.id)
    .map((x) => ({ id: String(x.id), date: String(x.sessionDate || ''), remaining: Number.isInteger(x.availableSeatCount) ? x.availableSeatCount : null, prices: priceList(x.prices) }));
}

const isoDay = (ts) => new Date(ts).toISOString().slice(0, 10);

// null - узнать не удалось: это дополнительные данные, проверку остатка они не роняют
async function fetchEventSessions(target, regionId, timeoutMs) {
  if (!target.eventId || !regionId) return null;
  const q = new URLSearchParams({ clientKey: target.clientKey, offset: '0', limit: '20', region_id: String(regionId), dateFrom: isoDay(Date.now()), dateTo: isoDay(Date.now() + 370 * 24 * 60 * 60 * 1000) });
  try {
    const res = await timingFetch(`https://${target.host}/api/tickets/v1/events/${target.eventId}/venues/sessions?${q}`, { timeoutMs, decode: true });
    if (res.statusCode !== 200) return null;
    return parseEventSessions(res.body);
  } catch { return null; }
}

// --- Остаток по видам (вручную) ---
// Принимает только файл схемы с CDN Яндекса: ссылку или ответ hallplan целиком ({"status":...,"url":"..."}).
function parseHallplanUrl(text) {
  let raw = String(text || '').trim();
  if (raw.startsWith('{')) { try { raw = String(JSON.parse(raw).url || ''); } catch { return null; } }
  let u;
  try { u = new URL(raw); } catch { return null; }
  if (u.protocol !== 'https:' || u.port || !/^[a-z0-9]+\.svc\.cdn\.yandex\.net$/.test(u.hostname) || !/^\/hallplans\/[a-f0-9]{32,128}$/.test(u.pathname)) return null;
  return `https://${u.hostname}${u.pathname}`;
}

function parseHallplan(body) {
  let json;
  try { json = JSON.parse(body); } catch { throw new Error('По ссылке не данные о билетах'); }
  const plan = json && json.result && json.result.hallplan;
  const levels = plan && Array.isArray(plan.levels) ? plan.levels : null;
  if (!levels || !levels.length) throw new Error('В файле нет видов билетов');
  return levels.filter((l) => l && l.name && Number.isInteger(l.availableSeatCount)).map((l) => {
    const p = priceList(l.prices)[0] || { value: null, currency: '' };
    return { name: String(l.name).slice(0, 200), remaining: l.availableSeatCount, value: p.value, currency: p.currency };
  });
}

// Адрес файла у сеанса постоянный, меняется содержимое. Поэтому ссылку достаточно вставить один раз:
// с пустым text берём сохранённую. Вызывается только из панели: по кнопке или когда человек открыл карточку.
async function updateCategories(monitor, text) {
  const state = await getTicketState(monitor.id);
  const old = parseJson(state && state.categories_json);
  const url = String(text || '').trim() ? parseHallplanUrl(text) : old && old.url;
  if (!url) throw new Error('Нужна ссылка из ответа hallplan вида https://….svc.cdn.yandex.net/hallplans/…');
  const res = await timingFetch(url, { timeoutMs: 15000, decode: true });
  if (res.statusCode !== 200) throw new Error(`Яндекс ответил HTTP ${res.statusCode}. Возможно, ссылка устарела: обновите страницу билетов и возьмите новую`);
  const items = parseHallplan(res.body);
  // Время самого файла честнее времени запроса: Яндекс может не обновлять его, пока страницу никто не открывает.
  const ts = Date.parse(res.headers && res.headers['last-modified']) || Date.now();
  if (old && old.url === url && JSON.stringify(old.items) === JSON.stringify(items)) {
    const same = { ...old, ts: Math.max(old.ts, ts) };
    await setTicketCategories(monitor.id, JSON.stringify(same));
    return { ...same, changed: false };
  }
  const next = { ts, url, items, prev: old ? { ts: old.ts, items: old.items } : null };
  await setTicketCategories(monitor.id, JSON.stringify(next));
  return { ...next, changed: true };
}

function parseJson(text) {
  try { return text ? JSON.parse(text) : null; } catch { return null; }
}

async function checkTickets(monitor) {
  const start = Date.now();
  const target = parseTicketUrl(monitor.url);
  if (!target) return { ok: false, responseMs: 0, statusCode: null, error: 'Неверная ссылка на виджет Яндекс Билетов', contentOk: null };
  const url = `https://${target.host}/api/tickets/v1/sessions/${encodeURIComponent(target.sessionKey)}?clientKey=${encodeURIComponent(target.clientKey)}`;
  try {
    const res = await timingFetch(url, { timeoutMs: monitor.timeoutMs || 8000, decode: true });
    const base = { responseMs: Date.now() - start, statusCode: res.statusCode, timing: res.timing, contentOk: null };
    if (res.statusCode !== 200) return { ...base, ok: false, error: `Яндекс Билеты ответили HTTP ${res.statusCode}` };
    try {
      const tickets = parseTicketResponse(res.body);
      tickets.sessions = await fetchEventSessions(target, tickets.regionId, monitor.timeoutMs || 8000);
      return { ...base, ok: true, error: null, contentOk: true, tickets };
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

// Новые и пропавшие цены, новые дни. known - что видели раньше ({ prices: {значение: в продаже ли}, sessions: {id: дата} }) или null.
function decideCategories(known, cur) {
  const events = [];
  const first = !known;
  const next = { prices: { ...(known && known.prices) }, sessions: known && known.sessions ? { ...known.sessions } : null };
  // при закрытой продаже или пустом остатке Яндекс может убрать цены целиком: это не пропажа категорий
  if (cur.saleStatus === 'available' && cur.remaining > 0 && cur.prices && cur.prices.length) {
    const now = new Map(cur.prices.map((p) => [String(p.value), p]));
    for (const [key, p] of now) {
      if (!first && next.prices[key] === undefined) events.push({ kind: 'newPrice', price: p });
      else if (!first && next.prices[key] === false) events.push({ kind: 'backPrice', price: p });
      next.prices[key] = true;
    }
    for (const key of Object.keys(next.prices)) {
      if (next.prices[key] && !now.has(key)) {
        events.push({ kind: 'gonePrice', price: { value: Number(key), currency: cur.prices[0].currency } });
        next.prices[key] = false;
      }
    }
  }
  if (cur.sessions) {
    const firstSessions = !next.sessions;
    next.sessions = next.sessions || {};
    for (const x of cur.sessions) {
      if (!firstSessions && next.sessions[x.id] === undefined) events.push({ kind: 'newSession', session: x });
      next.sessions[x.id] = x.date;
    }
  }
  return { events, known: next };
}

// --- Счётчик продаж ---
// Яндекс отдаёт только остаток, поэтому продажи считаем по его изменениям и храним итог в базе:
// он не зависит от перезапусков и от удаления старой истории.
//  - остаток уменьшился: продано;
//  - вырос немного: вернулась бронь или билет, вычитаем;
//  - вырос больше чем на BIG_JUMP: организатор добавил билеты, на продажи не влияет;
//  - любое изменение больше BIG_JUMP учитываем, только если его подтвердила следующая проверка: разовый сбой не испортит счёт;
//  - при закрытой продаже не считаем: остаток там может обнуляться.
const BIG_JUMP = 30;
const KEEP_DAYS = 400;

function countSales(sales, cur, now) {
  if (cur.saleStatus !== 'available') return sales;
  if (!sales) return { since: now, last: cur.remaining, sold: 0, added: 0, pending: null, days: {} };
  const next = { ...sales, pending: null, days: { ...sales.days } };
  const diff = sales.last - cur.remaining; // больше нуля - билетов стало меньше
  if (Math.abs(diff) > BIG_JUMP && Math.sign(diff) !== sales.pending) { next.pending = Math.sign(diff); return next; }
  next.last = cur.remaining;
  if (diff < -BIG_JUMP) next.added += -diff;
  else if (diff !== 0) {
    const day = notifyDay(now);
    next.sold += diff;
    next.days[day] = (next.days[day] || 0) + diff;
    for (const d of Object.keys(next.days).sort().slice(0, -KEEP_DAYS)) delete next.days[d];
  }
  return next;
}

// Продолжает сохранённый счёт. Первый раз восстанавливает его из накопленной истории остатка.
async function nextSales(monitor, prev, cur, now) {
  const target = parseTicketUrl(monitor.url);
  const key = target ? target.sessionKey : null;
  let sales = parseJson(prev && prev.sales_json);
  if (sales && sales.key !== key) sales = null; // в мониторе указали другое событие
  else if (!sales) {
    for (const s of await getTicketSamples(monitor.id, 0)) sales = countSales(sales, { remaining: s.remaining, saleStatus: s.sale_status }, s.ts);
  }
  const next = countSales(sales, cur, now);
  return next && { ...next, key };
}

function soldBeforeOf(monitor) {
  const n = monitor.tickets && monitor.tickets.soldBefore;
  return Number.isInteger(n) && n >= 0 ? n : 0;
}

// Что показать: total - вместе с проданными до начала учёта, если их число указано в настройках
function salesView(monitor, state, now = Date.now()) {
  const s = parseJson(state && state.sales_json);
  if (!s) return null;
  const before = soldBeforeOf(monitor);
  return {
    total: Math.max(0, before + s.sold), before, counted: s.sold, since: s.since, added: s.added, pending: !!s.pending,
    today: s.days[notifyDay(now)] || 0,
    days: Object.entries(s.days).sort((a, b) => (a[0] < b[0] ? 1 : -1)).map(([day, sold]) => ({ day, sold })),
  };
}

const num = (n) => n.toLocaleString('ru-RU');
const CURRENCY = { kzt: '₸', rub: '₽', byn: 'Br' };
const money = (p) => `${num(p.value / 100)} ${CURRENCY[p.currency] || p.currency.toUpperCase()}`.trim();
const signed = (n) => `${n > 0 ? '+' : '−'}${num(Math.abs(n))}`;

function dateText(iso) {
  const m = /^(\d{4})-(\d\d)-(\d\d)T(\d\d:\d\d)/.exec(iso);
  return m ? `${m[3]}.${m[2]}.${m[1]} ${m[4]}` : iso || 'дата не указана';
}

// Все события одной проверки собираются в одно сообщение. Заголовок - по самому важному.
function buildMessage(monitor, cur, events, { baseline, threshold, categories, sales }) {
  const nameOf = (p) => {
    const names = ((categories && categories.items) || []).filter((c) => c.value === p.value).map((c) => c.name);
    return names.length ? `${names.join(', ')}, ${money(p)}` : money(p);
  };
  const diff = baseline === null || baseline === undefined ? 0 : cur.remaining - baseline;
  const TITLES = {
    closed: () => ['🔴', 'продажа закрыта', `Продажа закрыта (статус: ${cur.saleStatus}).`],
    soldout: () => ['🔴', 'билеты закончились', 'Свободных билетов не осталось.'],
    newSession: (e) => ['🆕', 'появились билеты на новый день', `Новый день: ${dateText(e.session.date)}${e.session.prices.length ? `, цены ${e.session.prices.map(money).join(', ')}` : ''}${e.session.remaining !== null ? `, осталось ${num(e.session.remaining)}` : ''}.`],
    newPrice: (e) => ['🆕', `новая категория билетов, ${money(e.price)}`, `Появилась новая цена: ${money(e.price)}. Обычно это новый вид билетов, но может быть и смена цены.`],
    low: () => ['⚠️', `мало билетов, осталось ${num(cur.remaining)}`, `Остаток опустился ниже ${num(threshold)}.`],
    opened: () => ['✅', 'продажа снова открыта', 'Билеты снова можно купить.'],
    backPrice: (e) => ['✅', `снова в продаже: ${nameOf(e.price)}`, `Снова в продаже: ${nameOf(e.price)}.`],
    gonePrice: (e) => ['ℹ️', `больше не продаётся: ${nameOf(e.price)}`, `Больше не продаётся: ${nameOf(e.price)}. Билеты закончились, сняты с продажи или сменили цену.`],
    change: () => [diff < 0 ? '📉' : '📈', `${diff < 0 ? 'билетов стало меньше' : 'билетов стало больше'}: ${num(cur.remaining)} (${signed(diff)})`, null],
  };
  const order = Object.keys(TITLES);
  const sorted = [...events].sort((a, b) => order.indexOf(a.kind) - order.indexOf(b.kind));
  const parts = sorted.map((e) => TITLES[e.kind](e));
  const lines = parts.map((p) => p[2]).filter(Boolean);
  lines.push(`Осталось: ${num(cur.remaining)}${diff ? ` (было ${num(baseline)}, ${signed(diff)})` : ''}`);
  if (sales) lines.push(`Продано${sales.before ? '' : ' с начала учёта'}: ${num(sales.total)}, сегодня ${num(sales.today)}${sales.pending ? ' (без последнего крупного изменения, его проверит следующий запрос)' : ''}`);
  lines.push(`Время: ${formatNotifyTime()}`);
  return [`${parts[0][0]} ${monitor.name}: ${parts[0][1]}`, lines.join('\n')];
}

// Записывает остаток и шлёт уведомление. muted (обслуживание): история пишется, уведомления
// откладываются - после обслуживания сравнение пойдёт с последним сообщённым состоянием.
async function processTickets(monitor, cur, { muted = false, now = Date.now() } = {}) {
  const threshold = thresholdOf(monitor);
  const step = changeStepOf(monitor);
  const prev = await getTicketState(monitor.id);
  const sales = await nextSales(monitor, prev, cur, now); // до записи новой точки: историю читает без неё
  const last = await getLastTicketSample(monitor.id);
  if (!last || last.remaining !== cur.remaining || last.sale_status !== cur.saleStatus || now - last.ts >= SAMPLE_EVERY_MS) {
    await addTicketSample(monitor.id, now, cur.remaining, cur.saleStatus);
  }
  const state = { ts: now, remaining: cur.remaining, saleStatus: cur.saleStatus, pricesJson: JSON.stringify(cur.prices || []), salesJson: sales ? JSON.stringify(sales) : null };

  if (muted) {
    await setTicketState(monitor.id, {
      ...state,
      lowNotified: (prev && prev.low_notified) || 0,
      notifiedSaleStatus: prev ? prev.notified_sale_status : null,
      notifiedRemaining: prev ? prev.notified_remaining : null,
      knownJson: prev ? prev.known_json : null,
    });
    return [];
  }

  const d = decideAlerts(prev, cur, threshold);
  const c = decideCategories(parseJson(prev && prev.known_json), cur);
  const events = [...d.alerts.map((kind) => ({ kind })), ...c.events];
  // Сравниваем с последним сообщённым числом: при шаге 10 десять продаж по одному билету тоже дадут сообщение.
  const baseline = prev ? prev.notified_remaining ?? prev.last_remaining : null;
  if (baseline !== null && step > 0 && Math.abs(cur.remaining - baseline) >= step) events.push({ kind: 'change' });

  // Состояние сохраняем до отправки: сбой отправки не должен повторять сообщение на каждой проверке.
  await setTicketState(monitor.id, {
    ...state,
    lowNotified: d.lowNotified,
    notifiedSaleStatus: d.notifiedSaleStatus,
    notifiedRemaining: events.length || baseline === null ? cur.remaining : baseline,
    knownJson: JSON.stringify(c.known),
  });
  if (events.length) await notifyTickets(...buildMessage(monitor, cur, events, { baseline, threshold, categories: parseJson(prev && prev.categories_json), sales: salesView(monitor, { sales_json: state.salesJson }, now) }));
  return events.map((e) => e.kind);
}

// Что показать в панели: виды из последнего ручного обновления и цены, которые сейчас в продаже
function categoriesView(state) {
  const saved = parseJson(state && state.categories_json);
  const prices = parseJson(state && state.prices_json) || [];
  const items = saved ? saved.items : [];
  const before = new Map(((saved && saved.prev && saved.prev.items) || []).map((i) => [i.name, i.remaining]));
  return {
    updatedAt: saved ? saved.ts : null,
    previousAt: saved && saved.prev ? saved.prev.ts : null,
    items: [
      ...items.map((i) => ({ ...i, onSale: !prices.length || prices.some((p) => p.value === i.value), change: before.has(i.name) ? i.remaining - before.get(i.name) : null, isNew: !!(saved.prev && !before.has(i.name)) })),
      ...prices.filter((p) => !items.some((i) => i.value === p.value)).map((p) => ({ name: null, remaining: null, value: p.value, currency: p.currency, onSale: true, change: null, isNew: false })),
    ],
  };
}

module.exports = { countSales, salesView, updateCategories, categoriesView, parseHallplanUrl, parseHallplan, parseEventSessions, decideCategories, buildMessage, checkTickets, processTickets, parseTicketUrl, parseTicketResponse, decideAlerts, thresholdOf, DEFAULT_THRESHOLD, MIN_INTERVAL_SEC };
