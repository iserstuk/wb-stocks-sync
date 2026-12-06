import fs from 'node:fs';
import path from 'node:path';
import { config } from './config.js';
import { logConsole, logEvent, maskHeaders, scrubToken } from './logger.js';
import { sleep } from './wb.js';

/**
 * Сопоставление баркодов с chrtId.
 *
 * Зачем: метод остатков принимает не баркод, а chrtId — внутренний
 * идентификатор размера карточки WB. Складская программа про chrtId не знает,
 * она выгружает баркоды. Значит сервису нужен справочник «баркод -> chrtId»,
 * и берётся он из каталога карточек (Content API).
 *
 * Каталог кэшируется на диск: карточки меняются редко, а тянуть 6 страниц
 * каждую минуту — это запросы, которые ничего не меняют, и расход лимита.
 */

const cacheFile = path.join(config.stateDir, 'catalog.json');
const PAGE_SIZE = 100; // предел метода карточек

const catalog = {
  fetchedAt: null,
  byBarcode: new Map(),
  // Баркоды, которых в каталоге нет. Нужны, чтобы не дёргать каталог заново
  // на каждом проходе из-за одних и тех же отсутствующих товаров.
  knownMissing: new Set(),
  cards: 0,
  // Тесты подставляют справочник вручную и не должны затирать рабочий кэш
  // на диске: один прогон npm test иначе ломает следующий запуск сервиса.
  noPersist: false,
};

export function loadCatalogCache() {
  try {
    if (!fs.existsSync(cacheFile)) return;
    const saved = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
    catalog.fetchedAt = saved.fetchedAt ?? null;
    catalog.byBarcode = new Map(Object.entries(saved.byBarcode ?? {}));
    catalog.knownMissing = new Set(saved.knownMissing ?? []);
    catalog.cards = saved.cards ?? 0;
    logConsole(`Каталог из кэша: ${catalog.byBarcode.size} баркодов, собран ${catalog.fetchedAt}`);
  } catch {
    /* битый кэш не должен мешать: просто соберём каталог заново */
  }
}

function saveCatalogCache() {
  if (catalog.noPersist) return;
  try {
    fs.mkdirSync(config.stateDir, { recursive: true });
    fs.writeFileSync(
      cacheFile,
      JSON.stringify({
        fetchedAt: catalog.fetchedAt,
        cards: catalog.cards,
        byBarcode: Object.fromEntries(catalog.byBarcode),
        knownMissing: [...catalog.knownMissing],
      }),
    );
  } catch {
    /* не записался кэш — соберём каталог в следующий раз заново */
  }
}

/** Собрать справочник заново: все страницы карточек. */
export async function refreshCatalog() {
  const started = Date.now();
  const byBarcode = new Map();
  let cursor = { limit: PAGE_SIZE };
  let cards = 0;
  let page = 0;

  while (page < 200) {
    const url = `${config.contentApi}/content/v2/get/cards/list`;
    const body = { settings: { cursor, filter: { withPhoto: -1 } } };
    const headers = {
      Authorization: config.token,
      'Content-Type': 'application/json',
    };

    logEvent({ kind: 'request', op: 'catalog', method: 'POST', url, page: page + 1, headers: maskHeaders(headers) });

    let response;
    try {
      response = await fetch(url, { method: 'POST', headers, body: JSON.stringify(body) });
    } catch (error) {
      return { ok: false, error: `каталог, сеть: ${scrubToken(error.message)}` };
    }

    const text = await response.text();
    logEvent({
      kind: 'response',
      op: 'catalog',
      url,
      page: page + 1,
      status: response.status,
      body: text.slice(0, 500),
    });

    if (!response.ok) {
      return { ok: false, error: `каталог карточек ответил ${response.status}: ${text.slice(0, 200)}` };
    }

    let json;
    try {
      json = JSON.parse(text);
    } catch {
      return { ok: false, error: 'каталог карточек вернул не JSON' };
    }

    const list = json.cards ?? [];
    page += 1;
    cards += list.length;

    for (const card of list) {
      for (const size of card.sizes ?? []) {
        if (size.chrtID === undefined || size.chrtID === null) continue;
        for (const barcode of size.skus ?? []) {
          byBarcode.set(String(barcode).trim(), size.chrtID);
        }
      }
    }

    if (list.length < PAGE_SIZE) break;
    cursor = { limit: PAGE_SIZE, updatedAt: json.cursor?.updatedAt, nmID: json.cursor?.nmID };
    if (!cursor.updatedAt || !cursor.nmID) break; // без курсора дальше идти некуда
    await sleep(700); // ограничение скорости Content API
  }

  catalog.byBarcode = byBarcode;
  catalog.fetchedAt = new Date().toISOString();
  catalog.cards = cards;
  catalog.knownMissing = new Set();
  saveCatalogCache();

  logConsole(
    `Каталог собран: ${cards} карточек, ${byBarcode.size} баркодов, ` +
      `${page} страниц, ${Date.now() - started} мс`,
  );
  return { ok: true, barcodes: byBarcode.size, cards, pages: page };
}

function ageSec() {
  if (!catalog.fetchedAt) return Infinity;
  return Math.floor((Date.now() - Date.parse(catalog.fetchedAt)) / 1000);
}

/**
 * Перевести строки выгрузки в товары для WB.
 *
 * Каталог обновляется, если он старше TTL или если появился баркод, которого
 * мы раньше не видели: значит на WB, возможно, добавили карточку. Баркоды,
 * которых не было и в свежем каталоге, запоминаются, чтобы не вызывать
 * пересборку каждую минуту.
 */
export async function mapToChrtIds(items) {
  if (ageSec() > config.catalogTtlSec) {
    const res = await refreshCatalog();
    if (!res.ok && catalog.byBarcode.size === 0) return { ok: false, error: res.error };
    if (!res.ok) logConsole(`Каталог не обновился (${res.error}), работаем по кэшу.`);
  }

  let unknown = items.filter((i) => !catalog.byBarcode.has(i.sku));
  const unseen = unknown.filter((i) => !catalog.knownMissing.has(i.sku));

  if (unseen.length > 0 && ageSec() > 60) {
    logConsole(`${unseen.length} новых баркодов не из каталога — пересобираю каталог.`);
    const res = await refreshCatalog();
    if (res.ok) unknown = items.filter((i) => !catalog.byBarcode.has(i.sku));
  }

  const notInCatalog = [];
  // chrtId -> строки файла, которые на него ведут
  const groups = new Map();

  for (const item of items) {
    const chrtId = catalog.byBarcode.get(item.sku);
    if (chrtId === undefined) {
      catalog.knownMissing.add(item.sku);
      notInCatalog.push({
        barcode: item.sku,
        warehouse: item.warehouse ?? null,
        amount: item.amount,
        reason: 'баркода нет ни в одной карточке WB — товар на WB не продаётся или карточка не создана',
      });
      continue;
    }
    // Остаток хранится на пару «склад + размер», поэтому и спор за число
    // возможен только внутри одного склада.
    const key = `${item.warehouse ?? ''}|${chrtId}`;
    if (!groups.has(key)) groups.set(key, { chrtId, warehouse: item.warehouse ?? null, rows: [] });
    groups.get(key).rows.push(item);
  }

  const mapped = [];
  const collisions = [];

  for (const { chrtId, warehouse, rows } of groups.values()) {
    if (rows.length === 1) {
      mapped.push({ chrtId, amount: rows[0].amount, barcode: rows[0].sku, warehouse });
      continue;
    }

    // Один размер карточки WB, несколько баркодов в выгрузке склада.
    // Остаток на WB хранится на размер, а не на баркод, поэтому две строки
    // файла борются за одно число. Отправить последнюю — молча соврать.
    const total = rows.reduce((sum, r) => sum + r.amount, 0);
    const detail = rows.map((r) => `${r.sku}: ${r.amount}`).join(', ');

    if (config.chrtIdCollision === 'sum') {
      mapped.push({ chrtId, amount: total, barcode: rows.map((r) => r.sku).join('+'), warehouse });
      collisions.push({
        chrtId,
        warehouse,
        barcodes: rows.map((r) => r.sku),
        amounts: rows.map((r) => r.amount),
        sent: total,
        reason: `один размер WB, ${rows.length} баркода (${detail}) — отправлена сумма ${total} по настройке CHRTID_COLLISION=sum`,
      });
      continue;
    }

    collisions.push({
      chrtId,
      warehouse,
      barcodes: rows.map((r) => r.sku),
      amounts: rows.map((r) => r.amount),
      sent: null,
      reason: `один размер WB, ${rows.length} баркода (${detail}) — какое число верное, решает человек; сложить автоматически можно настройкой CHRTID_COLLISION=sum`,
    });
  }

  if (notInCatalog.length) saveCatalogCache();

  return {
    ok: true,
    mapped,
    notInCatalog,
    collisions,
    catalog: {
      fetchedAt: catalog.fetchedAt,
      barcodes: catalog.byBarcode.size,
      cards: catalog.cards,
      ageSec: ageSec(),
    },
  };
}

export function catalogInfo() {
  return {
    fetchedAt: catalog.fetchedAt,
    barcodes: catalog.byBarcode.size,
    cards: catalog.cards,
  };
}

/** Для тестов: подставить справочник без обращения к сети. */
export function setCatalogForTests(pairs) {
  catalog.noPersist = true;
  catalog.byBarcode = new Map(pairs);
  catalog.fetchedAt = new Date().toISOString();
  catalog.knownMissing = new Set();
  catalog.cards = pairs.length;
}
