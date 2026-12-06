import { config } from './config.js';
import { logEvent, maskHeaders, scrubToken } from './logger.js';

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function authHeaders() {
  return {
    Authorization: config.token,
    'Content-Type': 'application/json',
    Accept: 'application/json',
  };
}

/** Коды, при которых повтор имеет смысл: лимит скорости и сбой на стороне WB. */
function isRetryable(status) {
  return status === 429 || status === 408 || (status >= 500 && status <= 599);
}

/**
 * Сколько ждать после 429. Берём то, что просит WB (Retry-After или
 * X-Ratelimit-Retry), а не свою выдуманную паузу. Верхняя граница — чтобы
 * сервис не завис на сутки из-за одного кривого заголовка.
 */
const MAX_RETRY_AFTER_MS = 120_000;

function retryAfterMs(headers) {
  const raw = headers.get('retry-after') ?? headers.get('x-ratelimit-retry');
  if (!raw) return null;
  const seconds = Number(raw);
  if (Number.isFinite(seconds)) return Math.min(seconds * 1000, MAX_RETRY_AFTER_MS);
  const date = Date.parse(raw);
  if (!Number.isNaN(date)) {
    return Math.min(Math.max(date - Date.now(), 0), MAX_RETRY_AFTER_MS);
  }
  return null;
}

function backoffMs(attempt) {
  // 1с, 2с, 4с, 8с + случайная добавка, чтобы пачки не ломились разом.
  const base = 1000 * 2 ** (attempt - 1);
  return base + Math.floor(Math.random() * 300);
}

/** Один HTTP-запрос с логом. Тело ответа обрезаем: лог не должен расти бесконечно. */
async function request(method, url, body, meta = {}) {
  const headers = authHeaders();
  const started = Date.now();

  logEvent({
    kind: 'request',
    method,
    url,
    headers: maskHeaders(headers),
    bodySize: body ? JSON.stringify(body).length : 0,
    ...meta,
  });

  let response;
  try {
    response = await fetch(url, {
      method,
      headers,
      body: body ? JSON.stringify(body) : undefined,
    });
  } catch (error) {
    logEvent({
      kind: 'network-error',
      method,
      url,
      ms: Date.now() - started,
      error: scrubToken(error.message),
      ...meta,
    });
    return { ok: false, status: 0, retryable: true, error: `сеть: ${error.message}`, headers: new Headers() };
  }

  const text = await response.text();
  logEvent({
    kind: 'response',
    method,
    url,
    status: response.status,
    ms: Date.now() - started,
    headers: maskHeaders(Object.fromEntries(response.headers)),
    body: text.slice(0, 2000),
    ...meta,
  });

  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    /* WB на успешное обновление отдаёт пустое тело — это нормально */
  }

  return {
    ok: response.ok,
    status: response.status,
    headers: response.headers,
    json,
    text,
    retryable: isRetryable(response.status),
    error: response.ok ? null : describeError(response.status, json, text),
  };
}

function describeError(status, json, text) {
  const detail = json?.message ?? json?.errorText ?? json?.detail ?? (text || '').slice(0, 300);
  const human = {
    400: 'WB не принял тело запроса',
    401: 'токен не принят (401) — проверьте WB_TOKEN',
    403: 'доступ запрещён (403) — у токена нет категории «Маркетплейс»',
    404: 'склад или метод не найден (404) — проверьте WB_WAREHOUSE_ID',
    409: 'конфликт (409) — часть товаров не привязана к этому складу',
    429: 'лимит запросов (429)',
  }[status];
  return [human ?? `HTTP ${status}`, detail].filter(Boolean).join(': ');
}

export async function ping() {
  return request('GET', `${config.commonApi}/ping`, null, { op: 'ping' });
}

/** Список складов продавца. Только чтение — ничего не создаём. */
export async function getWarehouses() {
  return request('GET', `${config.marketplaceApi}/api/v3/warehouses`, null, { op: 'warehouses' });
}

/**
 * Определить склад. Если в .env задан ID — берём его. Если нет и склад
 * единственный — подставляем сам. Если складов несколько — не угадываем,
 * а останавливаемся и просим человека указать ID.
 */
/**
 * Карта «название склада» -> id. Выгрузка называет склады словами
 * («Основной», «Химки»), а WB принимает числовой id. Сопоставляем по
 * названию из кабинета: так при добавлении третьего склада ничего в коде
 * менять не придётся.
 */
/**
 * Варианты написания названия склада, по которым его можно узнать.
 * Границу слова \b здесь использовать нельзя: в JavaScript она построена на
 * латинском \w и с кириллицей не срабатывает.
 */
function aliasesOf(name) {
  const out = new Set();
  const add = (v) => {
    const t = String(v).replace(/\s+/g, ' ').trim();
    if (t) {
      out.add(t);
      out.add(t.toLowerCase());
    }
  };
  add(name);
  add(name.replace(/^\s*склад\s+/i, ''));   // «Склад Химки» -> «Химки»
  add(name.replace(/\s+склад\s*$/i, ''));   // «Основной склад» -> «Основной»
  return out;
}

export async function getWarehouseMap() {
  const res = await getWarehouses();
  if (!res.ok) return { ok: false, error: `не удалось получить список складов: ${res.error}` };
  const list = Array.isArray(res.json) ? res.json : [];
  if (list.length === 0) return { ok: false, error: 'у продавца нет складов FBS' };

  // В кабинете склады зовутся «Основной склад» и «Склад Химки», а выгрузка
  // пишет «Основной» и «Химки». Сопоставляем по сути названия: без слова
  // «склад», без регистра и лишних пробелов.
  const byName = new Map();
  const conflicts = new Set();

  for (const w of list) {
    const full = String(w.name).trim();
    for (const alias of aliasesOf(full)) {
      if (byName.has(alias) && byName.get(alias) !== String(w.id)) {
        // Два склада сводятся к одному названию — не угадываем, какой нужен.
        conflicts.add(alias);
        continue;
      }
      byName.set(alias, String(w.id));
    }
  }
  for (const alias of conflicts) byName.delete(alias);

  return { ok: true, byName, list };
}

export async function resolveWarehouseId() {
  if (config.warehouseId) {
    return { ok: true, warehouseId: String(config.warehouseId), source: 'из .env' };
  }
  const res = await getWarehouses();
  if (!res.ok) {
    return { ok: false, error: `не удалось получить список складов: ${res.error}` };
  }
  const list = Array.isArray(res.json) ? res.json : [];
  if (list.length === 0) {
    return { ok: false, error: 'у продавца нет складов FBS — остатки отправлять некуда' };
  }
  if (list.length > 1) {
    const names = list.map((w) => `${w.id} (${w.name})`).join(', ');
    return {
      ok: false,
      error: `складов несколько: ${names}. Укажите нужный в WB_WAREHOUSE_ID — угадывать склад сервис не будет`,
    };
  }
  return {
    ok: true,
    warehouseId: String(list[0].id),
    source: `единственный склад продавца: ${list[0].name}`,
  };
}

/**
 * Отправка одной пачки остатков с повторами.
 * Повторяем ТОЛЬКО эту пачку — весь файл по кругу не гоняем.
 */
/**
 * Запрос с повторами. Политика одна для чтения и записи: повторяем только
 * то, что имеет смысл повторять, на 429 ждём столько, сколько просит WB.
 */
export async function requestWithRetry(method, url, body, meta) {
  let last = null;
  for (let attempt = 1; attempt <= config.maxAttempts; attempt++) {
    const res = await request(method, url, body, { ...meta, attempt });
    last = res;
    if (res.ok || !res.retryable) return res;
    if (attempt === config.maxAttempts) break;
    const wait = res.status === 429 ? (retryAfterMs(res.headers) ?? backoffMs(attempt)) : backoffMs(attempt);
    logEvent({ kind: 'retry', ...meta, attempt, waitMs: wait, reason: res.error });
    await sleep(wait);
  }
  return last;
}

export async function readStocks(warehouseId, chrtIds) {
  // Чтение остатков — для сверки: убедиться, что WB принял именно те числа.
  return requestWithRetry(
    'POST',
    `${config.marketplaceApi}/api/v3/stocks/${warehouseId}`,
    { chrtIds },
    { op: 'stocks-read', count: chrtIds.length },
  );
}

export async function putStockBatch(warehouseId, batch, index) {
  const url = `${config.marketplaceApi}/api/v3/stocks/${warehouseId}`;
  // Метод принимает chrtId (идентификатор размера карточки), а не баркод.
  const body = { stocks: batch.map(({ chrtId, amount }) => ({ chrtId, amount })) };
  const attempts = [];

  for (let attempt = 1; attempt <= config.maxAttempts; attempt++) {
    if (config.dryRun) {
      return { ok: true, index, size: batch.length, attempts: [{ attempt, status: 'dry-run' }] };
    }

    const res = await request('PUT', url, body, { op: 'stocks', batch: index, attempt });
    attempts.push({ attempt, status: res.status, error: res.error });

    if (res.ok) {
      return { ok: true, index, size: batch.length, attempts };
    }

    if (!res.retryable) {
      // 400/401/403/404 повторять бессмысленно: ответ не изменится.
      return { ok: false, index, size: batch.length, attempts, error: res.error, final: true };
    }

    if (attempt === config.maxAttempts) {
      return {
        ok: false,
        index,
        size: batch.length,
        attempts,
        error: `${res.error} — исчерпаны ${config.maxAttempts} попытки`,
      };
    }

    const wait = res.status === 429 ? (retryAfterMs(res.headers) ?? backoffMs(attempt)) : backoffMs(attempt);
    logEvent({ kind: 'retry', op: 'stocks', batch: index, attempt, waitMs: wait, reason: res.error });
    await sleep(wait);
  }

  return { ok: false, index, size: batch.length, attempts, error: 'неизвестная ошибка' };
}
