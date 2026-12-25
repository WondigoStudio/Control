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
assert.deepStrictEqual(parseTicketResponse(body({ availableSeatCount: 522, saleStatus: 'available' })), { remaining: 522, saleStatus: 'available' });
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
console.log('ok');
