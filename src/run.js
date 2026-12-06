import fs from 'node:fs';
import { config } from './config.js';
import { parseStockFile, splitIntoBatches, findWarehouse } from './parse.js';
import { putStockBatch, getWarehouseMap, sleep } from './wb.js';
import { mapToChrtIds } from './catalog.js';
import { logConsole, logEvent } from './logger.js';
import { state, saveState } from './state.js';
import { processOrders } from './orders.js';

/**
 * Один проход:
 *   файл -> разбор -> баркоды в chrtId -> отправка пачками -> результат.
 *
 * Если файла нет или он устарел — на WB НЕ уходит ничего. Это согласовано
 * с владельцем магазина: пункт ТЗ «ставить всем остаток 1» возвращал ровно
 * ту проблему, из-за которой сервис и пишется (продаём то, чего нет).
 */

function fileStatus() {
  if (!fs.existsSync(config.stockFile)) {
    return { ok: false, reason: `файла выгрузки нет: ${config.stockFile}` };
  }
  const stat = fs.statSync(config.stockFile);
  const ageSec = Math.floor((Date.now() - stat.mtimeMs) / 1000);
  if (ageSec > config.staleAfterSec) {
    return {
      ok: false,
      ageSec,
      mtime: stat.mtime.toISOString(),
      reason:
        `файл не обновлялся ${formatAge(ageSec)} (порог ${formatAge(config.staleAfterSec)}). ` +
        'Остатки на WB не менялись — скорее всего встала складская программа',
    };
  }
  return { ok: true, ageSec, mtime: stat.mtime.toISOString(), size: stat.size };
}

export function formatAge(sec) {
  if (sec === null || sec === undefined) return '—';
  if (sec < 60) return `${sec} с`;
  if (sec < 3600) return `${Math.floor(sec / 60)} мин`;
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  return m ? `${h} ч ${m} мин` : `${h} ч`;
}

function stopRun(startedAt, message) {
  const run = {
    startedAt: startedAt.toISOString(),
    finishedAt: new Date().toISOString(),
    skipped: true,
    status: 'alert',
    message,
    sent: 0,
    rejected: [],
    notInCatalog: [],
    collisions: [],
    orders: null,
    notes: [],
    failedBatches: [],
  };
  state.lastRun = run;
  state.alert = message;
  saveState();
  logEvent({ kind: 'run-stopped', reason: message });
  logConsole(`ТРЕВОГА: ${message}. На WB ничего не отправлено.`);
  return run;
}

export async function runOnce() {
  const startedAt = new Date();
  state.runs += 1;

  const file = fileStatus();
  if (!file.ok) return stopRun(startedAt, file.reason);

  // Карту складов берём один раз за время жизни процесса.
  if (!state.warehouses) {
    const wh = await getWarehouseMap();
    if (!wh.ok) return stopRun(startedAt, wh.error);
    state.warehouses = Object.fromEntries(wh.byName);
    logConsole(
      `Склады: ${wh.list.map((w) => `${w.name} = ${w.id}`).join(', ')}`,
    );
  }
  const byName = new Map(Object.entries(state.warehouses));

  const text = fs.readFileSync(config.stockFile, 'utf8');
  const { items, rejected, notes, dataRows, columns } = parseStockFile(text, {
    knownWarehouses: byName,
    // Старый формат без колонки «склад» — весь товар на складе из настройки.
    defaultWarehouse: config.defaultWarehouseName,
  });

  // Баркод -> chrtId. Без справочника отправлять нечего.
  const mapping = await mapToChrtIds(items);
  if (!mapping.ok) return stopRun(startedAt, mapping.error);
  const { mapped, notInCatalog, collisions } = mapping;

  logConsole(
    `Проход #${state.runs}: в файле ${dataRows} строк, ` +
      `к отправке ${mapped.length}, битых ${rejected.length}, ` +
      `нет в карточках ${notInCatalog.length}, спорных размеров ${collisions.length}, ` +
      `файл обновлён ${formatAge(file.ageSec)} назад`,
  );

  // Остатки лежат на складах, поэтому и пачки формируем по складам:
  // один запрос — один склад.
  const perWarehouse = new Map();
  for (const m of mapped) {
    const name = m.warehouse ?? config.defaultWarehouseName;
    if (!perWarehouse.has(name)) perWarehouse.set(name, []);
    perWarehouse.get(name).push(m);
  }

  const failedBatches = [];
  const sentByWarehouse = {};
  let sent = 0;
  let batchNo = 0;
  let totalBatches = 0;

  for (const [name, list] of perWarehouse) {
    const warehouseId = findWarehouse(byName, name);
    if (!warehouseId) {
      // Сюда не дойдём: разбор уже отбраковал неизвестные склады.
      failedBatches.push({ batch: ++batchNo, size: list.length, attempts: 0,
        error: `склад «${name}» не найден среди складов продавца`,
        warehouse: name, firstBarcode: list[0]?.barcode ?? null,
        lastBarcode: list[list.length - 1]?.barcode ?? null });
      continue;
    }

    const batches = splitIntoBatches(list, config.batchSize);
    totalBatches += batches.length;
    sentByWarehouse[name] = 0;

    for (let i = 0; i < batches.length; i++) {
      batchNo += 1;
      const result = await putStockBatch(warehouseId, batches[i], batchNo);
      if (result.ok) {
        sent += result.size;
        sentByWarehouse[name] += result.size;
      } else {
        failedBatches.push({
          batch: result.index,
          size: result.size,
          error: result.error,
          attempts: result.attempts.length,
          warehouse: name,
          // Чтобы человек понимал, какие товары не обновились.
          firstBarcode: batches[i][0]?.barcode ?? null,
          lastBarcode: batches[i][batches[i].length - 1]?.barcode ?? null,
        });
      }
      // Ограничение скорости: пачки не льём вплотную.
      if (config.batchDelayMs > 0) await sleep(config.batchDelayMs);
    }
  }
  const batches = { length: totalBatches };

  // Задания. Делаем их в том же проходе: как только остатки появились на
  // складе, по ним начинают приходить заказы, и маркированные из них нельзя
  // отгрузить без кода «Честного знака».
  let orders = null;
  try {
    orders = await processOrders();
    if (!orders.ok) logConsole(`Задания не обработаны: ${orders.error}`);
    else if (orders.needSgtin) {
      logConsole(
        `Задания: всего ${orders.total}, с маркировкой ${orders.needSgtin}, ` +
          `кодов свободно ${orders.codes.свободно}` +
          (orders.problems.length ? `, проблем ${orders.problems.length}` : ''),
      );
    }
  } catch (error) {
    orders = { ok: false, error: `сбой обработки заданий: ${error.message}` };
    logConsole(orders.error);
  }

  const finishedAt = new Date();
  const ordersBad = orders && (!orders.ok || orders.problems?.length);
  const status = failedBatches.length === 0 && !ordersBad ? 'ok' : 'partial';
  const asides = [];
  if (rejected.length) asides.push(`${rejected.length} строк отложено`);
  if (notInCatalog.length) asides.push(`${notInCatalog.length} баркодов нет в карточках`);
  const held = collisions.filter((c) => c.sent === null).length;
  if (held) asides.push(`${held} размеров с несколькими баркодами отложено`);

  const run = {
    startedAt: startedAt.toISOString(),
    finishedAt: finishedAt.toISOString(),
    durationMs: finishedAt - startedAt,
    skipped: false,
    status,
    message:
      status === 'ok'
        ? `Обновлено ${sent} товаров${asides.length ? ', ' + asides.join(', ') : ''}`
        : failedBatches.length
          ? `Не прошло ${failedBatches.length} из ${batches.length} пачек — нужен человек`
          : `Остатки ушли, но по заданиям есть проблемы — нужен человек`,
    fileMtime: file.mtime,
    fileAgeSec: file.ageSec,
    warehouses: sentByWarehouse,
    columns,
    rowsInFile: dataRows,
    batches: batches.length,
    batchSize: config.batchSize,
    sent,
    rejected,
    notInCatalog,
    collisions,
    notes,
    failedBatches,
    orders,
    catalog: mapping.catalog,
  };

  state.lastRun = run;
  state.alert = status === 'ok' ? null : run.message;
  if (status === 'ok') state.lastSuccessAt = finishedAt.toISOString();
  saveState();

  logEvent({
    kind: 'run-finished',
    status,
    sent,
    rejected: rejected.length,
    notInCatalog: notInCatalog.length,
    collisions: collisions.length,
    failed: failedBatches.length,
  });
  logConsole(run.message);
  if (failedBatches.length) {
    // Остановились и показали проблему. Весь файл по кругу не гоняем.
    for (const f of failedBatches) {
      logConsole(`  пачка ${f.batch} (${f.size} товаров): ${f.error}`);
    }
  }
  return run;
}
