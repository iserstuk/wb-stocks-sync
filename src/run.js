import fs from 'node:fs';
import { config } from './config.js';
import { parseStockFile, splitIntoBatches } from './parse.js';
import { putStockBatch, resolveWarehouseId, sleep } from './wb.js';
import { mapToChrtIds } from './catalog.js';
import { logConsole, logEvent } from './logger.js';
import { state, saveState } from './state.js';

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

  // Склад определяем один раз за время жизни процесса.
  if (!state.warehouseId) {
    const wh = await resolveWarehouseId();
    if (!wh.ok) return stopRun(startedAt, wh.error);
    state.warehouseId = wh.warehouseId;
    logConsole(`Склад: ${wh.warehouseId} (${wh.source})`);
  }

  const text = fs.readFileSync(config.stockFile, 'utf8');
  const { items, rejected, notes, dataRows } = parseStockFile(text);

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

  const batches = splitIntoBatches(mapped, config.batchSize);
  const failedBatches = [];
  let sent = 0;

  for (let i = 0; i < batches.length; i++) {
    const result = await putStockBatch(state.warehouseId, batches[i], i + 1);
    if (result.ok) {
      sent += result.size;
    } else {
      failedBatches.push({
        batch: result.index,
        size: result.size,
        error: result.error,
        attempts: result.attempts.length,
        // Чтобы человек понимал, какие товары не обновились.
        firstBarcode: batches[i][0]?.barcode ?? null,
        lastBarcode: batches[i][batches[i].length - 1]?.barcode ?? null,
      });
    }
    // Ограничение скорости: пачки не льём вплотную.
    if (i < batches.length - 1 && config.batchDelayMs > 0) {
      await sleep(config.batchDelayMs);
    }
  }

  const finishedAt = new Date();
  const status = failedBatches.length === 0 ? 'ok' : 'partial';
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
        : `Не прошло ${failedBatches.length} из ${batches.length} пачек — нужен человек`,
    fileMtime: file.mtime,
    fileAgeSec: file.ageSec,
    warehouseId: state.warehouseId,
    rowsInFile: dataRows,
    batches: batches.length,
    batchSize: config.batchSize,
    sent,
    rejected,
    notInCatalog,
    collisions,
    notes,
    failedBatches,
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
