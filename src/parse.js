/**
 * Разбор выгрузки склада.
 *
 * Поддерживаются два формата заголовка:
 *   баркод;остаток          — старый, весь товар на одном складе
 *   баркод;склад;остаток    — новый, склад указан в строке
 *
 * Главное правило то же: сервис не угадывает. Строку, в которой остаток
 * непонятен (минус, дробь, текст, пусто), склад неизвестен, или один и тот
 * же баркод на одном складе встречается с разными числами, мы НЕ отправляем
 * на WB и показываем отдельным списком. Отправить неверное число хуже, чем
 * не обновить товар и позвать человека.
 */

/** Склад по названию из файла: точное совпадение или без учёта регистра. */
export function findWarehouse(byName, name) {
  if (name === null || name === undefined) return null;
  const t = String(name).replace(/\s+/g, ' ').trim();
  return byName.get(t) ?? byName.get(t.toLowerCase()) ?? null;
}

const HEADER_2 = ['баркод', 'остаток'];
const HEADER_3 = ['баркод', 'склад', 'остаток'];

function matchesHeader(fields, header) {
  return (
    fields.length === header.length &&
    header.every((h, i) => (fields[i] ?? '').trim().toLowerCase() === h)
  );
}

/**
 * @param {string} text содержимое выгрузки
 * @param {object} opts
 *   knownWarehouses — Map «название склада» -> id. Если передана, склад из
 *   строки проверяется по ней: неизвестное название не угадывается.
 *   defaultWarehouse — название склада для старого формата без колонки.
 */
export function parseStockFile(text, opts = {}) {
  const known = opts.knownWarehouses ?? null;
  const defaultWarehouse = opts.defaultWarehouse ?? null;

  const items = [];
  const rejected = [];
  const notes = [];
  let dataRows = 0;

  const clean = String(text ?? '').replace(/^﻿/, '');
  const lines = clean.split(/\r?\n/);

  // Формат определяем по заголовку. Нет заголовка — считаем по числу полей
  // в первой непустой строке.
  let columns = null;

  // «склад|баркод» -> { amount, line }
  const seen = new Map();
  const conflicting = new Set();

  for (let i = 0; i < lines.length; i++) {
    const lineNo = i + 1;
    const raw = lines[i];
    if (raw.trim() === '') continue;

    const fields = raw.split(';');

    if (columns === null) {
      if (matchesHeader(fields, HEADER_3)) {
        columns = 3;
        continue;
      }
      if (matchesHeader(fields, HEADER_2)) {
        columns = 2;
        continue;
      }
      // Заголовка нет — формат по первой строке данных.
      columns = fields.length === 3 ? 3 : 2;
    }

    dataRows += 1;

    if (fields.length !== columns) {
      rejected.push({
        line: lineNo,
        raw,
        barcode: null,
        warehouse: null,
        reason: `ожидалось ${columns} поля через «;», получено ${fields.length}`,
      });
      continue;
    }

    const barcode = fields[0].trim();
    const warehouseName = columns === 3 ? fields[1].trim() : defaultWarehouse;
    const amountRaw = (columns === 3 ? fields[2] : fields[1]).trim();

    if (barcode === '') {
      rejected.push({ line: lineNo, raw, barcode: null, warehouse: warehouseName, reason: 'баркод пустой' });
      continue;
    }
    if (!/^\d+$/.test(barcode)) {
      rejected.push({ line: lineNo, raw, barcode, warehouse: warehouseName, reason: 'баркод не из цифр' });
      continue;
    }

    if (columns === 3 && warehouseName === '') {
      rejected.push({ line: lineNo, raw, barcode, warehouse: null, reason: 'склад не указан' });
      continue;
    }
    if (known && warehouseName !== null && !findWarehouse(known, warehouseName)) {
      // Неизвестное название склада — не угадываем, на какой склад писать.
      rejected.push({
        line: lineNo,
        raw,
        barcode,
        warehouse: warehouseName,
        reason: `склад «${warehouseName}» не найден среди складов продавца — на какой склад писать, решает человек`,
      });
      continue;
    }

    const parsed = parseAmount(amountRaw);
    if (parsed.error) {
      rejected.push({ line: lineNo, raw, barcode, warehouse: warehouseName, reason: parsed.error });
      continue;
    }

    const key = `${warehouseName ?? ''}|${barcode}`;
    const prev = seen.get(key);
    if (prev === undefined) {
      seen.set(key, { amount: parsed.amount, line: lineNo, barcode, warehouse: warehouseName });
      continue;
    }

    if (prev.amount === parsed.amount) {
      notes.push({
        barcode,
        warehouse: warehouseName,
        lines: [prev.line, lineNo],
        amount: parsed.amount,
        text: 'баркод встречается дважды с одинаковым остатком, взят один раз',
      });
      continue;
    }

    conflicting.add(key);
    rejected.push({
      line: lineNo,
      raw,
      barcode,
      warehouse: warehouseName,
      reason:
        `баркод встречается дважды на складе «${warehouseName}» с разными остатками ` +
        `(строка ${prev.line}: ${prev.amount}, строка ${lineNo}: ${parsed.amount}) — ` +
        'какое число верное, решает человек',
    });
  }

  for (const [key, row] of seen) {
    if (conflicting.has(key)) continue;
    items.push({ sku: row.barcode, amount: row.amount, warehouse: row.warehouse });
  }

  return { items, rejected, notes, dataRows, columns: columns ?? 2 };
}

function parseAmount(raw) {
  if (raw === '') return { error: 'остаток не указан' };

  const normalized = raw.replace(',', '.');
  if (!/^-?\d+(\.\d+)?$/.test(normalized)) {
    return { error: `остаток не число: «${raw}»` };
  }

  const value = Number(normalized);
  if (!Number.isInteger(value)) {
    // Штука товара дробной не бывает. Округлить вверх — продадим то, чего
    // нет; вниз — потеряем продажу. Это ошибка выгрузки, её правят на складе.
    return { error: `остаток дробный: «${raw}»` };
  }
  if (value < 0) {
    // Минус на складе — ошибка учёта. Ноль отправлять нельзя (карточка
    // вылетает из выдачи), угадывать настоящее число нельзя тоже.
    return { error: `остаток отрицательный: «${raw}»` };
  }
  return { amount: value };
}

export function splitIntoBatches(items, size) {
  const batches = [];
  for (let i = 0; i < items.length; i += size) {
    batches.push(items.slice(i, i + size));
  }
  return batches;
}
