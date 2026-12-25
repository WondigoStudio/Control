const grid = document.getElementById('grid');
const globalDot = document.getElementById('globalDot');
const summaryText = document.getElementById('summaryText');
const clockEl = document.getElementById('clock');
const sortBtn = document.getElementById('sortBtn');

const logoutBtn = document.getElementById('logoutBtn');
if (logoutBtn) {
  logoutBtn.addEventListener('click', async () => {
    await fetch('/api/logout', { method: 'POST' });
    window.location.href = '/login.html';
  });
}

// --- Управление мониторами (Этап 9) ---

const monitorFormModal = document.getElementById('monitorFormModal');
const monitorForm = document.getElementById('monitorForm');
const monitorFormTitle = document.getElementById('monitorFormTitle');
const formError = document.getElementById('formError');
const deleteMonitorBtn = document.getElementById('deleteMonitorBtn');
let editingMonitorId = null; // null = создаём новый

document.getElementById('addMonitorBtn').addEventListener('click', () => openMonitorForm(null));
document.getElementById('monitorFormClose').addEventListener('click', closeMonitorForm);
monitorFormModal.addEventListener('click', (e) => { if (e.target === monitorFormModal) closeMonitorForm(); });

document.getElementById('f_type').addEventListener('change', () => {
  // билеты опрашиваем реже: чаще раза в 5 минут сервер не примет
  const interval = document.getElementById('f_intervalSec');
  if (document.getElementById('f_type').value === 'tickets' && Number(interval.value) < 300) interval.value = 600;
  updateFormFieldsVisibility();
});
document.getElementById('f_recoveryProvider').addEventListener('change', updateFormFieldsVisibility);
document.getElementById('f_crawlEnabled').addEventListener('change', updateFormFieldsVisibility);

function updateFormFieldsVisibility() {
  const type = document.getElementById('f_type').value;
  const isTickets = type === 'tickets';
  document.getElementById('row_url').hidden = type !== 'http' && !isTickets;
  document.getElementById('f_urlLabel').textContent = isTickets ? 'Ссылка на виджет Яндекс Билетов' : 'URL';
  document.getElementById('f_url').placeholder = isTickets ? 'https://widget.afisha.yandex.kz/w/sessions/...?clientKey=...' : 'https://example.com';
  document.getElementById('row_ticketThreshold').hidden = !isTickets;
  document.getElementById('row_ticketStep').hidden = !isTickets;
  document.getElementById('row_ticketSoldBefore').hidden = !isTickets;
  for (const id of ['row_hosting', 'row_recovery', 'row_failover']) document.getElementById(id).hidden = isTickets;
  document.getElementById('row_botToken').hidden = type !== 'telegram_bot';
  document.getElementById('row_expectedStatus').hidden = type !== 'http';
  document.getElementById('row_expectedContent').hidden = type !== 'http';
  document.getElementById('row_expectedContentAbsent').hidden = type !== 'http';
  document.getElementById('row_crawlEnabled').hidden = type !== 'http';

  const provider = document.getElementById('f_recoveryProvider').value;
  document.getElementById('recoveryFields').hidden = isTickets || provider === 'none';

  const crawlEnabled = document.getElementById('f_crawlEnabled').checked;
  document.getElementById('crawlFields').hidden = type !== 'http' || !crawlEnabled;
}

async function openMonitorForm(monitor) {
  formError.textContent = '';
  editingMonitorId = monitor ? monitor.id : null;
  monitorFormTitle.textContent = monitor ? `Редактировать: ${monitor.name}` : 'Новый монитор';
  deleteMonitorBtn.hidden = !monitor;

  document.getElementById('f_id').value = monitor ? monitor.id : '';
  document.getElementById('f_id').disabled = !!monitor; // id менять нельзя после создания
  document.getElementById('f_name').value = monitor ? monitor.name : '';
  document.getElementById('f_type').value = monitor ? monitor.type : 'http';
  document.getElementById('f_url').value = monitor && monitor.url ? monitor.url : '';
  document.getElementById('f_ticketThreshold').value = monitor && monitor.tickets && Number.isInteger(monitor.tickets.threshold) ? monitor.tickets.threshold : 100;
  document.getElementById('f_ticketSoldBefore').value = monitor && monitor.tickets && Number.isInteger(monitor.tickets.soldBefore) ? monitor.tickets.soldBefore : 0;
  document.getElementById('f_ticketStep').value = monitor && monitor.tickets && Number.isInteger(monitor.tickets.changeStep) ? monitor.tickets.changeStep : 1;
  document.getElementById('f_botToken').value = monitor && monitor.botToken ? monitor.botToken : '';
  document.getElementById('f_intervalSec').value = monitor && monitor.intervalSec ? monitor.intervalSec : 60;
  document.getElementById('f_timeoutMs').value = monitor && monitor.timeoutMs ? monitor.timeoutMs : 8000;
  document.getElementById('f_expectedStatus').value = monitor && monitor.expectedStatus ? monitor.expectedStatus : 200;
  document.getElementById('f_expectedContent').value = monitor && monitor.expectedContent ? monitor.expectedContent : '';
  document.getElementById('f_expectedContentAbsent').value = monitor && monitor.expectedContentAbsent
    ? (Array.isArray(monitor.expectedContentAbsent) ? monitor.expectedContentAbsent.join(', ') : monitor.expectedContentAbsent)
    : '';
  document.getElementById('f_hosting').value = monitor && monitor.hosting ? monitor.hosting : 'other';
  document.getElementById('f_group').value = monitor && monitor.group ? monitor.group : '';

  const crawl = monitor && monitor.crawl ? monitor.crawl : null;
  document.getElementById('f_crawlEnabled').checked = !!(crawl && crawl.enabled);
  document.getElementById('f_crawlMaxDepth').value = crawl && crawl.maxDepth !== undefined ? crawl.maxDepth : 2;
  document.getElementById('f_crawlMaxPages').value = crawl && crawl.maxPages !== undefined ? crawl.maxPages : 40;
  document.getElementById('f_crawlIntervalSec').value = crawl && crawl.intervalSec !== undefined ? crawl.intervalSec : 3600;
  document.getElementById('f_crawlNotify').checked = !crawl || crawl.notifyOnChange !== false;
  document.getElementById('f_crawlUseBrowser').checked = !!(crawl && crawl.useBrowser);
  document.getElementById('f_crawlWatchSelector').value = crawl && crawl.watchSelector ? crawl.watchSelector : '';
  document.getElementById('f_crawlIgnoreSelectors').value = crawl && crawl.ignoreSelectors ? crawl.ignoreSelectors : '';
  document.getElementById('f_crawlTrackImages').checked = !!(crawl && crawl.trackImages);

  const recovery = monitor && monitor.recovery ? monitor.recovery : (monitor && monitor.deployHookUrl ? { provider: 'render', deployHookUrl: monitor.deployHookUrl, afterFails: monitor.restartAfterFails } : null);
  document.getElementById('f_recoveryProvider').value = recovery ? recovery.provider : 'none';
  document.getElementById('f_deployHookUrl').value = recovery && recovery.deployHookUrl ? recovery.deployHookUrl : '';
  document.getElementById('f_afterFails').value = recovery && recovery.afterFails ? recovery.afterFails : 3;
  document.getElementById('f_maxAttempts').value = recovery && recovery.maxAttempts ? recovery.maxAttempts : 2;
  document.getElementById('f_maxPerHour').value = recovery && recovery.maxPerHour ? recovery.maxPerHour : 5;

  document.getElementById('f_backupUrl').value = monitor && monitor.failover && monitor.failover.backupUrl ? monitor.failover.backupUrl : '';

  const flapping = monitor && monitor.flapping ? monitor.flapping : null;
  document.getElementById('f_flappingEnabled').checked = !flapping || flapping.enabled !== false;
  document.getElementById('f_flappingWindow').value = flapping && flapping.windowMinutes ? flapping.windowMinutes : 10;
  document.getElementById('f_flappingThreshold').value = flapping && flapping.threshold ? flapping.threshold : 3;

  updateFormFieldsVisibility();
  monitorFormModal.hidden = false;
}

function closeMonitorForm() {
  monitorFormModal.hidden = true;
}

function buildMonitorPayload() {
  const type = document.getElementById('f_type').value;
  const payload = {
    id: document.getElementById('f_id').value.trim(),
    name: document.getElementById('f_name').value.trim(),
    type,
    intervalSec: parseInt(document.getElementById('f_intervalSec').value, 10) || 60,
    timeoutMs: parseInt(document.getElementById('f_timeoutMs').value, 10) || 8000,
    hosting: document.getElementById('f_hosting').value,
    group: document.getElementById('f_group').value.trim() || null,
  };

  if (type === 'http') {
    payload.url = document.getElementById('f_url').value.trim();
    payload.expectedStatus = parseInt(document.getElementById('f_expectedStatus').value, 10) || 200;
    const expectedContent = document.getElementById('f_expectedContent').value.trim();
    if (expectedContent) payload.expectedContent = expectedContent;
    const expectedContentAbsent = document.getElementById('f_expectedContentAbsent').value.trim();
    if (expectedContentAbsent) {
      payload.expectedContentAbsent = expectedContentAbsent.split(',').map((s) => s.trim()).filter(Boolean);
    }
    payload.crawl = {
      enabled: document.getElementById('f_crawlEnabled').checked,
      maxDepth: parseInt(document.getElementById('f_crawlMaxDepth').value, 10) || 0,
      maxPages: parseInt(document.getElementById('f_crawlMaxPages').value, 10) || 40,
      intervalSec: parseInt(document.getElementById('f_crawlIntervalSec').value, 10) || 3600,
      sameHostOnly: true,
      notifyOnChange: document.getElementById('f_crawlNotify').checked,
      useBrowser: document.getElementById('f_crawlUseBrowser').checked,
      watchSelector: document.getElementById('f_crawlWatchSelector').value.trim(),
      ignoreSelectors: document.getElementById('f_crawlIgnoreSelectors').value.trim(),
      trackImages: document.getElementById('f_crawlTrackImages').checked,
    };
  } else if (type === 'tickets') {
    payload.url = document.getElementById('f_url').value.trim();
    const threshold = parseInt(document.getElementById('f_ticketThreshold').value, 10);
    const changeStep = parseInt(document.getElementById('f_ticketStep').value, 10);
    payload.tickets = { threshold: Number.isNaN(threshold) ? 100 : threshold, changeStep: Number.isNaN(changeStep) ? 1 : changeStep, soldBefore: parseInt(document.getElementById('f_ticketSoldBefore').value, 10) || 0 };
  } else {
    payload.botToken = document.getElementById('f_botToken').value.trim();
  }

  const recoveryProvider = document.getElementById('f_recoveryProvider').value;
  if (recoveryProvider !== 'none' && type !== 'tickets') {
    payload.recovery = {
      provider: recoveryProvider,
      enabled: true,
      deployHookUrl: document.getElementById('f_deployHookUrl').value.trim(),
      afterFails: parseInt(document.getElementById('f_afterFails').value, 10) || 3,
      maxAttempts: parseInt(document.getElementById('f_maxAttempts').value, 10) || 2,
      retryAfterFails: 10,
      maxPerHour: parseInt(document.getElementById('f_maxPerHour').value, 10) || 5,
    };
  } else {
    payload.recovery = { provider: 'none' };
  }

  const backupUrl = document.getElementById('f_backupUrl').value.trim();
  if (backupUrl && type !== 'tickets') {
    payload.failover = { backupUrl };
  }

  payload.flapping = {
    enabled: document.getElementById('f_flappingEnabled').checked,
    windowMinutes: parseInt(document.getElementById('f_flappingWindow').value, 10) || 10,
    threshold: parseInt(document.getElementById('f_flappingThreshold').value, 10) || 3,
  };

  return payload;
}

monitorForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  formError.textContent = '';
  const payload = buildMonitorPayload();

  try {
    const res = await fetch(
      editingMonitorId ? `/api/config/monitors/${editingMonitorId}` : '/api/config/monitors',
      {
        method: editingMonitorId ? 'PUT' : 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      }
    );
    const data = await res.json();
    if (!res.ok) {
      formError.textContent = data.error || 'Не удалось сохранить';
      return;
    }
    closeMonitorForm();
    loadMonitors();
  } catch (err) {
    formError.textContent = 'Ошибка соединения: ' + err.message;
  }
});

deleteMonitorBtn.addEventListener('click', async () => {
  if (!editingMonitorId) return;
  if (!confirm(`Удалить монитор "${document.getElementById('f_name').value}"? Это действие необратимо.`)) return;

  try {
    const res = await fetch(`/api/config/monitors/${editingMonitorId}`, { method: 'DELETE' });
    const data = await res.json();
    if (!res.ok) {
      formError.textContent = data.error || 'Не удалось удалить';
      return;
    }
    closeMonitorForm();
    closeDetail();
    loadMonitors();
  } catch (err) {
    formError.textContent = 'Ошибка соединения: ' + err.message;
  }
});

document.getElementById('checkNowBtn').addEventListener('click', async () => {
  if (!currentMonitor) return;
  const btn = document.getElementById('checkNowBtn');
  const resultBox = document.getElementById('checkNowResult');

  btn.disabled = true;
  btn.textContent = '⏳ Проверяю...';
  resultBox.hidden = true;

  try {
    const res = await fetch(`/api/monitors/${currentMonitor.id}/check-now`, { method: 'POST' });
    const result = await res.json();
    renderCheckNowResult(result, currentMonitor);
  } catch (e) {
    resultBox.hidden = false;
    resultBox.innerHTML = `<div class="empty" style="color:var(--down);">Ошибка: ${escapeHtml(e.message)}</div>`;
  } finally {
    btn.disabled = false;
    btn.textContent = '🔍 Проверить сейчас (подробно)';
  }
});

function checkRow(label, valueText, ok, warn) {
  const icon = ok === null ? '—' : (warn ? '⚠' : (ok ? '✓' : '✗'));
  const cls = ok === null ? 'cn-neutral' : (warn ? 'cn-warn' : (ok ? 'cn-ok' : 'cn-fail'));
  return `<div class="cn-row"><span class="cn-label">${escapeHtml(label)}</span><span class="cn-value">${escapeHtml(valueText)}</span><span class="cn-icon ${cls}">${icon}</span></div>`;
}

function renderCheckNowResult(result, monitor) {
  const resultBox = document.getElementById('checkNowResult');
  resultBox.hidden = false;

  let rows = '';

  if (result.timing) {
    const t = result.timing;
    const dns = t.dns ?? 0;
    const tcp = t.tcp !== null && t.tcp !== undefined ? Math.max(t.tcp - dns, 0) : null;
    const tls = t.tls !== null && t.tls !== undefined ? Math.max(t.tls - (t.tcp ?? dns), 0) : null;
    const server = t.ttfb !== null && t.ttfb !== undefined ? Math.max(t.ttfb - (t.tls ?? t.tcp ?? dns), 0) : null;
    const download = t.total !== null && t.total !== undefined ? Math.max(t.total - (t.ttfb ?? 0), 0) : null;

    if (t.dns !== null) rows += checkRow('DNS', `${dns} мс`, dns < 500, dns >= 200 && dns < 500);
    if (tcp !== null) rows += checkRow('TCP', `${tcp} мс`, tcp < 500, tcp >= 300 && tcp < 500);
    if (tls !== null) rows += checkRow('TLS', `${tls} мс`, tls < 800, tls >= 500 && tls < 800);
    if (server !== null) rows += checkRow('Сервер (TTFB)', `${server} мс`, server < 1500, server >= 1000 && server < 1500);
    if (download !== null) rows += checkRow('Загрузка', `${download} мс`, download < 800, download >= 500 && download < 800);
  }

  rows += '<div class="cn-divider"></div>';
  rows += checkRow('HTTP-статус', result.statusCode !== null ? String(result.statusCode) : '—', result.statusCode !== null ? (result.statusCode < 400) : null);
  rows += checkRow('Контент', result.contentOk === null ? 'не проверялось' : (result.contentOk ? 'совпадает' : 'не совпадает'), result.contentOk);

  if (monitor.ssl) {
    rows += checkRow('SSL-сертификат', monitor.ssl.daysLeft !== null && monitor.ssl.daysLeft !== undefined ? `ещё ${monitor.ssl.daysLeft} дн.` : (monitor.ssl.error || '—'), monitor.ssl.valid, monitor.ssl.valid && monitor.ssl.daysLeft <= 14);
  }

  const diagOk = result.ok;
  const diagLabel = diagOk ? 'HEALTHY' : (result.error || 'ОШИБКА');
  const diagCategory = diagOk ? null : null; // категория недоступна напрямую из check-now, используем текст ошибки

  resultBox.innerHTML = `
    <div class="cn-rows">${rows}</div>
    <div class="cn-diagnosis ${diagOk ? 'cn-diag-ok' : 'cn-diag-fail'}">
      Diagnosis: <b>${escapeHtml(diagLabel)}</b>
    </div>
  `;
}

document.getElementById('maintenanceBtn').addEventListener('click', async () => {
  if (!currentMonitor) return;

  const isOn = currentMonitor.maintenance && currentMonitor.maintenance.enabled;
  if (isOn) {
    await fetch(`/api/monitors/${currentMonitor.id}/maintenance`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ enabled: false }),
    });
    loadDetail(currentMonitor);
    loadMonitors();
    return;
  }

  const minutesStr = prompt('На сколько минут включить режим обслуживания?\n(оставь пустым — до ручного выключения)', '30');
  if (minutesStr === null) return; // отмена

  const minutes = minutesStr.trim() ? parseInt(minutesStr, 10) : null;
  await fetch(`/api/monitors/${currentMonitor.id}/maintenance`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ enabled: true, minutes }),
  });
  loadDetail(currentMonitor);
  loadMonitors();
});

document.getElementById('editMonitorBtn').addEventListener('click', async () => {
  if (!currentMonitor) return;
  const monitorId = currentMonitor.id;
  closeDetail();
  const res = await fetch('/api/config/monitors');
  const configs = await res.json();
  const fullConfig = configs.find((c) => c.id === monitorId);
  if (fullConfig) openMonitorForm(fullConfig);
});

const detail = document.getElementById('detail');
const detailTitle = document.getElementById('detailTitle');
const detailMeta = document.getElementById('detailMeta');
const detailChart = document.getElementById('detailChart');
const detailLog = document.getElementById('detailLog');
const detailStats = document.getElementById('detailStats');
const detailIncidents = document.getElementById('detailIncidents');
const periodSwitch = document.getElementById('periodSwitch');

let sortByReliability = false;
let currentMonitor = null;
let currentHours = 24;
let detailRefreshTimer = null;

document.getElementById('detailClose').onclick = () => closeDetail();
detail.addEventListener('click', (e) => { if (e.target === detail) closeDetail(); });

function closeDetail() {
  detail.hidden = true;
  currentMonitor = null;
  touchActivity(); // закрытие карточки — тоже осознанное действие, а не фоновый опрос
  if (detailRefreshTimer) {
    clearInterval(detailRefreshTimer);
    detailRefreshTimer = null;
  }
}

sortBtn.onclick = () => {
  sortByReliability = !sortByReliability;
  sortBtn.classList.toggle('active', sortByReliability);
  loadMonitors();
};

periodSwitch.addEventListener('click', (e) => {
  const btn = e.target.closest('button');
  if (!btn || !currentMonitor) return;
  [...periodSwitch.children].forEach((b) => b.classList.remove('active'));
  btn.classList.add('active');
  currentHours = parseInt(btn.dataset.hours, 10);
  chartZoomRange = null; // новый период — старый зум по времени больше не актуален
  loadDetail(currentMonitor);
});

function fmtTime(ts) {
  if (!ts) return '—';
  return new Date(ts).toLocaleString('ru-RU');
}

function fmtMs(ms) {
  if (ms === null || ms === undefined) return '—';
  return `${ms} мс`;
}

function fmtDuration(ms) {
  const min = Math.round(ms / 60000);
  if (min < 60) return `${min} мин`;
  const h = Math.floor(min / 60);
  const m = min % 60;
  if (h < 24) return `${h} ч ${m} мин`;
  const d = Math.floor(h / 24);
  return `${d} д ${h % 24} ч`;
}

function statusLabel(s) {
  if (s === 'up') return 'работает';
  if (s === 'down') return 'недоступен';
  return 'нет данных';
}

// Регистрирует "просмотровую" активность (открытие/закрытие карточки
// монитора) для inactivity-дайджеста на сервере — fire-and-forget,
// результат ответа нам не нужен, ошибка сети не должна ничего ломать
// в интерфейсе.
function touchActivity() {
  fetch('/api/activity/touch', { method: 'POST' }).catch(() => {});
}

// Кэш последнего списка мониторов из общего 15-секундного опроса
// (loadMonitors ниже). detailRefreshTimer переиспользует эти данные вместо
// собственного отдельного fetch('/api/monitors') — раньше при открытой
// детальной карточке список мониторов запрашивался ДВАЖДЫ каждые 15 сек
// двумя независимыми таймерами без всякой на то причины.
let latestMonitorsData = [];

async function loadMonitors() {
  const url = sortByReliability ? '/api/monitors?sort=reliability' : '/api/monitors';
  const res = await fetch(url);
  const data = await res.json();
  latestMonitorsData = data;
  renderGrid(data);
  updateSummary(data);
  loadSummaryBar();
}

async function loadSummaryBar() {
  const res = await fetch('/api/summary');
  const data = await res.json();
  renderSummaryBar(data);
}

function renderSummaryBar(data) {
  const box = document.getElementById('summaryBar');
  if (!data.length) { box.hidden = true; return; }
  box.hidden = false;
  box.innerHTML = `
    <div class="summary-title">Сводка за 7 дней · от наименее надёжного</div>
    <table class="summary-table">
      <thead>
        <tr><th>Объект</th><th>Аптайм 7д</th><th>Ср. отклик</th><th>Инцидентов</th></tr>
      </thead>
      <tbody>
        ${data.map((m) => `
          <tr>
            <td>${escapeHtml(m.name)}</td>
            <td class="${m.uptime7d !== null && m.uptime7d < 99 ? 'sum-warn' : 'sum-ok'}">${m.uptime7d ?? '—'}%</td>
            <td>${fmtMs(m.avgResponseMs)}</td>
            <td>${m.incidentsCount}</td>
          </tr>
        `).join('')}
      </tbody>
    </table>
  `;
}

function updateSummary(data) {
  const down = data.filter((m) => m.status === 'down').length;
  const total = data.length;
  if (down === 0) {
    globalDot.style.background = 'var(--up)';
    summaryText.textContent = `все системы в норме · ${total} объект(ов)`;
  } else {
    globalDot.style.background = 'var(--down)';
    summaryText.textContent = `${down} из ${total} недоступны`;
  }
}

function hostingLabel(hosting) {
  const labels = {
    render: 'Render',
    infinityfree: 'InfinityFree',
    vps: 'VPS',
    hidden_cloud: 'Hidden Cloud',
  };
  return labels[hosting] || null;
}

function categoryIcon(category) {
  const icons = {
    DNS_PROBLEM: '🌐',
    SSL_PROBLEM: '🔒',
    CONNECTION_REFUSED: '🚫',
    TIMEOUT: '⏱️',
    HTTP_ERROR: '⚠️',
    CONTENT_MISMATCH: '📄',
    HOSTING_PROBLEM: '🖥️',
    SUSPENDED: '💳',
    NETWORK_PROBLEM: '📡',
    UNKNOWN: '❓',
  };
  return icons[category] || '⚠️';
}

function sslBadgeHtml(ssl) {
  if (ssl.error && !ssl.valid) return '';
  if (ssl.daysLeft === null || ssl.daysLeft === undefined) return '';
  if (ssl.daysLeft <= 14) {
    return `<div class="ssl-mini warn">🔒 SSL истекает через ${ssl.daysLeft} дн.</div>`;
  }
  return '';
}

function renderGrid(data) {
  grid.innerHTML = '';
  data.forEach((m) => {
    const card = document.createElement('div');
    card.className = `card ${m.status}`;
    card.onclick = () => openDetail(m);

    card.innerHTML = `
      <div class="card__top">
        <div>
          <div class="card__name">${escapeHtml(m.name)}</div>
          <div class="card__target">${escapeHtml(m.target)}${hostingLabel(m.hosting) ? ` · <span class="host-badge">${escapeHtml(hostingLabel(m.hosting))}</span>` : ''}</div>
        </div>
        <span class="badge ${m.status}">${statusLabel(m.status)}</span>
      </div>
      ${m.ssl ? sslBadgeHtml(m.ssl) : ''}
      ${m.flapping ? '<div class="ssl-mini flapping-badge" title="Монитор нестабилен: несколько падений подряд за короткое время. Обычные уведомления о каждом падении/восстановлении временно приглушены — придёт одно сводное письмо, когда всё уляжется.">📶 нестабилен (flapping) · уведомления приглушены</div>' : ''}
      ${m.hasAutoRestart ? '<div class="ssl-mini" style="color:var(--up);">🔁 автоперезапуск настроен</div>' : ''}
      ${m.maintenance && m.maintenance.enabled ? '<div class="ssl-mini" style="color:var(--accent);">🔧 на обслуживании</div>' : ''}
      ${m.tickets && m.tickets.remaining !== null ? `<div class="ssl-mini" style="color:var(${m.tickets.remaining < m.tickets.threshold || m.tickets.saleStatus !== 'available' ? '--accent' : '--text'});">🎟 осталось билетов: ${m.tickets.remaining.toLocaleString('ru-RU')}${m.tickets.saleStatus !== 'available' ? ' · продажа закрыта' : ''}</div>` : ''}
      <div class="card__stats">
        <div>
          <div class="stat__value">${fmtMs(m.lastResponseMs)}</div>
          <div class="stat__label">отклик</div>
        </div>
        <div>
          <div class="stat__value">${m.uptime24h ?? '—'}%</div>
          <div class="stat__label">аптайм 24ч</div>
        </div>
        <div>
          <div class="stat__value">${m.uptime7d ?? '—'}%</div>
          <div class="stat__label">аптайм 7д</div>
        </div>
      </div>
      ${m.status === 'down' && m.lastErrorDiagnosis ? `
        <div class="card__error">
          <div class="diag-label">${categoryIcon(m.lastErrorDiagnosis.category)} ${escapeHtml(m.lastErrorDiagnosis.label)}</div>
          <div class="diag-explain">${escapeHtml(m.lastErrorDiagnosis.explanation)}</div>
        </div>
      ` : (m.status === 'down' && m.lastError ? `<div class="card__error">${escapeHtml(m.lastError)}</div>` : '')}
    `;
    grid.appendChild(card);
  });
}

async function openDetail(m) {
  currentMonitor = m;
  currentHours = 24;
  chartZoomRange = null; // открываем другой монитор — зум от предыдущего графика неприменим
  [...periodSwitch.children].forEach((b) => b.classList.toggle('active', b.dataset.hours === '24'));
  detail.hidden = false;
  detailTitle.textContent = m.name;
  document.getElementById('ticketsCatsRefreshMsg').textContent = '';
  document.getElementById('ticketsCatsMsg').textContent = '';
  touchActivity(); // осознанный клик по карточке — считается активностью для inactivity-дайджеста
  document.getElementById('checkNowResult').hidden = true;
  await loadDetail(m);

  if (detailRefreshTimer) clearInterval(detailRefreshTimer);
  detailRefreshTimer = setInterval(async () => {
    if (!currentMonitor || detail.hidden) return;
    // Берём свежие данные из общего опроса дашборда (latestMonitorsData,
    // обновляется тем же интервалом loadMonitors) вместо отдельного
    // fetch('/api/monitors') — тот же результат, но без дублирующего запроса.
    const fresh = latestMonitorsData.find((x) => x.id === currentMonitor.id);
    if (fresh) {
      currentMonitor = fresh;
      await loadDetail(fresh);
    }
  }, 15000);
  await refreshCategoriesOnView(m);
}

async function loadDetail(m) {
  detailMeta.innerHTML = `
    <span>статус: ${statusLabel(m.status)}</span>
    <span>последняя проверка: ${fmtTime(m.lastCheckedAt)}</span>
    ${m.flapping ? '<span style="color:var(--accent);" title="Несколько падений подряд за короткое время. Обычные уведомления о падении/восстановлении временно приглушены — придёт одно сводное письмо, когда всё уляжется.">📶 нестабилен (flapping) · уведомления приглушены</span>' : ''}
  `;

  const maintenanceBtn = document.getElementById('maintenanceBtn');
  const isInMaintenance = m.maintenance && m.maintenance.enabled;
  maintenanceBtn.textContent = isInMaintenance ? '🔧 выключить обслуживание' : '🔧 обслуживание';
  maintenanceBtn.classList.toggle('active', !!isInMaintenance);

  const days = Math.max(1, Math.round(currentHours / 24));

  const [historyRes, statsRes, incidentsRes, heatmapRes, restartsRes] = await Promise.all([
    fetch(`/api/monitors/${m.id}/history?hours=${currentHours}`),
    fetch(`/api/monitors/${m.id}/stats?hours=${currentHours}`),
    fetch(`/api/monitors/${m.id}/incidents?days=${days}`),
    fetch(`/api/monitors/${m.id}/heatmap?days=90`),
    fetch(`/api/monitors/${m.id}/restarts`),
  ]);

  const history = await historyRes.json();
  const stats = await statsRes.json();
  const incidents = await incidentsRes.json();
  const heatmap = await heatmapRes.json();
  const restarts = await restartsRes.json();

  renderStats(stats);
  renderChart(history);
  renderLog(history);
  renderIncidents(incidents);
  renderHeatmap(heatmap);
  renderSSL(m.ssl);
  renderTiming(history);
  renderRestarts(restarts);
  renderBotHealth(history);

  const cachedLocations = await fetch(`/api/monitors/${m.id}/locations`).then((r) => r.json());
  renderLocations(cachedLocations);

  await renderSpiderSection(m);
  await renderTickets(m);
}

// --- Базы данных ---

const dbModal = document.getElementById('dbModal');
let dbTimer = null;
let dbLastJob = null;

document.getElementById('dbBtn').addEventListener('click', () => { dbModal.hidden = false; dbLastJob = null; loadDbStatus(); });
document.getElementById('dbModalClose').addEventListener('click', closeDbModal);
dbModal.addEventListener('click', (e) => { if (e.target === dbModal) closeDbModal(); });
document.getElementById('dbSyncBtn').addEventListener('click', () => dbAction('/api/db/sync', 'Проверяю базы и копирую…'));

function closeDbModal() {
  dbModal.hidden = true;
  clearTimeout(dbTimer);
}

function showDbJob(text, isError) {
  const box = document.getElementById('dbJob');
  box.hidden = !text;
  box.textContent = text || '';
  box.classList.toggle('error', !!isError);
}

async function dbAction(url, message) {
  showDbJob(message);
  document.querySelectorAll('#dbModal .db-actions button, #dbSyncBtn').forEach((b) => { b.disabled = true; });
  let error = null;
  try {
    const res = await fetch(url, { method: 'POST' });
    if (!res.ok) error = (await res.json()).error || `Ошибка ${res.status}`;
  } catch (e) { error = 'Нет связи с Control: ' + e.message; }
  if (error) showDbJob(error, true);
  else if (url.endsWith('/sync')) showDbJob('Готово, копии обновлены.');
  await loadDbStatus(!!error);
}

const DB_TABLE_NAMES = { checks: 'проверки', incidents: 'инциденты', restart_log: 'перезапуски', crawl_changes: 'изменения сайтов', crawl_pages: 'страницы', crawl_images: 'картинки', ticket_samples: 'билеты' };

function dbJobText(job) {
  const names = { switch: 'Переход', merge: 'Объединение', replace: 'Замена копией' };
  const title = `${names[job.kind] || 'Операция'} · ${job.label}`;
  if (!job.finishedAt) return `${title}: идёт${job.step ? `, ${DB_TABLE_NAMES[job.step] || job.step}` : ''}${job.rows ? `, строк ${job.rows.toLocaleString('ru-RU')}` : ''}…`;
  if (job.error) return `${title}: не получилось. ${job.error}`;
  if (job.kind === 'switch') return `Готово: Control работает на ${job.result.to}.`;
  if (job.kind === 'merge') return `Готово: добавлено строк ${job.result.rows.toLocaleString('ru-RU')}, мониторов ${job.result.monitors.length}.`;
  return 'Готово: база стала копией активной.';
}

async function loadDbStatus(keepMessage) {
  clearTimeout(dbTimer);
  let data;
  try {
    const res = await fetch('/api/db-status');
    if (!res.ok) throw new Error(`ошибка ${res.status}`);
    data = await res.json();
  } catch (e) {
    showDbJob('Не удалось узнать состояние баз: ' + e.message, true);
    return;
  }
  if (dbModal.hidden) return;
  renderDbList(data);
  // сообщение о завершении показываем один раз: для операции, которую видели в работе
  if (data.job && !data.job.finishedAt) { dbLastJob = data.job.startedAt; showDbJob(dbJobText(data.job)); }
  else if (data.job && (dbLastJob === data.job.startedAt || Date.now() + serverTimeOffset - data.job.finishedAt < 5000) && !keepMessage) {
    dbLastJob = null;
    showDbJob(dbJobText(data.job), !!data.job.error);
    loadMonitors();
  }
  dbTimer = setTimeout(() => loadDbStatus(false), data.busy ? 1000 : 10000);
}

function renderDbList(data) {
  const STATES = {
    active: ['активна', 'ok'], standby: ['копия', 'ok'], pending: ['ещё не скопирована', 'dim'],
    down: ['недоступна', 'bad'], foreign: ['свои данные', 'warn'],
  };
  document.getElementById('dbSyncBtn').disabled = data.busy;
  const list = document.getElementById('dbList');
  list.replaceChildren(...data.nodes.map((n) => {
    const row = document.createElement('div');
    row.className = 'db-row';
    const add = (cls, text) => { const d = document.createElement('div'); d.className = cls; d.textContent = text; row.append(d); return d; };
    const head = add('db-head', '');
    const name = document.createElement('strong');
    name.textContent = n.label;
    const chip = document.createElement('span');
    const [title, cls] = STATES[n.state] || [n.state, 'dim'];
    chip.className = `db-chip ${cls}`;
    chip.textContent = title;
    head.append(name, chip);

    const facts = [];
    if (n.sizeBytes !== null) facts.push(`${(n.sizeBytes / 1048576).toLocaleString('ru-RU', { maximumFractionDigits: 1 })} МБ`);
    if (n.checks !== null) facts.push(`проверок ${n.checks.toLocaleString('ru-RU')}`);
    if (n.monitors !== null) facts.push(`мониторов ${n.monitors}`);
    if (n.lastSync) facts.push(`скопировано ${fmtTime(n.lastSync)}`);
    if (facts.length) add('db-facts', facts.join(' · '));
    if (n.state === 'foreign') add('db-facts', `Здесь лежит своя история, это не копия.${n.newMonitors ? ` Мониторов, которых нет в активной базе: ${n.newMonitors}.` : ''} Control её не трогает, пока вы не решите, что с ней делать.`);
    if (n.lastError && n.state !== 'active') add('db-error', n.lastError);

    const actions = add('db-actions', '');
    const button = (text, action, question, danger) => {
      const b = document.createElement('button');
      b.className = 'sort-btn' + (danger ? ' danger' : '');
      b.textContent = text;
      b.disabled = data.busy;
      b.addEventListener('click', () => { if (confirm(question)) dbAction(`/api/db/${n.index}/${action}`, 'Начинаю…'); });
      actions.append(b);
    };
    if (n.state === 'standby') button('Перейти на эту базу', 'switch', `Перейти на ${n.label}? Control докопирует последние данные и переключится. Запись остановится на несколько секунд.`);
    if (n.state === 'foreign') {
      button('Объединить данные', 'merge', `Забрать из ${n.label} мониторы и историю, которых нет в активной базе? После этого ${n.label} станет копией активной.`);
      button('Стереть и сделать копией', 'replace', `Стереть ВСЕ данные Control в ${n.label} и записать туда копию активной базы? Вернуть стёртое нельзя.`, true);
    }
    if (!actions.childElementCount) actions.remove();
    return row;
  }));
}

// --- Остаток билетов ---

async function renderTickets(m) {
  const section = document.getElementById('ticketsSection');
  const isTickets = m.type === 'tickets';
  section.hidden = !isTickets;
  document.getElementById('locationsSection').hidden = isTickets;
  if (!isTickets) return;

  const hours = currentHours;
  const data = await fetch(`/api/monitors/${m.id}/tickets?hours=${hours}`).then((r) => r.json()).catch(() => null);
  if (!currentMonitor || currentMonitor.id !== m.id || currentHours !== hours) return; // пока грузили, открыли другое
  const samples = (data && data.samples) || [];
  const now = document.getElementById('ticketsNow');
  const note = document.getElementById('ticketsNote');
  const chart = document.getElementById('ticketsChart');
  const table = document.getElementById('ticketsTable');
  chart.replaceChildren();
  table.replaceChildren();
  renderTicketSales(data && data.sales);
  renderTicketCategories(data && data.categories, samples.length ? samples[samples.length - 1].remaining : null);
  if (!samples.length) {
    now.textContent = '—';
    note.textContent = data && data.error ? data.error : 'Данных пока нет: появятся после первой удачной проверки.';
    return;
  }

  const first = samples[0];
  const last = samples[samples.length - 1];
  const diff = last.remaining - first.remaining;
  const period = { 24: 'за 24 часа', 168: 'за 7 дней', 720: 'за 30 дней' }[hours] || 'за период';
  now.textContent = last.remaining.toLocaleString('ru-RU');
  note.textContent = [
    diff === 0 ? `без изменений ${period}` : `${diff > 0 ? '+' : '−'}${Math.abs(diff).toLocaleString('ru-RU')} ${period}`,
    last.sale_status === 'available' ? 'продажа открыта' : `продажа закрыта (${last.sale_status})`,
    `порог ${data.threshold}`,
  ].join(' · ');

  drawTicketsChart(chart, samples, data.threshold, hours);

  // в таблице только изменения, без ежечасных повторов
  const changes = samples.filter((s, i) => i === 0 || s.remaining !== samples[i - 1].remaining || s.sale_status !== samples[i - 1].sale_status);
  for (const s of changes.slice(-200).reverse()) {
    const row = document.createElement('div');
    const time = document.createElement('span');
    const value = document.createElement('span');
    time.textContent = fmtTime(s.ts);
    value.textContent = s.remaining.toLocaleString('ru-RU') + (s.sale_status === 'available' ? '' : ` · ${s.sale_status}`);
    row.append(time, value);
    table.append(row);
  }
}

function renderTicketSales(s) {
  const n = (v) => v.toLocaleString('ru-RU').replace('-', '−');
  const date = (d) => d.split('-').reverse().join('.');
  const table = document.getElementById('ticketsSalesTable');
  table.replaceChildren();
  document.getElementById('ticketsSold').textContent = s ? n(s.total) : '—';
  const note = document.getElementById('ticketsSoldNote');
  if (!s) { note.textContent = 'Счёт начнётся с ближайшей удачной проверки.'; return; }
  note.textContent = [
    `сегодня ${n(s.today)}`,
    s.before ? `из них ${n(s.before)} до начала учёта` : `считаем с ${fmtTime(s.since)}`,
    s.added ? `добавлено в продажу ${n(s.added)}` : '',
    s.pending ? 'крупное изменение ждёт подтверждения следующей проверкой' : '',
  ].filter(Boolean).join(' · ');
  for (const d of s.days) {
    const row = document.createElement('div');
    const day = document.createElement('span');
    const sold = document.createElement('span');
    day.textContent = date(d.day);
    sold.textContent = n(d.sold);
    row.append(day, sold);
    table.append(row);
  }
  if (!s.days.length) table.textContent = 'Продаж пока не было.';
}

function renderTicketCategories(cats, total) {
  const box = document.getElementById('ticketsCats');
  document.getElementById('ticketsCatsRefresh').hidden = !(cats && cats.updatedAt);
  const div = (cls, text) => { const d = document.createElement('div'); d.className = cls; if (text !== undefined) d.textContent = text; return d; };
  if (!cats || !cats.items.length) { box.replaceChildren(div('tickets-note', 'Категории появятся после ближайшей проверки.')); return; }
  const signs = { kzt: '₸', rub: '₽', byn: 'Br' };
  const rows = cats.items.map((c) => {
    const row = div('tickets-cat');
    const left = div('');
    left.append(div('tickets-cat__name', c.name || 'Название неизвестно'));
    const price = c.value === null ? 'цена не указана' : `${(c.value / 100).toLocaleString('ru-RU')} ${signs[c.currency] || c.currency.toUpperCase()}`;
    left.append(div('tickets-note', [price, c.isNew ? 'новая категория' : '', c.onSale ? '' : 'сейчас не продаётся'].filter(Boolean).join(' · ')));
    const right = div('tickets-cat__value', c.remaining === null ? '—' : c.remaining.toLocaleString('ru-RU'));
    if (c.change) right.append(div('tickets-note', `${c.change > 0 ? '+' : '−'}${Math.abs(c.change).toLocaleString('ru-RU')}`));
    row.append(left, right);
    return row;
  });
  let note = 'Остаток по категориям ещё не загружен, показаны только цены.';
  if (cats.updatedAt) {
    const sum = cats.items.reduce((a, c) => a + (c.remaining || 0), 0);
    note = `Числа на ${fmtTime(cats.updatedAt)}, обновляются при открытии карточки.`;
    if (cats.previousAt) note += ` Изменения показаны с ${fmtTime(cats.previousAt)}.`;
    if (total !== null && total !== sum) note += ` Тогда всего было ${sum.toLocaleString('ru-RU')}, сейчас ${total.toLocaleString('ru-RU')}.`;
  }
  box.replaceChildren(...rows, div('tickets-note', note));
}

// Остаток по категориям обновляется, когда человек открыл карточку или вернулся на вкладку с ней.
// По таймеру и на сервере его не запрашиваем: Яндекс отдаёт эти данные только после проверки на бота.
const CATEGORIES_MIN_GAP_MS = 60 * 1000;
const categoriesAskedAt = new Map(); // id монитора -> когда запрашивали

async function refreshCategoriesOnView(m) {
  const btn = document.getElementById('ticketsCatsRefresh');
  if (m.type !== 'tickets' || detail.hidden || document.visibilityState !== 'visible') return;
  if (!currentMonitor || currentMonitor.id !== m.id) return;
  if (btn.hidden || btn.disabled) return; // ссылка ещё не сохранена или запрос уже идёт
  if (Date.now() - (categoriesAskedAt.get(m.id) || 0) < CATEGORIES_MIN_GAP_MS) return;
  await updateTicketCategories(btn, document.getElementById('ticketsCatsRefreshMsg'), '');
}

// text пустой - Control возьмёт ссылку, сохранённую в прошлый раз
async function updateTicketCategories(btn, msg, text) {
  if (!currentMonitor) return false;
  const m = currentMonitor;
  const say = (t) => { if (currentMonitor && currentMonitor.id === m.id) msg.textContent = t; }; // пока грузили, могли открыть другую карточку
  categoriesAskedAt.set(m.id, Date.now());
  btn.disabled = true;
  say('Загружаю…');
  try {
    const res = await fetch(`/api/monitors/${m.id}/tickets/categories`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text }) });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || `ошибка ${res.status}`);
    say(data.changed ? 'Готово, числа обновлены.'
      : `Числа прежние, данные Яндекса на ${fmtTime(data.updatedAt)}. Если это давно, откройте страницу билетов и нажмите ещё раз.`);
    await renderTickets(m);
    return true;
  } catch (e) { say(e.message); return false; } finally { btn.disabled = false; }
}

document.getElementById('ticketsCatsRefresh').addEventListener('click', (e) => updateTicketCategories(e.target, document.getElementById('ticketsCatsRefreshMsg'), ''));
document.getElementById('ticketsCatsBtn').addEventListener('click', async (e) => {
  const input = document.getElementById('ticketsCatsInput');
  const msg = document.getElementById('ticketsCatsMsg');
  if (!input.value.trim()) { msg.textContent = 'Вставьте ответ hallplan или ссылку из него.'; return; }
  if (await updateTicketCategories(e.target, msg, input.value)) input.value = '';
});

function drawTicketsChart(box, samples, threshold, hours) {
  const W = Math.max(box.clientWidth || 600, 280);
  const H = 180;
  const pad = { l: 48, r: 48, t: 14, b: 24 };
  const t1 = Date.now();
  const t0 = t1 - hours * 60 * 60 * 1000;
  const values = samples.map((s) => s.remaining);
  let lo = Math.min(...values);
  let hi = Math.max(...values);
  // порог показываем, только если он рядом с данными: иначе он сплющит линию
  const spread = Math.max(hi - lo, 10);
  const showThreshold = threshold >= lo - spread && threshold <= hi + spread;
  if (showThreshold) { lo = Math.min(lo, threshold); hi = Math.max(hi, threshold); }
  const raw = Math.max(hi - lo, 4) / 3;
  const mag = 10 ** Math.floor(Math.log10(raw));
  const step = Math.max(1, [1, 2, 5, 10].map((k) => k * mag).find((v) => v >= raw));
  lo = Math.max(0, Math.floor(lo / step) * step);
  hi = Math.max(Math.ceil(hi / step) * step, lo + step);
  const x = (t) => pad.l + ((Math.min(Math.max(t, t0), t1) - t0) / (t1 - t0)) * (W - pad.l - pad.r);
  const y = (v) => pad.t + (1 - (v - lo) / (hi - lo)) * (H - pad.t - pad.b);

  const NS = 'http://www.w3.org/2000/svg';
  const el = (name, attrs, text) => {
    const n = document.createElementNS(NS, name);
    for (const k in attrs) n.setAttribute(k, attrs[k]);
    if (text !== undefined) n.textContent = text;
    return n;
  };
  const svg = el('svg', { viewBox: `0 0 ${W} ${H}`, width: '100%', height: H, role: 'img', tabindex: '0',
    'aria-label': `Остаток билетов: сейчас ${values[values.length - 1]}. Стрелками влево и вправо можно пройти по точкам.` });

  for (let v = lo; v <= hi + step / 2; v += step) {
    svg.append(el('line', { x1: pad.l, x2: W - pad.r, y1: y(v), y2: y(v), class: 'tk-grid' }));
    svg.append(el('text', { x: pad.l - 8, y: y(v) + 4, 'text-anchor': 'end', class: 'tk-text' }, v.toLocaleString('ru-RU')));
  }
  const fmtX = (t) => new Date(t).toLocaleString('ru-RU', hours <= 24 ? { hour: '2-digit', minute: '2-digit' } : { day: 'numeric', month: 'short' });
  [t0, (t0 + t1) / 2, t1].forEach((t, i) => {
    svg.append(el('text', { x: x(t), y: H - 6, 'text-anchor': ['start', 'middle', 'end'][i], class: 'tk-text' }, i === 2 ? 'сейчас' : fmtX(t)));
  });
  if (showThreshold) {
    svg.append(el('line', { x1: pad.l, x2: W - pad.r, y1: y(threshold), y2: y(threshold), class: 'tk-threshold' }));
    svg.append(el('text', { x: pad.l + 4, y: y(threshold) - 5, class: 'tk-text' }, `порог ${threshold}`));
  }

  // ступеньки: между проверками остаток считаем прежним, а не плавно меняющимся
  let d = `M${x(samples[0].ts)},${y(samples[0].remaining)}`;
  for (let i = 1; i < samples.length; i++) d += `H${x(samples[i].ts)}V${y(samples[i].remaining)}`;
  d += `H${x(t1)}`;
  svg.append(el('path', { d, class: 'tk-line' }));
  const lastV = values[values.length - 1];
  svg.append(el('circle', { cx: x(t1), cy: y(lastV), r: 4, class: 'tk-dot' }));
  svg.append(el('text', { x: x(t1) + 9, y: y(lastV) + 4, class: 'tk-value' }, lastV.toLocaleString('ru-RU')));

  const cross = el('line', { y1: pad.t, y2: H - pad.b, class: 'tk-cross', visibility: 'hidden' });
  const dot = el('circle', { r: 4, class: 'tk-dot', visibility: 'hidden' });
  svg.append(cross, dot);
  const tip = document.createElement('div');
  tip.className = 'tk-tip';
  tip.hidden = true;
  const tipValue = document.createElement('strong');
  const tipTime = document.createElement('span');
  tip.append(tipValue, tipTime);
  box.append(svg, tip);

  let idx = samples.length - 1;
  const show = (i) => {
    idx = i;
    const s = samples[i];
    const px = x(s.ts);
    cross.setAttribute('x1', px); cross.setAttribute('x2', px);
    dot.setAttribute('cx', px); dot.setAttribute('cy', y(s.remaining));
    cross.setAttribute('visibility', 'visible'); dot.setAttribute('visibility', 'visible');
    tipValue.textContent = s.remaining.toLocaleString('ru-RU');
    tipTime.textContent = ` ${fmtTime(s.ts)}`;
    tip.hidden = false;
    tip.style.left = `${Math.min(Math.max(px - tip.offsetWidth / 2, 0), W - tip.offsetWidth)}px`;
  };
  const hide = () => { tip.hidden = true; cross.setAttribute('visibility', 'hidden'); dot.setAttribute('visibility', 'hidden'); };
  svg.addEventListener('pointermove', (e) => {
    const r = svg.getBoundingClientRect();
    const px = ((e.clientX - r.left) / r.width) * W;
    let best = 0;
    samples.forEach((s, i) => { if (Math.abs(x(s.ts) - px) < Math.abs(x(samples[best].ts) - px)) best = i; });
    show(best);
  });
  svg.addEventListener('pointerleave', hide);
  svg.addEventListener('focus', () => show(idx));
  svg.addEventListener('blur', hide);
  svg.addEventListener('keydown', (e) => {
    if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
    e.preventDefault();
    show(Math.min(Math.max(idx + (e.key === 'ArrowLeft' ? -1 : 1), 0), samples.length - 1));
  });
}

// --- Паутина: слежка за изменениями на сайте ---

async function renderSpiderSection(m) {
  const section = document.getElementById('spiderSection');
  if (m.type !== 'http' || !m.crawlEnabled) {
    section.hidden = true;
    return;
  }
  section.hidden = false;
  try {
    const data = await fetch(`/api/monitors/${m.id}/crawl`).then((r) => r.json());
    const summary = document.getElementById('spiderSummary');
    if (!data.state) {
      summary.textContent = 'Ещё не обходилось — нажми «Открыть паутину» и запусти обход.';
    } else {
      const pages = data.pages || [];
      const changed = pages.filter((p) => p.status === 'changed').length;
      const fresh = pages.filter((p) => p.status === 'new').length;
      const removed = pages.filter((p) => p.status === 'removed').length;
      summary.textContent = `Страниц: ${pages.length} · изменилось: ${changed} · новых: ${fresh} · исчезло: ${removed} · последний обход: ${fmtTime(data.state.last_run_ts)}`;
    }
  } catch (e) {
    document.getElementById('spiderSummary').textContent = '';
  }
}

const spiderModal = document.getElementById('spiderModal');

document.getElementById('openSpiderBtn').addEventListener('click', () => {
  if (currentMonitor) openSpiderModal(currentMonitor);
});
document.getElementById('spiderModalClose').addEventListener('click', () => { closeSpiderModal(); });
spiderModal.addEventListener('click', (e) => { if (e.target === spiderModal) closeSpiderModal(); });

function closeSpiderModal() {
  spiderModal.hidden = true;
  stopSpiderProgressPolling();
}

async function openSpiderModal(m) {
  document.getElementById('spiderModalTitle').textContent = m.name;
  document.getElementById('spiderRunStatus').textContent = '';
  document.getElementById('spiderRunStatus').className = 'spider-run-status';
  spiderModal.hidden = false;
  spiderModal.dataset.monitorId = m.id;
  await loadSpiderData(m.id);
  startSpiderProgressPolling(m.id);
}

document.getElementById('spiderRunBtn').addEventListener('click', async () => {
  const id = spiderModal.dataset.monitorId;
  if (!id) return;
  const statusEl = document.getElementById('spiderRunStatus');
  const btn = document.getElementById('spiderRunBtn');
  btn.disabled = true;
  statusEl.className = 'spider-run-status busy';
  statusEl.textContent = 'обход в процессе… это может занять до минуты';
  try {
    const res = await fetch(`/api/monitors/${id}/crawl/run`, { method: 'POST' });
    const result = await res.json();
    renderSpiderDebugLog(result.debugLog || []);
    if (!res.ok || result.ok === false) throw new Error(result.error || 'Ошибка обхода');
    statusEl.className = 'spider-run-status done';
    statusEl.textContent = `готово: страниц ${result.pagesVisited}, новых ${result.newCount}, изменилось ${result.changedCount}, исчезло ${result.removedCount}${result.imagesChangedCount ? `, картинок изменилось ${result.imagesChangedCount}` : ''}${result.imagesNewCount ? `, новых картинок ${result.imagesNewCount}` : ''}${result.truncated ? ' (упёрлись в лимит страниц)' : ''}`;
    await loadSpiderData(id);
    if (latestMonitorsData) {
      const fresh = latestMonitorsData.find((x) => x.id === id);
      if (fresh) await renderSpiderSection(fresh);
    }
  } catch (e) {
    statusEl.className = 'spider-run-status error';
    statusEl.textContent = `ошибка: ${e.message}`;
  } finally {
    btn.disabled = false;
  }
});

document.getElementById('spiderDebugToggle').addEventListener('click', () => {
  const log = document.getElementById('spiderDebugLog');
  const btn = document.getElementById('spiderDebugToggle');
  const collapsed = log.style.display === 'none';
  log.style.display = collapsed ? '' : 'none';
  btn.textContent = collapsed ? 'свернуть' : 'развернуть';
});

document.getElementById('spiderClearBtn').addEventListener('click', async () => {
  const id = spiderModal.dataset.monitorId;
  if (!id) return;
  if (!confirm('Удалить все сохранённые данные обхода (страницы, историю изменений, журнал) для этого монитора? Сам монитор и его настройки не затронутся — можно будет обойти заново с чистого листа.')) return;

  const statusEl = document.getElementById('spiderRunStatus');
  const btn = document.getElementById('spiderClearBtn');
  btn.disabled = true;
  try {
    const res = await fetch(`/api/monitors/${id}/crawl`, { method: 'DELETE' });
    if (!res.ok) throw new Error('Не удалось очистить данные');
    statusEl.className = 'spider-run-status done';
    statusEl.textContent = 'данные обхода очищены';
    await loadSpiderData(id);
    if (latestMonitorsData) {
      const fresh = latestMonitorsData.find((x) => x.id === id);
      if (fresh) await renderSpiderSection(fresh);
    }
  } catch (e) {
    statusEl.className = 'spider-run-status error';
    statusEl.textContent = `ошибка: ${e.message}`;
  } finally {
    btn.disabled = false;
  }
});

function renderSpiderDebugLog(lines) {
  const box = document.getElementById('spiderDebug');
  const log = document.getElementById('spiderDebugLog');
  if (!lines || !lines.length) {
    box.hidden = true;
    return;
  }
  box.hidden = false;
  log.style.display = '';
  document.getElementById('spiderDebugToggle').textContent = 'свернуть';
  log.innerHTML = lines.map((line) => {
    const cls = line.startsWith('❌') ? 'dbg-error' : line.startsWith('⚠️') ? 'dbg-warn' : '';
    return cls ? `<span class="${cls}">${escapeHtml(line)}</span>` : escapeHtml(line);
  }).join('\n');
}

async function loadSpiderData(monitorId) {
  const [crawlData, changes] = await Promise.all([
    fetch(`/api/monitors/${monitorId}/crawl`).then((r) => r.json()),
    fetch(`/api/monitors/${monitorId}/crawl/changes?limit=60`).then((r) => r.json()),
  ]);
  renderSpiderStats(crawlData);
  renderSpiderGraph(crawlData.pages || []);
  renderSpiderChanges(changes);
  renderSpiderDebugLog(crawlData.debugLog || []);
}

function renderSpiderStats(data) {
  const pages = data.pages || [];
  const changed = pages.filter((p) => p.status === 'changed').length;
  const fresh = pages.filter((p) => p.status === 'new').length;
  const removed = pages.filter((p) => p.status === 'removed').length;
  const unchanged = pages.filter((p) => p.status === 'unchanged').length;
  const box = document.getElementById('spiderStats');
  box.innerHTML = `
    <div class="spider-stat"><div class="val">${pages.length}</div><div class="lbl">страниц</div></div>
    <div class="spider-stat new"><div class="val">${fresh}</div><div class="lbl">новых</div></div>
    <div class="spider-stat changed"><div class="val">${changed}</div><div class="lbl">изменилось</div></div>
    <div class="spider-stat"><div class="val">${unchanged}</div><div class="lbl">без изменений</div></div>
    <div class="spider-stat removed"><div class="val">${removed}</div><div class="lbl">исчезло</div></div>
  `;
}

// Радиальная раскладка: страница монитора — в центре, дальше слоями по
// глубине обхода, каждая новая страница — точка на своём кольце, соединённая
// линией-«нитью» с той страницей, откуда на неё впервые сослались. Отсюда и
// вид паутины.
let spiderNodePositions = new Map(); // url -> {x, y}, для позиционирования индикатора текущей проверки поверх уже отрисованного графа

function renderSpiderGraph(pages) {
  const svg = document.getElementById('spiderSvg');
  spiderNodePositions = new Map();
  if (!pages.length) {
    svg.innerHTML = '';
    return;
  }
  const size = 700;
  const cx = size / 2;
  const cy = size / 2;

  const byDepth = new Map();
  let maxDepth = 0;
  pages.forEach((p) => {
    const d = p.depth || 0;
    if (!byDepth.has(d)) byDepth.set(d, []);
    byDepth.get(d).push(p);
    maxDepth = Math.max(maxDepth, d);
  });

  const ringGap = maxDepth > 0 ? Math.min(110, (size / 2 - 50) / maxDepth) : 0;
  const posByUrl = new Map();

  (byDepth.get(0) || []).forEach((p) => posByUrl.set(p.url, { x: cx, y: cy }));
  for (let d = 1; d <= maxDepth; d++) {
    const nodes = byDepth.get(d) || [];
    const r = d * ringGap;
    nodes.forEach((p, i) => {
      const angle = (i / nodes.length) * Math.PI * 2 - Math.PI / 2;
      posByUrl.set(p.url, { x: cx + r * Math.cos(angle), y: cy + r * Math.sin(angle) });
    });
  }

  let threads = '';
  let nodes = '';
  pages.forEach((p) => {
    const pos = posByUrl.get(p.url);
    if (!pos) return;
    if (p.parent_url) {
      const parentPos = posByUrl.get(p.parent_url);
      if (parentPos) {
        threads += `<line x1="${parentPos.x.toFixed(1)}" y1="${parentPos.y.toFixed(1)}" x2="${pos.x.toFixed(1)}" y2="${pos.y.toFixed(1)}" class="spider-thread status-${p.status}"></line>`;
      }
    }
    const r = p.depth === 0 ? 13 : 6.5;
    const label = escapeHtml(`${p.title || p.url}\n${p.url}\n${spiderStatusLabel(p.status)}`);
    nodes += `<g class="spider-node status-${p.status}" data-url="${escapeHtml(p.url)}" style="--r:${r}"><circle cx="${pos.x.toFixed(1)}" cy="${pos.y.toFixed(1)}" r="${r}"><title>${label}</title></circle></g>`;
  });

  svg.innerHTML = `<g>${threads}</g><g>${nodes}</g><circle id="spiderProgressRing" r="10" class="spider-progress-ring" style="display:none;"></circle>`;
  svg.querySelectorAll('.spider-node').forEach((el) => {
    el.addEventListener('click', () => window.open(el.dataset.url, '_blank', 'noopener'));
  });
  spiderNodePositions = posByUrl;
}

function spiderStatusLabel(status) {
  return {
    new: 'новая', changed: 'изменилась', unchanged: 'без изменений', removed: 'исчезла', error: 'ошибка обхода',
    image_changed: '🖼 картинка изменилась', image_new: '🖼 новая картинка',
  }[status] || status;
}

// Двигает фиолетовое пульсирующее кольцо к точке страницы, которая
// проверяется прямо сейчас (по данным live-опроса прогресса). Если позиция
// этой страницы ещё не известна (её нет в уже отрисованном графе — типичный
// случай для только что найденной, но ещё не отрисованной ссылки) — прячем
// кольцо, а не рисуем его в случайном месте.
function updateSpiderProgressRing(currentUrl) {
  const ring = document.getElementById('spiderProgressRing');
  if (!ring) return;
  const pos = currentUrl ? spiderNodePositions.get(currentUrl) : null;
  if (!pos) {
    ring.style.display = 'none';
    return;
  }
  ring.setAttribute('cx', pos.x.toFixed(1));
  ring.setAttribute('cy', pos.y.toFixed(1));
  ring.style.display = '';
}

let spiderProgressTimer = null;
let spiderLastAppliedPageUrl = null;
let spiderPollTick = 0;
let spiderWasRunning = false;

function startSpiderProgressPolling(monitorId) {
  stopSpiderProgressPolling();
  spiderLastAppliedPageUrl = null;
  spiderPollTick = 0;
  spiderWasRunning = false;
  spiderProgressTimer = setInterval(async () => {
    if (spiderModal.hidden) return;
    try {
      const progress = await fetch(`/api/monitors/${monitorId}/crawl/progress`).then((r) => r.json());

      if (progress.running) {
        spiderWasRunning = true;
        updateSpiderProgressRing(progress.currentUrl);

        // Как только очередная страница обработана — сразу перекрашиваем
        // именно её узел в правильный цвет, не дожидаясь общей
        // перерисовки. Раньше узел мог оставаться "красным"/старого цвета,
        // пока фиолетовое кольцо уже убежало проверять следующую страницу.
        if (progress.lastPageUrl && progress.lastPageUrl !== spiderLastAppliedPageUrl) {
          spiderLastAppliedPageUrl = progress.lastPageUrl;
          updateSpiderNodeStatus(progress.lastPageUrl, progress.lastPageStatus);
        }

        const statusEl = document.getElementById('spiderRunStatus');
        statusEl.className = 'spider-run-status busy';
        statusEl.textContent = `проверяется: ${progress.currentUrl} (просмотрено ${progress.visited || 0})`;

        // Полная перерисовка (чтобы забрать только что найденные новые
        // страницы/связи, которых ещё нет на графе) — каждые ~3.6 сек, а не
        // раз в 10 — обход часто идёт быстрее, чем раз в 10 сек, и график
        // визуально сильно отставал от реальности ("прошёл уже 5 страниц,
        // а на графе ещё одна").
        spiderPollTick++;
        if (spiderPollTick % 3 === 0) {
          await loadSpiderData(monitorId);
        }
      } else {
        updateSpiderProgressRing(null);
        // Обход только что закончился (в этой вкладке или по расписанию) —
        // сразу подтягиваем финальный результат целиком, не дожидаясь
        // следующего тика.
        if (spiderWasRunning) {
          spiderWasRunning = false;
          spiderLastAppliedPageUrl = null;
          await loadSpiderData(monitorId);
        }
      }
    } catch (e) {
      // тихо игнорируем — это фоновый опрос, не критично, если пропустим один тик
    }
  }, 1200);
}

function stopSpiderProgressPolling() {
  if (spiderProgressTimer) {
    clearInterval(spiderProgressTimer);
    spiderProgressTimer = null;
  }
  updateSpiderProgressRing(null);
}

// Точечно красит один узел в новый статус без перерисовки всего графа —
// иначе на каждый чих пришлось бы пересобирать весь SVG и слушатели кликов.
function updateSpiderNodeStatus(url, status) {
  if (!status) return;
  const svg = document.getElementById('spiderSvg');
  const nodes = svg.querySelectorAll('.spider-node');
  for (const el of nodes) {
    if (el.dataset.url === url) {
      el.setAttribute('class', `spider-node status-${status}`);
      break;
    }
  }
}

function renderSpiderChanges(changes) {
  const box = document.getElementById('spiderChanges');
  if (!changes.length) {
    box.innerHTML = '<div class="empty" style="font-family:var(--mono);font-size:12px;color:var(--text-dim);">Изменений пока не зафиксировано</div>';
    return;
  }
  const monitorId = spiderModal.dataset.monitorId;
  box.innerHTML = changes.map((c) => `
    <div class="spider-change ${c.change_type}">
      <div class="sc-url">${escapeHtml(c.url)}</div>
      <div class="sc-meta">${fmtTime(c.ts)} · ${spiderStatusLabel(c.change_type)}${c.diff_summary ? ` · ${escapeHtml(c.diff_summary)}` : ''}</div>
      <a class="sc-details-link" href="/diff.html?monitor=${encodeURIComponent(monitorId)}&change=${c.id}" target="_blank" rel="noopener">🔍 подробнее →</a>
    </div>
  `).join('');
}

function renderBotHealth(history) {
  const box = document.getElementById('botHealthBox');
  const withHealth = [...history].reverse().find((h) => h.bot_health);
  if (!withHealth) {
    box.hidden = true;
    return;
  }
  let health;
  try {
    health = JSON.parse(withHealth.bot_health);
  } catch (e) {
    box.hidden = true;
    return;
  }
  box.hidden = false;
  const uptimeStr = health.uptimeSec !== null ? fmtDuration(health.uptimeSec * 1000) : '—';
  box.innerHTML = `🤖 Health-эндпоинт бота: процесс жив, аптайм процесса ${uptimeStr}${health.version ? `, версия ${escapeHtml(health.version)}` : ''}`;
}

function renderLocations(data) {
  const box = document.getElementById('locationsResults');
  if (!data || !data.results) {
    box.innerHTML = '<div class="empty" style="font-family:var(--mono);font-size:12px;color:var(--text-dim);margin-top:8px;">Ещё не проверялось — нажми кнопку выше</div>';
    return;
  }
  const ageMin = Math.round((Date.now() - data.ts) / 60000);
  box.innerHTML = `
    <div style="font-family:var(--mono);font-size:10px;color:var(--text-dim);margin:8px 0;">Последняя проверка: ${ageMin < 1 ? 'только что' : ageMin + ' мин назад'}</div>
    <div id="locationsChart"></div>
    <div class="loc-grid">
      ${data.results.map((r) => `
        <div class="loc-cell ${r.ok === true ? 'loc-ok' : r.ok === false ? 'loc-down' : 'loc-unknown'}">
          <div class="loc-label">${escapeHtml(r.label)}</div>
          <div class="loc-status">${r.ok === true ? `✓ ${r.responseMs} мс` : r.ok === false ? `✗ ${escapeHtml(r.error || 'недоступен')}` : '— нет данных'}</div>
        </div>
      `).join('')}
    </div>
  `;
  drawLocationsChart(data.results);
}

// Горизонтальный бар-чарт: время ответа из каждой локации на одном графике,
// отсортировано от самой быстрой ноды к самой медленной/недоступной.
function drawLocationsChart(results) {
  const host = document.getElementById('locationsChart');
  if (!host) return;

  const rows = [...results].sort((a, b) => {
    // недоступные — в конец, среди доступных — по возрастанию времени
    if (a.ok !== b.ok) return a.ok === true ? -1 : b.ok === true ? 1 : 0;
    if (a.ok === true) return (a.responseMs || 0) - (b.responseMs || 0);
    return 0;
  });

  const svgNS = 'http://www.w3.org/2000/svg';
  const rowH = 26;
  const padTop = 8;
  const padBottom = 8;
  const padLeft = 8;
  const padRight = 64; // место под подпись значения справа от бара
  const labelW = 150; // ширина зоны под название локации слева
  const w = 560;
  const h = padTop + padBottom + rows.length * rowH;
  const plotW = w - padLeft - labelW - padRight;

  const maxMs = Math.max(...rows.filter((r) => r.ok === true).map((r) => r.responseMs || 0), 1);
  const niceMax = maxMs * 1.15;

  const svg = document.createElementNS(svgNS, 'svg');
  svg.setAttribute('viewBox', `0 0 ${w} ${h}`);
  svg.setAttribute('width', '100%');
  svg.setAttribute('height', h);
  svg.style.fontFamily = 'var(--mono)';

  rows.forEach((r, i) => {
    const y = padTop + i * rowH;
    const barH = rowH - 8;

    const label = document.createElementNS(svgNS, 'text');
    label.setAttribute('x', padLeft);
    label.setAttribute('y', y + barH / 2 + 4);
    label.setAttribute('font-size', '10');
    label.setAttribute('fill', 'var(--text-dim)');
    label.textContent = r.label.length > 24 ? r.label.slice(0, 23) + '…' : r.label;
    svg.appendChild(label);

    const barX = padLeft + labelW;
    const color = r.ok === true ? 'var(--up)' : r.ok === false ? 'var(--down)' : 'var(--unknown)';

    if (r.ok === true) {
      const barW = Math.max((r.responseMs / niceMax) * plotW, 2);
      const rect = document.createElementNS(svgNS, 'rect');
      rect.setAttribute('x', barX);
      rect.setAttribute('y', y);
      rect.setAttribute('width', barW);
      rect.setAttribute('height', barH);
      rect.setAttribute('rx', 3);
      rect.setAttribute('fill', color);
      svg.appendChild(rect);

      const valueText = document.createElementNS(svgNS, 'text');
      valueText.setAttribute('x', barX + barW + 6);
      valueText.setAttribute('y', y + barH / 2 + 4);
      valueText.setAttribute('font-size', '10');
      valueText.setAttribute('fill', 'var(--text)');
      valueText.textContent = `${r.responseMs} мс`;
      svg.appendChild(valueText);
    } else {
      // недоступна/нет данных — тонкая полоска-маркер вместо бара
      const rect = document.createElementNS(svgNS, 'rect');
      rect.setAttribute('x', barX);
      rect.setAttribute('y', y);
      rect.setAttribute('width', 6);
      rect.setAttribute('height', barH);
      rect.setAttribute('rx', 2);
      rect.setAttribute('fill', color);
      svg.appendChild(rect);

      const valueText = document.createElementNS(svgNS, 'text');
      valueText.setAttribute('x', barX + 14);
      valueText.setAttribute('y', y + barH / 2 + 4);
      valueText.setAttribute('font-size', '10');
      valueText.setAttribute('fill', color);
      valueText.textContent = r.ok === false ? 'недоступен' : 'нет данных';
      svg.appendChild(valueText);
    }
  });

  host.innerHTML = '';
  host.appendChild(svg);
}

document.getElementById('checkLocationsBtn').addEventListener('click', async () => {
  if (!currentMonitor) return;
  const btn = document.getElementById('checkLocationsBtn');
  btn.disabled = true;
  btn.textContent = '⏳ Проверяю из 6 стран...';
  try {
    const res = await fetch(`/api/monitors/${currentMonitor.id}/locations`, { method: 'POST' });
    const data = await res.json();
    if (data.error) {
      document.getElementById('locationsResults').innerHTML = `<div class="empty" style="color:var(--down);">${escapeHtml(data.error)}</div>`;
    } else {
      renderLocations(data);
    }
  } catch (e) {
    document.getElementById('locationsResults').innerHTML = `<div class="empty" style="color:var(--down);">Ошибка: ${escapeHtml(e.message)}</div>`;
  } finally {
    btn.disabled = false;
    btn.textContent = '🌍 Проверить сейчас';
  }
});

function renderRestarts(restarts) {
  const section = document.getElementById('restartsSection');
  const box = document.getElementById('detailRestarts');
  if (!restarts.length) {
    section.hidden = true;
    return;
  }
  section.hidden = false;
  box.innerHTML = restarts.map((r) => `
    <div class="incident">
      <span>${fmtTime(r.ts)}</span>
      <span class="err">${r.success ? '✓ запрос отправлен успешно' : '✗ ' + escapeHtml(r.error || 'ошибка')}</span>
    </div>
  `).join('');
}

function renderTiming(history) {
  const box = document.getElementById('timingBox');
  const withTiming = [...history].reverse().find((h) => h.timing_breakdown);
  if (!withTiming) {
    box.hidden = true;
    return;
  }
  let t;
  try {
    t = JSON.parse(withTiming.timing_breakdown);
  } catch (e) {
    box.hidden = true;
    return;
  }

  const dns = t.dns ?? 0;
  const tcp = t.tcp !== null && t.tcp !== undefined ? Math.max(t.tcp - dns, 0) : 0;
  const tls = t.tls !== null && t.tls !== undefined ? Math.max(t.tls - (t.tcp ?? dns), 0) : 0;
  const serverStage = t.ttfb !== null && t.ttfb !== undefined ? Math.max(t.ttfb - (t.tls ?? t.tcp ?? dns), 0) : 0;
  const download = t.total !== null && t.total !== undefined ? Math.max(t.total - (t.ttfb ?? 0), 0) : 0;
  const total = t.total || (dns + tcp + tls + serverStage + download) || 1;

  const segments = [
    { label: 'DNS', ms: dns, cls: 'seg-dns' },
    { label: 'TCP', ms: tcp, cls: 'seg-tcp' },
    { label: 'TLS', ms: tls, cls: 'seg-tls' },
    { label: 'Сервер', ms: serverStage, cls: 'seg-server' },
    { label: 'Загрузка', ms: download, cls: 'seg-download' },
  ];

  box.hidden = false;
  box.innerHTML = `
    <div class="timing-title">Разбивка времени ответа (последний замер)</div>
    <div class="timing-bar">
      ${segments.map((s) => s.ms > 0 ? `<div class="timing-seg ${s.cls}" style="width:${Math.max((s.ms / total) * 100, 2)}%" title="${s.label}: ${s.ms} мс"></div>` : '').join('')}
    </div>
    <div class="timing-legend">
      ${segments.map((s) => `<span class="timing-item"><i class="${s.cls}"></i>${s.label}: ${s.ms} мс</span>`).join('')}
    </div>
  `;
}

function renderSSL(ssl) {
  const box = document.getElementById('sslBox');
  if (!ssl || (ssl.daysLeft === null && !ssl.error)) {
    box.hidden = true;
    return;
  }
  box.hidden = false;
  if (ssl.error && !ssl.valid) {
    box.className = 'ssl-box danger';
    box.innerHTML = `🔒 SSL-сертификат: ошибка проверки — ${escapeHtml(ssl.error)}`;
    return;
  }
  const warn = ssl.daysLeft <= 14;
  box.className = 'ssl-box' + (warn ? ' warn' : ' ok');
  box.innerHTML = warn
    ? `🔒 SSL-сертификат истекает через <b>${ssl.daysLeft} дн.</b> — пора продлить`
    : `🔒 SSL-сертификат действителен ещё ${ssl.daysLeft} дн.`;
}

function renderHeatmap(days) {
  const box = document.getElementById('heatmap');
  if (!days.length) {
    box.innerHTML = '<div class="empty" style="font-family:var(--mono);font-size:12px;color:var(--text-dim);">Пока нет данных</div>';
    return;
  }
  const map = {};
  days.forEach((d) => { map[d.day] = d.uptime; });

  const cells = [];
  const today = new Date();
  for (let i = 89; i >= 0; i--) {
    const d = new Date(today);
    d.setDate(d.getDate() - i);
    const key = d.toISOString().slice(0, 10);
    const uptime = map[key];
    let cls = 'hm-empty';
    if (uptime !== undefined) {
      if (uptime >= 99.9) cls = 'hm-100';
      else if (uptime >= 95) cls = 'hm-95';
      else if (uptime >= 80) cls = 'hm-80';
      else cls = 'hm-low';
    }
    cells.push(`<div class="hm-cell ${cls}" title="${key}: ${uptime !== undefined ? uptime + '%' : 'нет данных'}"></div>`);
  }
  box.innerHTML = cells.join('');
}

function renderStats(stats) {
  detailStats.innerHTML = `
    <div class="stat-box"><div class="v">${fmtMs(stats.avg)}</div><div class="l">среднее</div></div>
    <div class="stat-box"><div class="v">${fmtMs(stats.min)}</div><div class="l">минимум</div></div>
    <div class="stat-box"><div class="v">${fmtMs(stats.max)}</div><div class="l">максимум</div></div>
  `;
}

function renderIncidents(incidents) {
  if (!incidents.length) {
    detailIncidents.innerHTML = '<div class="empty">Падений не зафиксировано за этот период</div>';
    return;
  }
  detailIncidents.innerHTML = incidents.map((inc) => {
    const statusLabel = inc.ongoing ? 'ONGOING' : 'RECOVERED';
    const statusClass = inc.ongoing ? 'inc-status-ongoing' : 'inc-status-recovered';

    let recoveryResultLabel = '—';
    let recoveryResultClass = '';
    if (inc.recovery && inc.recovery.attempted) {
      if (inc.recovery.result === 'success') { recoveryResultLabel = 'SUCCESS'; recoveryResultClass = 'inc-result-success'; }
      else if (inc.recovery.result === 'not_implemented') { recoveryResultLabel = 'NOT IMPLEMENTED'; recoveryResultClass = 'inc-result-warn'; }
      else { recoveryResultLabel = 'FAILED'; recoveryResultClass = 'inc-result-fail'; }
    }

    const recoveryProviderLabel = inc.recovery && inc.recovery.attempted
      ? (inc.recovery.provider === 'render' ? 'Render Deploy Hook' : (inc.recovery.provider || '—'))
      : 'не запускалось';

    return `
    <div class="incident-card ${inc.ongoing ? 'ongoing' : ''}">
      <div class="inc-header">
        <span class="inc-id">Incident #${inc.id}</span>
        <span class="inc-status ${statusClass}">${statusLabel}</span>
      </div>

      <div class="inc-grid">
        <div class="inc-field"><span class="inc-label">Started</span><span class="inc-value">${fmtTime(inc.start)}</span></div>
        <div class="inc-field"><span class="inc-label">Duration</span><span class="inc-value">${fmtDuration(inc.durationMs)}</span></div>

        <div class="inc-field"><span class="inc-label">Cause</span><span class="inc-value">${inc.diagnosis ? categoryIcon(inc.diagnosis.category) + ' ' + inc.diagnosis.category : 'UNKNOWN'}</span></div>
        <div class="inc-field"><span class="inc-label">Checks failed</span><span class="inc-value">${inc.checksFailed}</span></div>

        <div class="inc-field inc-field-wide"><span class="inc-label">Diagnosis</span><span class="inc-value">${inc.diagnosis ? escapeHtml(inc.diagnosis.label) : '—'}</span></div>

        <div class="inc-field"><span class="inc-label">Recovery</span><span class="inc-value">${escapeHtml(recoveryProviderLabel)}</span></div>
        <div class="inc-field"><span class="inc-label">Result</span><span class="inc-value ${recoveryResultClass}">${recoveryResultLabel}</span></div>

        <div class="inc-field inc-field-wide"><span class="inc-label">Notification</span><span class="inc-value">${inc.notificationSent ? '📧 Email sent' : '— not sent'}</span></div>
      </div>

      ${inc.diagnosis ? `
        <div class="incident-diag">
          <div class="diag-explain">${escapeHtml(inc.diagnosis.explanation)}</div>
          <div class="diag-suggest">💡 ${escapeHtml(inc.diagnosis.suggestion)}</div>
        </div>
      ` : ''}

      ${inc.ongoing ? `
        <div class="incident-manual-close">
          <button class="sort-btn close-incident-btn" data-incident-id="${inc.id}" title="Закрыть, если инцидент завис (например, из-за сбоя во время режима обслуживания) и не закрылся сам">✓ закрыть вручную</button>
        </div>
      ` : ''}
    </div>
  `;
  }).join('');

  detailIncidents.querySelectorAll('.close-incident-btn').forEach((btn) => {
    btn.addEventListener('click', async () => {
      if (!currentMonitor) return;
      if (!confirm(`Закрыть Incident #${btn.dataset.incidentId} вручную? Используй, только если он реально завис (например, сайт уже работает, но карточка так и висит ONGOING).`)) return;
      btn.disabled = true;
      btn.textContent = '⏳ закрываю...';
      try {
        const res = await fetch(`/api/monitors/${currentMonitor.id}/incidents/${btn.dataset.incidentId}/close`, { method: 'POST' });
        const data = await res.json();
        if (!res.ok) {
          alert(data.error || 'Не удалось закрыть инцидент');
          btn.disabled = false;
          btn.textContent = '✓ закрыть вручную';
          return;
        }
        loadDetail(currentMonitor);
      } catch (err) {
        alert('Ошибка соединения: ' + err.message);
        btn.disabled = false;
        btn.textContent = '✓ закрыть вручную';
      }
    });
  });
}

// --- Zoom графика ---
// Запоминаем полную (не увеличенную) историю за выбранный период, чтобы
// можно было выделить отрезок мышью и приблизить его, а потом сбросить
// обратно к полному виду без повторного запроса к серверу.
//
// Зум хранится как ВРЕМЕННОЙ диапазон (ts), а не индексы массива — history
// каждые 15с перезапрашивается заново и переиндексируется, а по timestamp
// один и тот же участок графика находится заново после обновления данных,
// поэтому увеличенный отрезок не прыгает обратно к полному виду сам собой.
let chartFullHistory = [];
let chartMouseUpHandler = null; // чтобы не плодить обработчики на window при каждой перерисовке
let chartZoomRange = null; // { from: ts, to: ts } | null — null означает "показываем всё"

function renderChart(history) {
  chartFullHistory = history;

  if (chartZoomRange) {
    const zoomed = history.filter((h) => h.ts >= chartZoomRange.from && h.ts <= chartZoomRange.to);
    // Если после обновления данных в диапазоне почти ничего не осталось
    // (например, переключили период и старый зум больше не имеет смысла) —
    // тихо сбрасываем зум вместо показа пустого/бессмысленного графика.
    if (zoomed.length >= 2) {
      document.getElementById('resetZoomBtn').hidden = false;
      drawChart(zoomed);
      return;
    }
    chartZoomRange = null;
  }

  document.getElementById('resetZoomBtn').hidden = true;
  drawChart(history);
}

function zoomChartToRange(startIdx, endIdx) {
  const from = Math.max(0, Math.min(startIdx, endIdx));
  const to = Math.min(chartFullHistory.length - 1, Math.max(startIdx, endIdx));
  if (to - from < 1) return; // слишком маленькое выделение — не увеличиваем
  chartZoomRange = { from: chartFullHistory[from].ts, to: chartFullHistory[to].ts };
  document.getElementById('resetZoomBtn').hidden = false;
  drawChart(chartFullHistory.slice(from, to + 1));
}

document.getElementById('resetZoomBtn').addEventListener('click', () => {
  chartZoomRange = null;
  document.getElementById('resetZoomBtn').hidden = true;
  drawChart(chartFullHistory);
});

function drawChart(history) {
  detailChart.innerHTML = '';
  if (!history.length) {
    detailChart.innerHTML = '<text x="10" y="80" fill="#767d82" font-size="12">Пока нет данных</text>';
    return;
  }

  const w = 640, h = 160;
  const padLeft = 46, padRight = 10, padTop = 10, padBottom = 24;
  const plotW = w - padLeft - padRight;
  const plotH = h - padTop - padBottom;

  const values = history.map((hh) => hh.response_ms || 0);
  const max = Math.max(...values, 1);
  const niceMax = Math.ceil(max / 100) * 100 || 100;

  const stepX = plotW / Math.max(history.length - 1, 1);
  const svgNS = 'http://www.w3.org/2000/svg';

  // Горизонтальная сетка + подписи по оси Y (мс)
  const ySteps = 4;
  for (let i = 0; i <= ySteps; i++) {
    const val = Math.round((niceMax / ySteps) * i);
    const y = padTop + plotH - (val / niceMax) * plotH;

    const gridLine = document.createElementNS(svgNS, 'line');
    gridLine.setAttribute('x1', padLeft);
    gridLine.setAttribute('x2', w - padRight);
    gridLine.setAttribute('y1', y);
    gridLine.setAttribute('y2', y);
    gridLine.setAttribute('stroke', '#22262b');
    gridLine.setAttribute('stroke-width', '1');
    detailChart.appendChild(gridLine);

    const label = document.createElementNS(svgNS, 'text');
    label.setAttribute('x', padLeft - 8);
    label.setAttribute('y', y + 3);
    label.setAttribute('text-anchor', 'end');
    label.setAttribute('font-size', '9');
    label.setAttribute('fill', '#767d82');
    label.setAttribute('font-family', 'JetBrains Mono, monospace');
    label.textContent = val;
    detailChart.appendChild(label);
  }

  // Подписи по оси X (время) — 6 равномерно распределённых точек вместо 3,
  // чтобы легче было понять, в какой именно момент произошёл всплеск/провал
  const xLabelCount = Math.min(6, history.length);
  const xLabelIndices = [];
  for (let i = 0; i < xLabelCount; i++) {
    xLabelIndices.push(Math.round((i / (xLabelCount - 1 || 1)) * (history.length - 1)));
  }
  [...new Set(xLabelIndices)].forEach((idx) => {
    const item = history[idx];
    const x = padLeft + idx * stepX;
    const label = document.createElementNS(svgNS, 'text');
    label.setAttribute('x', x);
    label.setAttribute('y', h - 6);
    label.setAttribute('text-anchor', idx === 0 ? 'start' : idx === history.length - 1 ? 'end' : 'middle');
    label.setAttribute('font-size', '9');
    label.setAttribute('fill', '#767d82');
    label.setAttribute('font-family', 'JetBrains Mono, monospace');
    label.textContent = fmtChartTime(item.ts);
    detailChart.appendChild(label);

    // Тонкая вертикальная засечка под каждой подписью — легче сопоставить
    // подпись времени с точным местом на линии графика
    const tick = document.createElementNS(svgNS, 'line');
    tick.setAttribute('x1', x);
    tick.setAttribute('x2', x);
    tick.setAttribute('y1', padTop + plotH);
    tick.setAttribute('y2', padTop + plotH + 4);
    tick.setAttribute('stroke', '#3a4046');
    tick.setAttribute('stroke-width', '1');
    detailChart.appendChild(tick);
  });

  // Линия графика
  const pathPoints = history.map((hItem, i) => {
    const x = padLeft + i * stepX;
    const y = padTop + plotH - ((hItem.response_ms || 0) / niceMax) * plotH;
    return `${x},${y}`;
  });

  const line = document.createElementNS(svgNS, 'polyline');
  line.setAttribute('points', pathPoints.join(' '));
  line.setAttribute('fill', 'none');
  line.setAttribute('stroke', '#35c48c');
  line.setAttribute('stroke-width', '1.5');
  detailChart.appendChild(line);

  // Красные точки на моментах падения
  history.forEach((hItem, i) => {
    if (!hItem.ok) {
      const x = padLeft + i * stepX;
      const dot = document.createElementNS(svgNS, 'circle');
      dot.setAttribute('cx', x);
      dot.setAttribute('cy', padTop + plotH);
      dot.setAttribute('r', 3);
      dot.setAttribute('fill', '#e35b52');
      detailChart.appendChild(dot);
    }
  });

  // Подпись оси Y целиком
  const axisLabel = document.createElementNS(svgNS, 'text');
  axisLabel.setAttribute('x', 4);
  axisLabel.setAttribute('y', 12);
  axisLabel.setAttribute('font-size', '9');
  axisLabel.setAttribute('fill', '#767d82');
  axisLabel.setAttribute('font-family', 'JetBrains Mono, monospace');
  axisLabel.textContent = 'мс';
  detailChart.appendChild(axisLabel);

  // --- Интерактивная подсказка при наведении ---
  // Вертикальная линия-курсор + текст с точным временем и значением в этой точке,
  // чтобы было понятно, что именно произошло в конкретный момент графика.
  const hoverLine = document.createElementNS(svgNS, 'line');
  hoverLine.setAttribute('y1', padTop);
  hoverLine.setAttribute('y2', padTop + plotH);
  hoverLine.setAttribute('stroke', '#767d82');
  hoverLine.setAttribute('stroke-width', '1');
  hoverLine.setAttribute('stroke-dasharray', '3,3');
  hoverLine.style.display = 'none';
  detailChart.appendChild(hoverLine);

  const hoverDot = document.createElementNS(svgNS, 'circle');
  hoverDot.setAttribute('r', 3.5);
  hoverDot.setAttribute('fill', '#f2b544');
  hoverDot.style.display = 'none';
  detailChart.appendChild(hoverDot);

  const hoverBg = document.createElementNS(svgNS, 'rect');
  hoverBg.setAttribute('height', 28);
  hoverBg.setAttribute('rx', 4);
  hoverBg.setAttribute('fill', '#131619');
  hoverBg.setAttribute('stroke', '#22262b');
  hoverBg.style.display = 'none';
  detailChart.appendChild(hoverBg);

  const hoverText = document.createElementNS(svgNS, 'text');
  hoverText.setAttribute('font-size', '9');
  hoverText.setAttribute('fill', '#d7dbdd');
  hoverText.setAttribute('font-family', 'JetBrains Mono, monospace');
  hoverText.style.display = 'none';
  detailChart.appendChild(hoverText);

  const overlay = document.createElementNS(svgNS, 'rect');
  overlay.setAttribute('x', padLeft);
  overlay.setAttribute('y', padTop);
  overlay.setAttribute('width', plotW);
  overlay.setAttribute('height', plotH);
  overlay.setAttribute('fill', 'transparent');
  overlay.style.cursor = 'crosshair';
  detailChart.appendChild(overlay);

  // --- Выделение отрезка мышью/пальцем для увеличения (zoom) ---
  const selectionRect = document.createElementNS(svgNS, 'rect');
  selectionRect.setAttribute('y', padTop);
  selectionRect.setAttribute('height', plotH);
  selectionRect.setAttribute('fill', 'rgba(242, 181, 68, 0.15)');
  selectionRect.setAttribute('stroke', '#f2b544');
  selectionRect.setAttribute('stroke-width', '1');
  selectionRect.style.display = 'none';
  detailChart.appendChild(selectionRect);

  let dragStartIdx = null;
  let isDragging = false;

  function xToIndex(clientX) {
    const rect = detailChart.getBoundingClientRect();
    const svgX = ((clientX - rect.left) / rect.width) * w;
    return Math.max(0, Math.min(history.length - 1, Math.round((svgX - padLeft) / stepX)));
  }

  // Общая логика показа курсора-подсказки и, если тащим — прямоугольника
  // выделения. Используется и мышью (mousemove), и пальцем (touchmove).
  function updatePointer(clientX) {
    const idx = xToIndex(clientX);
    const item = history[idx];
    if (!item) return;

    if (isDragging && dragStartIdx !== null) {
      const startX = padLeft + dragStartIdx * stepX;
      const currentX = padLeft + idx * stepX;
      selectionRect.setAttribute('x', Math.min(startX, currentX));
      selectionRect.setAttribute('width', Math.abs(currentX - startX));
      selectionRect.style.display = '';
    }

    const x = padLeft + idx * stepX;
    const y = padTop + plotH - ((item.response_ms || 0) / niceMax) * plotH;

    hoverLine.setAttribute('x1', x);
    hoverLine.setAttribute('x2', x);
    hoverLine.style.display = '';

    hoverDot.setAttribute('cx', x);
    hoverDot.setAttribute('cy', y);
    hoverDot.style.display = '';

    const timeStr = new Date(item.ts).toLocaleString('ru-RU', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
    const valueStr = item.ok === 0 ? 'недоступен' : `${item.response_ms ?? '—'} мс`;
    const text = `${timeStr} · ${valueStr}`;
    hoverText.textContent = text;

    const textWidth = text.length * 5.2 + 12;
    let boxX = x + 8;
    if (boxX + textWidth > w - padRight) boxX = x - textWidth - 8;

    hoverBg.setAttribute('x', boxX);
    hoverBg.setAttribute('y', padTop + 4);
    hoverBg.setAttribute('width', textWidth);
    hoverBg.style.display = '';

    hoverText.setAttribute('x', boxX + 6);
    hoverText.setAttribute('y', padTop + 21);
    hoverText.style.display = '';

    return idx;
  }

  function hidePointer() {
    hoverLine.style.display = 'none';
    hoverDot.style.display = 'none';
    hoverBg.style.display = 'none';
    hoverText.style.display = 'none';
  }

  function endDrag(clientX) {
    isDragging = false;
    selectionRect.style.display = 'none';
    if (dragStartIdx === null) return;
    const endIdx = xToIndex(clientX);
    if (Math.abs(endIdx - dragStartIdx) >= 2) {
      zoomChartToRange(dragStartIdx, endIdx);
    }
    dragStartIdx = null;
  }

  // --- Мышь (десктоп) ---
  overlay.addEventListener('mousedown', (evt) => {
    isDragging = true;
    dragStartIdx = xToIndex(evt.clientX);
  });

  if (chartMouseUpHandler) window.removeEventListener('mouseup', chartMouseUpHandler);
  chartMouseUpHandler = (evt) => {
    if (!isDragging) return;
    endDrag(evt.clientX);
  };
  window.addEventListener('mouseup', chartMouseUpHandler);

  overlay.addEventListener('mousemove', (evt) => updatePointer(evt.clientX));
  overlay.addEventListener('mouseleave', hidePointer);

  // --- Тач (телефоны/планшеты) ---
  // touch-action: none отключает скролл страницы пальцем прямо на графике,
  // иначе браузер перехватывает жест как прокрутку и зум не сработает.
  overlay.style.touchAction = 'none';

  overlay.addEventListener('touchstart', (evt) => {
    if (!evt.touches.length) return;
    isDragging = true;
    dragStartIdx = xToIndex(evt.touches[0].clientX);
    updatePointer(evt.touches[0].clientX);
    evt.preventDefault();
  }, { passive: false });

  overlay.addEventListener('touchmove', (evt) => {
    if (!evt.touches.length) return;
    updatePointer(evt.touches[0].clientX);
    evt.preventDefault();
  }, { passive: false });

  overlay.addEventListener('touchend', (evt) => {
    // clientX финальной точки берём из changedTouches — в touchend
    // сам палец уже отсутствует в evt.touches
    const clientX = evt.changedTouches && evt.changedTouches[0]
      ? evt.changedTouches[0].clientX
      : null;
    if (clientX !== null) {
      endDrag(clientX);
    } else {
      isDragging = false;
      selectionRect.style.display = 'none';
      dragStartIdx = null;
    }
    // Прячем подсказку чуть погодя, чтобы успеть увидеть значение после тапа,
    // но не оставлять курсор "залипшим" на графике навсегда
    setTimeout(hidePointer, 1200);
  });

  overlay.addEventListener('touchcancel', () => {
    isDragging = false;
    selectionRect.style.display = 'none';
    dragStartIdx = null;
    hidePointer();
  });
}

function fmtChartTime(ts) {
  const d = new Date(ts);
  if (currentHours <= 24) {
    return d.toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' });
  }
  return d.toLocaleDateString('ru-RU', { day: '2-digit', month: '2-digit' });
}

function renderLog(history) {
  const recent = history.slice(-200).reverse();
  detailLog.innerHTML = recent.map((h) => {
    let headersLine = '';
    if (h.response_headers) {
      try {
        const hdrs = JSON.parse(h.response_headers);
        const parts = [];
        if (hdrs.server) parts.push(`сервер: ${hdrs.server}`);
        if (hdrs['content-type']) parts.push(`тип: ${hdrs['content-type'].split(';')[0]}`);
        if (hdrs['content-length']) parts.push(`размер: ${hdrs['content-length']} байт`);
        if (parts.length) headersLine = `<div class="log-headers">${escapeHtml(parts.join(' · '))}</div>`;
      } catch (e) {}
    }
    const sizeAnomalyLine = h.size_anomaly
      ? `<div class="log-headers" style="color:var(--accent);">⚠️ необычный размер ответа: ${h.response_size} байт (сильно отличается от обычного)</div>`
      : '';
    return `
    <div class="${h.ok ? 'ok' : 'fail'}">
      <span>${fmtTime(h.ts)}</span>
      <span>${h.ok ? '✓ OK' : '✗ ' + (h.error || 'ошибка')}</span>
      <span>${fmtMs(h.response_ms)}</span>
    </div>
    ${headersLine}
    ${sizeAnomalyLine}
  `;
  }).join('');
}

function escapeHtml(str) {
  const div = document.createElement('div');
  div.textContent = str ?? '';
  return div.innerHTML;
}

// Часы в шапке считаются от времени СЕРВЕРА (Render), а не от локальных
// часов устройства — так они не зависят от того, правильно ли настроено
// время на компьютере/телефоне пользователя.
let serverTimeOffset = 0; // разница между временем сервера и временем устройства, мс

async function syncServerTime() {
  try {
    const t0 = Date.now();
    const res = await fetch('/api/time');
    const data = await res.json();
    const t1 = Date.now();
    const roundTrip = t1 - t0;
    // Компенсируем время сетевого запроса — предполагаем, что половина
    // задержки ушла на путь туда, половина — обратно
    const estimatedServerNow = data.now + roundTrip / 2;
    serverTimeOffset = estimatedServerNow - t1;
  } catch (e) {
    // Если не удалось получить время сервера — остаёмся на локальных часах устройства
  }
}

function tickClock() {
  const correctedNow = new Date(Date.now() + serverTimeOffset);
  clockEl.textContent = correctedNow.toLocaleTimeString('ru-RU');
}

syncServerTime().then(tickClock);
setInterval(tickClock, 1000);
setInterval(syncServerTime, 60000); // пересинхронизация раз в минуту, чтобы не накапливался дрейф

// Браузер замедляет таймеры в неактивных вкладках — при возврате
// фокуса на страницу сразу пересинхронизируем часы и данные,
// чтобы не показывать устаревшее время.
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') {
    syncServerTime().then(tickClock);
    loadMonitors();
    if (currentMonitor && !detail.hidden) {
      const m = currentMonitor;
      loadDetail(m).then(() => refreshCategoriesOnView(m)).catch(() => {});
    }
  }
});

loadMonitors();
setInterval(loadMonitors, 15000);
