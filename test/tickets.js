// Логика монитора билетов: разбор ссылки, разбор ответа, когда слать уведомления.
// Базе и сети не обращается: node test/tickets.js
process.env.DATABASE_URL = process.env.DATABASE_URL || 'postgres://x:x@127.0.0.1:1/x';
const assert = require('assert');
const { parseTicketUrl, parseTicketResponse, decideAlerts } = require('../tickets');

const good = 'https://widget.afisha.yandex.kz/w/sessions/MTEzOTgxfDk0MDUxNQ?clientKey=11111111-2222-3333-4444-555555555555&widgetName=w3';
assert.strictEqual(parseTicketUrl(good).sessionKey, 'MTEzOTgxfDk0MDUxNQ');
for (const bad of ['', 'x', good.replace('https', 'http'), good.replace('widget.afisha.yandex.kz', 'widget.afisha.yandex.kz.evil.com'),
  good.replace('widget.afisha.yandex.kz', '127.0.0.1'), good.replace(/clientKey=[^&]+/, ''), good.replace('/w/sessions/', '/w/events/')]) {
  assert.strictEqual(parseTicketUrl(bad), null, bad);
}

const body = (s) => JSON.stringify({ status: 'success', result: { session: s } });
assert.deepStrictEqual(parseTicketResponse(body({ availableSeatCount: 522, saleStatus: 'available' })), { remaining: 522, saleStatus: 'available', prices: [], regionId: null });
assert.throws(() => parseTicketResponse('<html>'), /не JSON/);
assert.throws(() => parseTicketResponse(body({ saleStatus: 'available' })), /нет остатка/);
assert.throws(() => parseTicketResponse('{"status":"error","statusCode":"MISSING_ANTIBOT_TOKEN"}'), /MISSING_ANTIBOT_TOKEN/);

// последовательность проверок при пороге 100
let prev = null;
const step = (remaining, saleStatus = 'available') => {
  const d = decideAlerts(prev, { remaining, saleStatus }, 100);
  prev = { low_notified: d.lowNotified, notified_sale_status: d.notifiedSaleStatus };
  return d.alerts.join(',');
};
const seq = [[522, ''], [100, ''], [99, 'low'], [90, ''], [105, ''], [98, ''], [111, ''], [95, 'low'], [0, 'soldout'], [2, ''], [0, '']];
for (const [n, want] of seq) assert.strictEqual(step(n), want, `остаток ${n}`);
assert.strictEqual(step(0, 'closed'), 'closed');
assert.strictEqual(step(0, 'closed'), '');
assert.strictEqual(step(300), 'opened');
prev = null;
assert.strictEqual(step(50, 'closed'), '', 'первый запуск при закрытой продаже молчит');
assert.strictEqual(step(50), 'opened,low');

// категории: первая проверка молчит, дальше только новое и пропавшее
const { decideCategories, buildMessage, parseHallplanUrl, parseHallplan, parseEventSessions } = require('../tickets');
const kzt = (...v) => v.map((value) => ({ value, currency: 'kzt' }));
let known = null;
const cat = (prices, sessions, extra) => {
  const d = decideCategories(known, { saleStatus: 'available', remaining: 10, prices: kzt(...prices), sessions: sessions && sessions.map((id) => ({ id, date: '2027-06-25T10:00+05:00', remaining: 5, prices: [] })), ...extra });
  known = JSON.parse(JSON.stringify(d.known));
  return d.events.map((e) => e.kind).join(',');
};
assert.strictEqual(cat([2500000, 1500000], null), '');
assert.strictEqual(cat([2500000, 1500000], ['1']), '', 'первый удачный список дней молчит');
assert.strictEqual(cat([2500000, 1500000, 900000], ['1']), 'newPrice');
assert.strictEqual(cat([2500000, 900000], ['1', '2']), 'gonePrice,newSession');
assert.strictEqual(cat([2500000, 900000], null), '');
assert.strictEqual(cat([], ['1', '2']), '', 'пустой список цен - не пропажа');
assert.strictEqual(cat([], ['1', '2'], { saleStatus: 'closed' }), '');
assert.strictEqual(cat([2500000, 1500000, 900000], ['1', '2']), 'backPrice');

const [subject, text] = buildMessage({ name: 'CC' }, { remaining: 486, saleStatus: 'available' }, [{ kind: 'change' }, { kind: 'newPrice', price: kzt(900000)[0] }], { baseline: 522, threshold: 100 });
assert.ok(/^🆕 CC: новая категория билетов, 9.000 ₸$/.test(subject), subject);
assert.ok(text.includes('Осталось: 486 (было 522, −36)'), text);

const cdn = 'https://abc123.svc.cdn.yandex.net/hallplans/' + 'a6'.repeat(32);
assert.strictEqual(parseHallplanUrl(cdn), cdn);
assert.strictEqual(parseHallplanUrl(JSON.stringify({ status: 'completed', url: cdn })), cdn);
for (const bad of ['', '{', 'http' + cdn.slice(5), cdn.replace('.yandex.net', '.yandex.net.evil.com'), cdn.replace('abc123.svc', 'evil.com/x.svc'), 'https://127.0.0.1/hallplans/' + 'a6'.repeat(32)]) assert.strictEqual(parseHallplanUrl(bad), null, bad);
assert.deepStrictEqual(parseHallplan(JSON.stringify({ result: { hallplan: { levels: [{ name: 'Взрослый', availableSeatCount: 354, prices: [{ currencyCode: 'kzt', value: 2500000 }] }] } } })),
  [{ name: 'Взрослый', remaining: 354, value: 2500000, currency: 'kzt' }]);
assert.strictEqual(parseEventSessions(JSON.stringify({ result: { venues: { items: [{ sessions: [{ id: 7, sessionDate: 'd', availableSeatCount: 3, prices: [] }] }] } } }))[0].id, '7');

// счётчик продаж
const { countSales, salesView } = require('../tickets');
let sales = null;
const sell = (remaining, saleStatus = 'available', day = 1) => { sales = countSales(sales, { remaining, saleStatus }, Date.UTC(2026, 11, day, 12)); return [sales.sold, sales.added]; };
const salesSeq = [
  [[522], 0, 0], [[517], 5, 0], [[519], 3, 0], // двое вернули бронь
  [[0], 3, 0], [[518], 4, 0], // сбой на одну проверку не считаем
  [[400], 4, 0], [[399], 123, 0], // крупная покупка подтвердилась
  [[599], 123, 0], [[598], 123, 199], // добавили билеты
  [[0, 'closed'], 123, 199], [[590, 'available', 2], 131, 199], // закрытая продажа счёт не трогает
];
for (const [args, sold, added] of salesSeq) assert.deepStrictEqual(sell(...args), [sold, added], `счётчик: ${args}`);
const view = salesView({ tickets: { soldBefore: 1000 } }, { sales_json: JSON.stringify(sales) }, Date.UTC(2026, 11, 2, 13));
assert.deepStrictEqual([view.total, view.today, view.days], [1131, 8, [{ day: '2026-12-02', sold: 8 }, { day: '2026-12-01', sold: 123 }]]);
assert.strictEqual(salesView({}, null), null);

// сжатый ответ, как у CDN Яндекса: через настоящий HTTP
const http = require('http');
const zlib = require('zlib');
const { timingFetch } = require('../timingFetch');
const plan = JSON.stringify({ result: { hallplan: { levels: [{ name: 'Детский', availableSeatCount: 144, prices: [{ currencyCode: 'kzt', value: 1500000 }] }] } } });
const PACK = { gzip: zlib.gzipSync, br: zlib.brotliCompressSync, deflate: zlib.deflateSync, '': (b) => Buffer.from(b) };
const srv = http.createServer((req, res) => {
  const enc = req.url.slice(1);
  if (enc === 'broken') { res.writeHead(200, { 'content-encoding': 'gzip' }); return res.end('не архив'); }
  res.writeHead(200, enc ? { 'content-encoding': enc } : {});
  res.end(PACK[enc](plan));
}).listen(0, '127.0.0.1', async () => {
  const at = (p) => `http://127.0.0.1:${srv.address().port}/${p}`;
  for (const enc of Object.keys(PACK)) {
    assert.strictEqual(parseHallplan((await timingFetch(at(enc), { decode: true })).body)[0].remaining, 144, enc || 'без сжатия');
  }
  assert.notStrictEqual((await timingFetch(at('gzip'))).body, plan, 'обычные мониторы ответ не распаковывают');
  await assert.rejects(timingFetch(at('broken'), { decode: true }), /распаковать/);
  srv.close();
  console.log('ok');
  process.exit(0);
});
