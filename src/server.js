import http from 'node:http';
import { config } from './config.js';
import { state } from './state.js';
import { logConsole } from './logger.js';

/**
 * Страница статуса. Сервер на node:http, разметка руками — ради одной
 * страницы тянуть express и шаблонизатор незачем.
 */

const esc = (v) =>
  String(v ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');

function fmtTime(iso) {
  if (!iso) return '—';
  const d = new Date(iso);
  return d.toLocaleString('ru-RU', { timeZone: 'Europe/Moscow' }) + ' МСК';
}

function fmtAge(sec) {
  if (sec === null || sec === undefined) return '—';
  if (sec < 60) return `${sec} с назад`;
  if (sec < 3600) return `${Math.floor(sec / 60)} мин назад`;
  const h = Math.floor(sec / 3600);
  return `${h} ч ${Math.floor((sec % 3600) / 60)} мин назад`;
}

// Длинные списки подрезаем: 130 одинаковых строк хоронят разделы ниже,
// а человеку с них нечего взять. Полный список всегда есть в /api/status.
const ROW_LIMIT = 25;

function limited(total) {
  if (total <= ROW_LIMIT) return '';
  return `<p class="hint">Показано ${ROW_LIMIT} из ${total}. Полный список — в
     <a href="/api/status">/api/status</a>.</p>`;
}

const BADGE = {
  ok: ['Всё прошло', '#0f7b3f', '#e7f6ec'],
  partial: ['Прошло не всё', '#9a6700', '#fff8e1'],
  alert: ['Остановлено, нужен человек', '#b42318', '#fdecea'],
};

function render() {
  const run = state.lastRun;
  const [label, color, bg] = BADGE[run?.status ?? 'alert'] ?? BADGE.alert;

  const rejected = run?.rejected ?? [];
  const rejectedRows = rejected
    .slice(0, ROW_LIMIT)
    .map(
      (r) => `<tr>
        <td class="num">${esc(r.line)}</td>
        <td><code>${esc(r.barcode ?? '—')}</code></td>
        <td>${esc(r.reason)}</td>
        <td><code class="raw">${esc(r.raw)}</code></td>
      </tr>`,
    )
    .join('');

  const failedRows = (run?.failedBatches ?? [])
    .map(
      (f) => `<tr>
        <td class="num">${esc(f.batch)}</td>
        <td class="num">${esc(f.size)}</td>
        <td class="num">${esc(f.attempts)}</td>
        <td>${esc(f.error)}</td>
        <td><code>${esc(f.firstBarcode)} … ${esc(f.lastBarcode)}</code></td>
      </tr>`,
    )
    .join('');

  const missing = run?.notInCatalog ?? [];
  const missingRows = missing
    .slice(0, ROW_LIMIT)
    .map((m) => `<tr><td><code>${esc(m.barcode)}</code></td><td class="num">${esc(m.amount)}</td></tr>`)
    .join('');

  const collisions = run?.collisions ?? [];
  const collisionRows = collisions
    .slice(0, ROW_LIMIT)
    .map(
      (c) => `<tr>
        <td class="num">${esc(c.chrtId)}</td>
        <td><code>${esc((c.barcodes ?? []).join(', '))}</code></td>
        <td class="num">${esc((c.amounts ?? []).join(' / '))}</td>
        <td class="num">${c.sent === null ? 'не отправлено' : esc(c.sent)}</td>
      </tr>`,
    )
    .join('');

  const o = run?.orders ?? null;
  const orderProblemRows = (o?.problems ?? [])
    .map(
      (p) => `<tr><td class="num">${esc(p.orderId)}</td><td>${esc(p.article)}</td>
        <td>${esc(p.supplierStatus ?? '—')}</td><td>${esc(p.reason)}</td></tr>`,
    )
    .join('');
  const orderMarkedRows = (o?.marked ?? [])
    .map(
      (m) => `<tr><td class="num">${esc(m.orderId)}</td><td>${esc(m.article)}</td>
        <td>${esc(m.status)}</td><td><code>${esc(m.code ?? '—')}</code></td></tr>`,
    )
    .join('');

  const noteRows = (run?.notes ?? [])
    .map(
      (n) => `<tr>
        <td><code>${esc(n.barcode)}</code></td>
        <td class="num">${esc((n.lines ?? []).join(', '))}</td>
        <td class="num">${esc(n.amount)}</td>
        <td>${esc(n.text)}</td>
      </tr>`,
    )
    .join('');

  return `<!DOCTYPE html>
<html lang="ru">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="refresh" content="15">
<title>Остатки WB — статус</title>
<style>
  :root { color-scheme: light; }
  body { font: 15px/1.5 -apple-system, "Segoe UI", Roboto, sans-serif;
         margin: 0; padding: 24px; background: #f6f7f9; color: #1f2328; }
  .wrap { max-width: 1000px; margin: 0 auto; }
  h1 { font-size: 22px; margin: 0 0 4px; }
  .sub { color: #656d76; margin: 0 0 20px; font-size: 13px; }
  .badge { display: inline-block; padding: 6px 14px; border-radius: 999px;
           font-weight: 600; color: ${color}; background: ${bg}; }
  .cards { display: grid; gap: 12px; grid-template-columns: repeat(auto-fit, minmax(180px, 1fr));
           margin: 18px 0 8px; }
  .card { background: #fff; border: 1px solid #d8dee4; border-radius: 10px; padding: 14px 16px; }
  .card .k { font-size: 12px; color: #656d76; text-transform: uppercase; letter-spacing: .03em; }
  .card .v { font-size: 22px; font-weight: 600; margin-top: 4px; }
  .alert { background: #fdecea; border: 1px solid #f5c2bd; border-radius: 10px;
           padding: 14px 16px; margin: 16px 0; }
  .alert b { color: #b42318; }
  section { background: #fff; border: 1px solid #d8dee4; border-radius: 10px;
            padding: 16px; margin: 16px 0; }
  section h2 { font-size: 16px; margin: 0 0 10px; }
  section p.hint { color: #656d76; font-size: 13px; margin: 0 0 10px; }
  table { width: 100%; border-collapse: collapse; font-size: 13px; }
  th, td { text-align: left; padding: 7px 8px; border-bottom: 1px solid #eaeef2; vertical-align: top; }
  th { color: #656d76; font-weight: 600; font-size: 12px; text-transform: uppercase; }
  td.num { text-align: right; font-variant-numeric: tabular-nums; white-space: nowrap; }
  code { font: 12px/1.4 ui-monospace, Consolas, monospace; }
  code.raw { color: #656d76; }
  .empty { color: #656d76; font-size: 13px; }
  footer { color: #656d76; font-size: 12px; margin-top: 24px; }
</style>
</head>
<body>
<div class="wrap">
  <h1>Остатки Wildberries — статус</h1>
  <p class="sub">Страница обновляется сама каждые 15 секунд. Режим: ${esc(config.mode)} ·
     опрос файла раз в ${esc(config.pollIntervalSec)} с · склады ${esc(
       Object.entries(run?.warehouses ?? {}).map(([n, c]) => `${n}: ${c}`).join(', ') || 'не определены',
     )}</p>

  <div class="badge">${esc(label)}</div>

  <div class="cards">
    <div class="card"><div class="k">Последний проход</div><div class="v">${esc(fmtTime(run?.finishedAt))}</div></div>
    <div class="card"><div class="k">Обновлено товаров</div><div class="v">${esc(run?.sent ?? 0)}</div></div>
    <div class="card"><div class="k">Битых строк</div><div class="v">${esc((run?.rejected ?? []).length)}</div></div>
    <div class="card"><div class="k">Нет в карточках WB</div><div class="v">${esc((run?.notInCatalog ?? []).length)}</div></div>
    <div class="card"><div class="k">Спорных размеров</div><div class="v">${esc((run?.collisions ?? []).length)}</div></div>
    <div class="card"><div class="k">Не прошло пачек</div><div class="v">${esc((run?.failedBatches ?? []).length)}</div></div>
    <div class="card"><div class="k">Файл выгрузки</div><div class="v">${esc(fmtAge(run?.fileAgeSec))}</div></div>
    <div class="card"><div class="k">Проходов с запуска</div><div class="v">${esc(state.runs)}</div></div>
    <div class="card"><div class="k">Заданий с маркировкой</div><div class="v">${esc(run?.orders?.needSgtin ?? '—')}</div></div>
    <div class="card"><div class="k">Кодов свободно</div><div class="v">${esc(run?.orders?.codes?.['свободно'] ?? '—')}</div></div>
  </div>

  ${
    state.alert
      ? `<div class="alert"><b>Нужен человек.</b> ${esc(state.alert)}</div>`
      : ''
  }

  <section>
    <h2>Задания и маркировка «Честного знака»</h2>
    <p class="hint">Маркированный товар нельзя отгрузить без кода. Один код — одно задание,
       повторно код не используется, списывается только после подтверждения от WB.
       ${
         o && o.ok
           ? `Заданий ${esc(o.total)}, с маркировкой ${esc(o.needSgtin)}. ` +
             `Кодов: всего ${esc(o.codes['всего'])}, использовано ${esc(o.codes['использовано'])}, ` +
             `свободно ${esc(o.codes['свободно'])}.`
           : o
             ? `<b>Задания не обработаны:</b> ${esc(o.error)}`
             : 'Данных по заданиям пока нет.'
       }</p>
    ${
      orderMarkedRows
        ? `<table><thead><tr><th>Задание</th><th>Артикул</th><th>Что сделано</th><th>Код</th></tr></thead><tbody>${orderMarkedRows}</tbody></table>`
        : ''
    }
    ${
      orderProblemRows
        ? `<table><thead><tr><th>Задание</th><th>Артикул</th><th>Статус</th><th>Почему без кода</th></tr></thead><tbody>${orderProblemRows}</tbody></table>`
        : '<p class="empty">Заданий без кода нет.</p>'
    }
  </section>

  <section>
    <h2>Что не прошло на WB</h2>
    <p class="hint">Пачка повторяется до ${esc(config.maxAttempts)} раз с нарастающей паузой,
       на 429 ждём столько, сколько просит WB. Дальше сервис останавливается и показывает проблему здесь,
       а не гоняет весь файл по кругу.</p>
    ${
      failedRows
        ? `<table><thead><tr><th>Пачка</th><th>Товаров</th><th>Попыток</th><th>Ошибка</th><th>Баркоды</th></tr></thead><tbody>${failedRows}</tbody></table>`
        : '<p class="empty">Пусто — все пачки ушли.</p>'
    }
  </section>

  <section>
    <h2>Баркоды, которых нет в карточках WB</h2>
    <p class="hint">Метод остатков WB принимает не баркод, а chrtId — идентификатор размера карточки.
       Справочник собирается из каталога карточек. Эти баркоды есть в выгрузке склада,
       но ни одной карточке WB не принадлежат: товар на WB не продаётся либо карточка не создана.</p>
    ${
      missingRows
        ? `<table><thead><tr><th>Баркод</th><th>Остаток в файле</th></tr></thead><tbody>${missingRows}</tbody></table>${limited(missing.length)}`
        : '<p class="empty">Пусто — все баркоды из файла нашлись в карточках.</p>'
    }
  </section>

  <section>
    <h2>Один размер WB — несколько баркодов</h2>
    <p class="hint">WB хранит остаток на размер карточки (chrtId), а склад выгружает каждый баркод
       отдельной строкой. Если на один размер приходится два баркода, строки борются за одно число:
       отправить последнюю — значит молча соврать. Настройка <code>CHRTID_COLLISION</code>:
       <code>stop</code> — не отправлять и показать здесь, <code>sum</code> — сложить.
       Сейчас: <code>${esc(config.chrtIdCollision)}</code>.</p>
    ${
      collisionRows
        ? `<table><thead><tr><th>chrtId</th><th>Баркоды</th><th>Остатки в файле</th><th>Отправлено на WB</th></tr></thead><tbody>${collisionRows}</tbody></table>${limited(collisions.length)}`
        : '<p class="empty">Пусто — у каждого размера один баркод.</p>'
    }
  </section>

  <section>
    <h2>Битые строки выгрузки (на WB не отправлены)</h2>
    <p class="hint">Минус, дробь, текст, пусто или один баркод с разными остатками.
       Сервис не угадывает число, а показывает строку: править надо в складской программе.</p>
    ${
      rejectedRows
        ? `<table><thead><tr><th>Строка</th><th>Баркод</th><th>Почему отложено</th><th>Как в файле</th></tr></thead><tbody>${rejectedRows}</tbody></table>${limited(rejected.length)}`
        : '<p class="empty">Пусто — выгрузка чистая.</p>'
    }
  </section>

  ${
    noteRows
      ? `<section><h2>Замечания (не мешают работе)</h2>
         <table><thead><tr><th>Баркод</th><th>Строки</th><th>Остаток</th><th>Что было</th></tr></thead>
         <tbody>${noteRows}</tbody></table></section>`
      : ''
  }

  <footer>
    Сервис запущен ${esc(fmtTime(state.startedAt))}. Последний безошибочный проход: ${esc(fmtTime(state.lastSuccessAt))}.
    Справочник баркодов: ${esc(run?.catalog?.barcodes ?? '—')} баркодов из ${esc(run?.catalog?.cards ?? '—')} карточек,
    собран ${esc(fmtTime(run?.catalog?.fetchedAt))}.<br>
    Машинный вид: <a href="/api/status">/api/status</a>. Лог запросов — папка <code>logs/</code>, токен в логе маскирован.
  </footer>
</div>
</body>
</html>`;
}

export function startServer() {
  const server = http.createServer((req, res) => {
    if (req.url === '/api/status') {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(state, null, 2));
      return;
    }
    if (req.url === '/' || req.url?.startsWith('/?')) {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(render());
      return;
    }
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Нет такой страницы');
  });

  // Занятый порт — обычная ситуация (сервис уже запущен в другом окне).
  // Показываем причину одной строкой, а не стеком вызовов.
  server.on('error', (error) => {
    if (error.code === 'EADDRINUSE') {
      logConsole(
        `Порт ${config.port} занят — похоже, сервис уже запущен. ` +
          'Закройте тот запуск или задайте другой порт настройкой PORT.',
      );
      process.exit(1);
    }
    logConsole(`Страница статуса не поднялась: ${error.message}`);
    process.exit(1);
  });

  server.listen(config.port, () => {
    logConsole(`Страница статуса: http://localhost:${config.port}`);
  });
  return server;
}
