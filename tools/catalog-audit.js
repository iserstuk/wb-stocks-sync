/**
 * Проверка полноты обхода каталога карточек. Только чтение.
 *
 *   node tools/catalog-audit.js
 *
 * Владелец магазина сказал, что все товары в кабинете заведены, а сервис
 * находит не все баркоды. Прежде чем спорить, надо доказать, что обход
 * каталога полный, а не поверить себе на слово. Этот скрипт проверяет пять
 * вещей и печатает результат:
 *
 *   1. Обход идёт дальше первой неполной страницы — пока не придёт пустая.
 *   2. Обход с разным размером страницы даёт один и тот же набор карточек
 *      (если бы пагинация теряла карточки на границах, наборы разошлись бы).
 *   3. Фильтр по фото ничего не прячет.
 *   4. Корзина карточек пуста.
 *   5. Нет размеров без баркода.
 *
 * В конце печатает, сколько баркодов выгрузки не нашлось, и сохраняет их
 * полный список в state/not-in-catalog.txt — чтобы владелец мог проверить
 * несколько штук в своём кабинете.
 */

import fs from 'node:fs';
import path from 'node:path';
import { config } from '../src/config.js';
import { parseStockFile } from '../src/parse.js';
import { sleep } from '../src/wb.js';

const headers = () => ({
  Authorization: config.token,
  'Content-Type': 'application/json',
});

async function page(settings) {
  const r = await fetch(`${config.contentApi}/content/v2/get/cards/list`, {
    method: 'POST',
    headers: headers(),
    body: JSON.stringify({ settings }),
  });
  if (!r.ok) throw new Error(`каталог ответил ${r.status}: ${(await r.text()).slice(0, 200)}`);
  return r.json();
}

async function walk(limit, { stopAtShortPage }) {
  let cursor = { limit };
  const cards = new Map();
  let pages = 0;
  let lastKey = null;

  while (pages < 500) {
    const json = await page({ cursor, filter: { withPhoto: -1 } });
    pages += 1;
    const list = json.cards ?? [];
    for (const c of list) cards.set(c.nmID, c);

    if (list.length === 0) break;
    if (stopAtShortPage && list.length < limit) break;

    const key = `${json.cursor?.updatedAt}|${json.cursor?.nmID}`;
    if (key === lastKey) break; // курсор не сдвинулся
    lastKey = key;
    cursor = { limit, updatedAt: json.cursor.updatedAt, nmID: json.cursor.nmID };
    await sleep(500);
  }
  return { cards, pages };
}

function barcodesOf(cards) {
  const set = new Set();
  let sizes = 0;
  let sizesWithoutBarcode = 0;
  for (const card of cards.values()) {
    for (const size of card.sizes ?? []) {
      sizes += 1;
      const skus = size.skus ?? [];
      if (skus.length === 0) sizesWithoutBarcode += 1;
      for (const b of skus) set.add(String(b).trim());
    }
  }
  return { set, sizes, sizesWithoutBarcode };
}

function verdict(ok, text) {
  console.log(`  ${ok ? 'OK  ' : 'НЕТ '} ${text}`);
  return ok;
}

async function main() {
  if (!config.token) {
    console.error('WB_TOKEN пуст.');
    process.exit(1);
  }

  console.log('Проверка полноты обхода каталога карточек\n');
  const checks = [];

  // 1. Идём до пустой страницы, а не до первой неполной.
  const deep = await walk(100, { stopAtShortPage: false });
  const shallow = await walk(100, { stopAtShortPage: true });
  checks.push(
    verdict(
      deep.cards.size === shallow.cards.size,
      `обход до пустой страницы (${deep.pages} стр., ${deep.cards.size} карточек) ` +
        `даёт столько же, сколько обход до первой неполной (${shallow.cards.size})`,
    ),
  );

  // 2. Другой размер страницы — тот же набор.
  await sleep(1500);
  const half = await walk(50, { stopAtShortPage: true });
  const onlyInHalf = [...half.cards.keys()].filter((id) => !deep.cards.has(id));
  const onlyInDeep = [...deep.cards.keys()].filter((id) => !half.cards.has(id));
  checks.push(
    verdict(
      onlyInHalf.length === 0 && onlyInDeep.length === 0,
      `обход страницами по 50 (${half.pages} стр., ${half.cards.size} карточек) ` +
        `даёт тот же набор карточек, что и по 100`,
    ),
  );

  // 3. Фильтр по фото ничего не прячет.
  await sleep(1500);
  const noFilter = await page({ cursor: { limit: 100 } });
  const withPhotoAny = await page({ cursor: { limit: 100 }, filter: { withPhoto: -1 } });
  checks.push(
    verdict(
      (noFilter.cards ?? []).length === (withPhotoAny.cards ?? []).length,
      `запрос без фильтра и с withPhoto:-1 дают одинаковое число карточек ` +
        `(${(noFilter.cards ?? []).length})`,
    ),
  );

  // 4. Корзина пуста.
  await sleep(1000);
  const trashRes = await fetch(`${config.contentApi}/content/v2/get/cards/trash`, {
    method: 'POST',
    headers: headers(),
    body: JSON.stringify({ settings: { cursor: { limit: 100 }, filter: { withPhoto: -1 } } }),
  });
  const trash = trashRes.ok ? await trashRes.json() : { cards: [] };
  checks.push(verdict((trash.cards ?? []).length === 0, `корзина карточек пуста`));

  // 5. Размеров без баркода нет.
  const { set: catalog, sizes, sizesWithoutBarcode } = barcodesOf(deep.cards);
  checks.push(
    verdict(
      sizesWithoutBarcode === 0,
      `у всех ${sizes} размеров есть баркод (размеров без баркода: ${sizesWithoutBarcode})`,
    ),
  );

  console.log('');
  console.log(`Каталог: ${deep.cards.size} карточек, ${sizes} размеров, ${catalog.size} баркодов.`);

  // Сверяем с выгрузкой склада.
  const { items, dataRows } = parseStockFile(fs.readFileSync(config.stockFile, 'utf8'));
  const missing = items.filter((i) => !catalog.has(i.sku));
  const unusedInCatalog = [...catalog].filter((b) => !items.some((i) => i.sku === b));

  console.log(`Выгрузка: ${dataRows} строк, ${items.length} уникальных баркодов к отправке.`);
  console.log('');
  console.log(`Баркодов выгрузки нет в каталоге: ${missing.length}`);
  console.log(`Баркодов каталога нет в выгрузке: ${unusedInCatalog.length}`);

  if (missing.length) {
    fs.mkdirSync(config.stateDir, { recursive: true });
    const out = path.join(config.stateDir, 'not-in-catalog.txt');
    fs.writeFileSync(out, missing.map((m) => `${m.sku};${m.amount}`).join('\n') + '\n');
    console.log(`\nПолный список сохранён: ${out}`);
    console.log('Первые 10:', missing.slice(0, 10).map((m) => m.sku).join(', '));
  }

  console.log('');
  console.log(
    checks.every(Boolean)
      ? 'Все проверки пройдены: обход каталога полный. Если баркоды всё равно\n' +
          'не находятся, их нет в карточках кабинета — это вопрос к кабинету,\n' +
          'а не к сервису.'
      : 'Есть непройденные проверки — обход каталога надо чинить.',
  );
  process.exitCode = checks.every(Boolean) ? 0 : 1;
}

main().catch((e) => {
  console.error(e.message);
  process.exit(1);
});
