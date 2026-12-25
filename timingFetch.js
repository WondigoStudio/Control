const http = require('http');
const https = require('https');
const zlib = require('zlib');
const { URL } = require('url');

const MAX_DECODED = 20 * 1024 * 1024; // защита от "архивной бомбы"

// CDN Яндекса отдаёт файлы сжатыми, даже если мы этого не просили
function decodeBody(buf, encoding) {
  const enc = String(encoding || '').trim().toLowerCase();
  const opts = { maxOutputLength: MAX_DECODED };
  if (!buf.length) return buf;
  if (enc === 'gzip' || enc === 'x-gzip') return zlib.gunzipSync(buf, opts);
  if (enc === 'br') return zlib.brotliDecompressSync(buf, opts);
  if (enc === 'deflate') return zlib.inflateSync(buf, opts);
  return buf;
}

// Выполняет HTTP(S)-запрос через низкоуровневые модули Node,
// чтобы зафиксировать время каждого этапа: DNS, TCP-подключение, TLS, ответ сервера.
// decode: распаковать сжатый ответ. По умолчанию выключено, чтобы у обычных мониторов не изменился размер ответа.
function timingFetch(url, { timeoutMs = 8000, decode = false } = {}) {
  return new Promise((resolve, reject) => {
    const parsed = new URL(url);
    const isHttps = parsed.protocol === 'https:';
    const lib = isHttps ? https : http;

    const start = Date.now();
    const marks = { dns: null, tcp: null, tls: null, ttfb: null, total: null };

    const req = lib.request(
      {
        hostname: parsed.hostname,
        port: parsed.port || (isHttps ? 443 : 80),
        path: parsed.pathname + parsed.search,
        method: 'GET',
        headers: { 'User-Agent': 'StatusMonitor/1.0' },
        timeout: timeoutMs,
      },
      (res) => {
        marks.ttfb = Date.now() - start;
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          marks.total = Date.now() - start;
          let body = Buffer.concat(chunks);
          if (decode) {
            try { body = decodeBody(body, res.headers['content-encoding']); } catch (e) { return reject(new Error('Не удалось распаковать ответ: ' + e.message)); }
          }
          resolve({
            statusCode: res.statusCode,
            headers: res.headers,
            body: body.toString('utf-8'),
            timing: marks,
          });
        });
      }
    );

    req.on('socket', (socket) => {
      socket.on('lookup', () => { marks.dns = Date.now() - start; });
      socket.on('connect', () => { marks.tcp = Date.now() - start; });
      socket.on('secureConnect', () => { marks.tls = Date.now() - start; });
    });

    req.on('timeout', () => {
      req.destroy(new Error('Таймаут подключения'));
    });

    req.on('error', (e) => reject(e));
    req.end();
  });
}

module.exports = { timingFetch };
