/**
 * Сверка: читает остатки обратно из WB и сравнивает с файлом выгрузки.
 * Только чтение, ничего не меняет.
 *
 *   node tools/verify.js            сверить 100 случайных товаров
 *   node tools/verify.js 500        сверить 500
 *   node tools/verify.js all        сверить все
 *
 * Нужно, чтобы отвечать на вопрос «а остатки правда записались?» не словами
 * «запросы ушли со статусом 204», а числами из самого WB.
 */

import fs from 'node:fs';
import { config } from '../src/config.js';
import { parseStockFile } from '../src/parse.js';
import { loadCatalogCache, mapToChrtIds } from '../src/catalog.js';
import { readStocks, resolveWarehouseId, sleep } from '../src/wb.js';

// Метод чтения ограничен по скорости сильнее записи, поэтому пачки меньше
// и пауза больше: сверка не обязана быть быстрой.
const READ_BATCH = 300;
const READ_PAUSE_MS = 3000;

async function main() {
  if (!config.token) {
    console.error('WB_TOKEN пуст — сверять нечем.');
    process.exit(1);
  }

  const wh = await resolveWarehouseId();
  if (!wh.ok) {
    console.error(`Склад не определён: ${wh.error}`);
    process.exit(1);
  }
  console.log(`Склад: ${wh.warehouseId} (${wh.source})`);

  loadCatalogCache();
  const { items, rejected, dataRows } = parseStockFile(fs.readFileSync(config.stockFile, 'utf8'));
  const mapping = await mapToChrtIds(items);
  if (!mapping.ok) {
    console.error(mapping.error);
    process.exit(1);
  }

  const arg = process.argv[2] ?? '100';
  let sample = mapping.mapped;
  if (arg !== 'all') {
    const n = Math.min(Number(arg) || 100, sample.length);
    sample = [...sample].sort(() => Math.random() - 0.5).slice(0, n);
  }

  console.log(
    `В файле ${dataRows} строк; ` +
      `${mapping.mapped.length} сопоставлено с карточками, ` +
      `${mapping.notInCatalog.length} баркодов в карточках нет, ` +
      `${rejected.length} строк отбраковано.`,
  );
  console.log(`Сверяю ${sample.length} товаров...`);

  const expected = new Map(sample.map((m) => [m.chrtId, m]));
  const found = new Map();

  for (let i = 0; i < sample.length; i += READ_BATCH) {
    const chunk = sample.slice(i, i + READ_BATCH).map((m) => m.chrtId);
    const res = await readStocks(wh.warehouseId, chunk);
    if (!res.ok) {
      console.error(`Чтение не удалось: ${res.error}`);
      process.exit(1);
    }
    for (const row of res.json?.stocks ?? []) found.set(row.chrtId, row.amount);
    if (i + READ_BATCH < sample.length) await sleep(READ_PAUSE_MS);
  }

  const mismatch = [];
  const absent = [];
  for (const [chrtId, item] of expected) {
    if (!found.has(chrtId)) {
      absent.push(item);
    } else if (found.get(chrtId) !== item.amount) {
      mismatch.push({ ...item, onWb: found.get(chrtId) });
    }
  }

  const matched = sample.length - mismatch.length - absent.length;
  console.log('');
  console.log(`Совпало:        ${matched} из ${sample.length}`);
  console.log(`Не совпало:     ${mismatch.length}`);
  console.log(`WB не ответил:  ${absent.length}`);

  if (mismatch.length) {
    console.log('\nРасхождения (баркод: в файле -> на WB):');
    for (const m of mismatch.slice(0, 20)) {
      console.log(`  ${m.barcode} (chrtId ${m.chrtId}): ${m.amount} -> ${m.onWb}`);
    }
  }
  if (absent.length) {
    console.log('\nWB не вернул остаток (первые 20):');
    for (const a of absent.slice(0, 20)) console.log(`  ${a.barcode} (chrtId ${a.chrtId})`);
  }

  process.exitCode = mismatch.length === 0 && absent.length === 0 ? 0 : 1;
}

main();
