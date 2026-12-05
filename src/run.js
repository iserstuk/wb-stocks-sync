import fs from 'node:fs';
import { config } from './config.js';
import { parseStockFile, splitIntoBatches } from './parse.js';
import { putStockBatch, resolveWarehouseId, sleep } from './wb.js';
import { logConsole, logEvent } from './logger.js';
import { state, saveState } from './state.js';

/**
 * Один проход: прочитать файл -> проверить свежесть -> разобрать ->
 * отправить пачками -> записать результат.
 *
 * Если файла нет или он устарел — на WB НИЧЕГО не уходит. Это согласовано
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

function formatAge(sec) {
  if (sec < 60) return `${sec} с`;
  if (sec < 3600) return `${Math.floor(sec / 60)} мин`;
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  return m ? `${h} ч ${m} мин` : `${h} ч`;
}

export async function runOnce() {
  const startedAt = new Date();
  state.runs += 1;

  const file = fileStatus();
  if (!file.ok) {
    const run = {
      startedAt: startedAt.toISOString(),
      finishedAt: new Date().toISOString(),
      skipped: true,
      status: 'alert',
      message: file.reason,
      fileMtime: file.mtime ?? null,
      fileAgeSec: file.ageSec ?? null,
      sent: 0,
      rejected: [],
      notes: [],
      failedBatches: [],
    };
    state.lastRun = run;
    state.alert = file.reason;
    saveState();
    logEvent({ kind: 'run-skipped', reason: file.reason });
    logConsole(`ТРЕВОГА: ${file.reason}. На WB ничего не отправлено.`);
    return run;
  }

  // Склад определяем один раз за время жизни процесса.
  if (!state.warehouseId) {
    const wh = await resolveWarehouseId();
    if (!wh.ok) {
      const run = {
        startedAt: startedAt.toISOString(),
        finishedAt: new Date().toISOString(),
        skipped: true,
        status: 'alert',
        message: wh.error,
        sent: 0,
        rejected: [],
        notes: [],
        failedBatches: [],
      };
      state.lastRun = run;
      state.alert = wh.error;
      saveState();
      logConsole(`ТРЕВОГА: ${wh.error}`);
      return run;
    }
    state.warehouseId = wh.warehouseId;
    logConsole(`Склад: ${wh.warehouseId} (${wh.source})`);
  }

  const text = fs.readFileSync(config.stockFile, 'utf8');
  const { items, rejected, notes } = parseStockFile(text);

  logConsole(
    `Проход #${state.runs}: строк к отправке ${items.length}, битых ${rejected.length}, ` +
      `файл обновлён ${formatAge(file.ageSec)} назад`,
  );

  const batches = splitIntoBatches(items, config.batchSize);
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
        firstSku: batches[i][0]?.sku ?? null,
        lastSku: batches[i][batches[i].length - 1]?.sku ?? null,
      });
    }
    // Ограничение скорости: пачки не льём вплотную.
    if (i < batches.length - 1 && config.batchDelayMs > 0) {
      await sleep(config.batchDelayMs);
    }
  }

  const finishedAt = new Date();
  const status = failedBatches.length === 0 ? 'ok' : 'partial';
  const run = {
    startedAt: startedAt.toISOString(),
    finishedAt: finishedAt.toISOString(),
    durationMs: finishedAt - startedAt,
    skipped: false,
    status,
    message:
      status === 'ok'
        ? `Обновлено ${sent} товаров${rejected.length ? `, ${rejected.length} строк отложено` : ''}`
        : `Не прошло ${failedBatches.length} из ${batches.length} пачек — нужен человек`,
    fileMtime: file.mtime,
    fileAgeSec: file.ageSec,
    warehouseId: state.warehouseId,
    batches: batches.length,
    batchSize: config.batchSize,
    sent,
    rejected,
    notes,
    failedBatches,
  };

  state.lastRun = run;
  state.alert = status === 'ok' ? null : run.message;
  if (status === 'ok') state.lastSuccessAt = finishedAt.toISOString();
  saveState();

  logEvent({ kind: 'run-finished', status, sent, rejected: rejected.length, failed: failedBatches.length });
  logConsole(run.message);
  if (failedBatches.length) {
    // Остановились и показали проблему. Весь файл по кругу не гоняем.
    for (const f of failedBatches) {
      logConsole(`  пачка ${f.batch} (${f.size} товаров): ${f.error}`);
    }
  }
  return run;
}
