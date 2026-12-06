import fs from 'node:fs';
import path from 'node:path';
import { config } from './config.js';
import { logConsole, logEvent, maskHeaders, scrubToken } from './logger.js';
import { sleep, requestWithRetry } from './wb.js';

/**
 * Сборочные задания и коды маркировки «Честного знака».
 *
 * Часть товаров маркированная. По таким заданиям WB не даст отгрузить, пока
 * на задание не повешен код маркировки (sgtin). Коды лежат в файле
 * коды_маркировки.txt — по одному в строке, это расходный материал.
 *
 * Два правила, оба про то же, что и остатки: не угадывать и не врать.
 *   1. Один код — одно задание. Повторно код не используется никогда:
 *      использованные записываются на диск и переживают перезапуск.
 *   2. Кончились коды — сервис не выдумывает и не берёт чужой. Он оставляет
 *      задание без кода, поднимает тревогу и продолжает работать: остальные
 *      задания и остатки от этого страдать не должны.
 */

const usedFile = () => path.join(config.stateDir, 'used-sgtin.json');

const used = {
  // код -> { orderId, at }
  byCode: new Map(),
  // id задания -> код (чтобы не вешать второй код на то же задание)
  byOrder: new Map(),
};

export function loadUsedCodes() {
  try {
    if (!fs.existsSync(usedFile())) return;
    const saved = JSON.parse(fs.readFileSync(usedFile(), 'utf8'));
    for (const [code, info] of Object.entries(saved.byCode ?? {})) {
      used.byCode.set(code, info);
      if (info?.orderId !== undefined) used.byOrder.set(String(info.orderId), code);
    }
    logConsole(`Кодов маркировки уже использовано: ${used.byCode.size}`);
  } catch {
    /* битый файл не должен мешать запуску */
  }
}

function saveUsedCodes() {
  try {
    fs.mkdirSync(config.stateDir, { recursive: true });
    fs.writeFileSync(
      usedFile(),
      JSON.stringify({ byCode: Object.fromEntries(used.byCode) }, null, 2),
    );
  } catch {
    /* не записалось — хуже, чем хотелось бы, но падать не станем */
  }
}

/** Коды из файла: по одному в строке, пустые и повторы отбрасываем. */
export function readCodeFile() {
  if (!fs.existsSync(config.sgtinFile)) {
    return { ok: false, error: `файла с кодами маркировки нет: ${config.sgtinFile}`, codes: [] };
  }
  const text = fs.readFileSync(config.sgtinFile, 'utf8').replace(/^﻿/, '');
  const seen = new Set();
  const codes = [];
  const duplicates = [];
  for (const line of text.split(/\r?\n/)) {
    const code = line.trim();
    if (code === '') continue;
    if (seen.has(code)) {
      duplicates.push(code);
      continue;
    }
    seen.add(code);
    codes.push(code);
  }
  return { ok: true, codes, duplicates };
}

/** Статусы заданий: по ним видно, можно ли вообще вешать код. */
export async function getOrderStatuses(ids) {
  if (ids.length === 0) return { ok: true, byId: new Map() };
  const res = await requestWithRetry(
    'POST',
    `${config.marketplaceApi}/api/v3/orders/status`,
    { orders: ids.map(Number) },
    { op: 'orders-status', count: ids.length },
  );
  if (!res.ok) return { ok: false, error: `статусы заданий: ${res.error}` };
  const byId = new Map();
  for (const o of res.json?.orders ?? []) byId.set(String(o.id), o);
  return { ok: true, byId };
}

export async function getNewOrders() {
  // Та же политика повторов, что у остатков: на 429 ждём столько, сколько
  // просит WB. Задания идут сразу после отправки остатков, и лимит к этому
  // моменту уже подъеден.
  const res = await requestWithRetry(
    'GET',
    `${config.marketplaceApi}/api/v3/orders/new`,
    null,
    { op: 'orders-new' },
  );
  if (!res.ok) return { ok: false, error: `задания: ${res.error}` };
  return { ok: true, orders: res.json?.orders ?? [] };
}

/** Повесить код маркировки на задание. */
async function putSgtin(orderId, code) {
  // Сам код в лог целиком не пишем: это расходный документ строгой отчётности.
  const res = await requestWithRetry(
    'PUT',
    `${config.marketplaceApi}/api/v3/orders/${orderId}/meta/sgtin`,
    { sgtins: [code] },
    { op: 'order-sgtin', order: orderId, code: `${code.slice(0, 8)}…(${code.length} симв.)` },
  );
  return { ok: res.ok, status: res.status, error: res.error };
}

/**
 * Пройтись по новым заданиям и повесить коды на те, что этого требуют.
 * Возвращает сводку для страницы статуса.
 */
export async function processOrders() {
  const res = await getNewOrders();
  if (!res.ok) return { ok: false, error: res.error };

  const orders = res.orders;
  const needSgtin = orders.filter((o) => (o.requiredMeta ?? []).includes('sgtin'));

  const file = readCodeFile();
  if (!file.ok && needSgtin.length > 0) {
    return { ok: false, error: file.error };
  }

  const free = file.codes.filter((c) => !used.byCode.has(c));
  const marked = [];
  const problems = [];

  // Код можно повесить только на задание, уже собранное в поставку
  // (supplierStatus «confirm»). Пока оно «new», WB отвечает 409. Сначала
  // спрашиваем статусы, чтобы не жечь лимит запросов впустую и не выглядеть
  // так, будто сервис сломался.
  const statuses = await getOrderStatuses(needSgtin.map((o) => String(o.id)));
  if (!statuses.ok) return { ok: false, error: statuses.error };

  for (const order of needSgtin) {
    const orderId = String(order.id);
    const st = statuses.byId.get(orderId);

    if (st && st.supplierStatus !== 'confirm') {
      problems.push({
        orderId,
        article: order.article,
        supplierStatus: st.supplierStatus,
        reason:
          `задание в статусе «${st.supplierStatus}» — WB принимает код маркировки только ` +
          'после сборки задания в поставку. Создавать поставки сервису не разрешено ' +
          '(«заказы не создавать и не трогать»), поэтому код не вешаем и не тратим',
      });
      continue;
    }

    if (used.byOrder.has(orderId)) {
      // Код уже вешали — второй раз не вешаем и код не тратим.
      marked.push({ orderId, article: order.article, status: 'уже был', code: null });
      continue;
    }

    const code = free.shift();
    if (!code) {
      problems.push({
        orderId,
        article: order.article,
        reason: 'кончились коды маркировки — задание осталось без кода, отгрузить его нельзя',
      });
      continue;
    }

    const put = await putSgtin(orderId, code);
    if (put.ok) {
      // Записываем ТОЛЬКО после подтверждения от WB: иначе при сбое код
      // сгорел бы впустую, а задание осталось без маркировки.
      used.byCode.set(code, { orderId, at: new Date().toISOString() });
      used.byOrder.set(orderId, code);
      saveUsedCodes();
      marked.push({ orderId, article: order.article, status: 'код повешен', code: `${code.slice(0, 8)}…` });
      logConsole(`Задание ${orderId} (${order.article}): код маркировки повешен.`);
    } else {
      // Код не потрачен — вернём его в начало очереди для следующей попытки.
      free.unshift(code);
      problems.push({ orderId, article: order.article, reason: put.error });
      logConsole(`Задание ${orderId} (${order.article}): код не повесился — ${put.error}`);
    }
    await sleep(config.batchDelayMs);
  }

  return {
    ok: true,
    total: orders.length,
    needSgtin: needSgtin.length,
    marked,
    problems,
    codes: {
      всего: file.codes.length,
      использовано: used.byCode.size,
      свободно: free.length,
      дубликатовВФайле: file.duplicates.length,
    },
  };
}
