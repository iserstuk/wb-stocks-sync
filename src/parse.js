/**
 * Разбор выгрузки склада.
 *
 * Главное правило: сервис не угадывает. Строку, в которой остаток непонятен
 * (минус, дробь, текст, пусто) или баркод встречается дважды с разными
 * числами, мы НЕ отправляем на WB и показываем отдельным списком на странице
 * статуса. Отправить неверное число хуже, чем не обновить товар и позвать
 * человека: в первом случае магазин снова продаёт то, чего нет.
 */

const HEADER_FIELDS = ['баркод', 'остаток'];

export function parseStockFile(text) {
  const items = [];      // что отправляем на WB
  const rejected = [];   // битые строки для страницы статуса
  const notes = [];      // безобидные замечания (дубли с одинаковым числом)
  let dataRows = 0;      // строк с данными в файле, до схлопывания дублей

  const clean = String(text ?? '').replace(/^﻿/, '');
  const lines = clean.split(/\r?\n/);

  // barcode -> { amount, line }  первое вхождение
  const seen = new Map();
  // баркоды, по которым нашлось противоречие: их не отправляем совсем
  const conflicting = new Set();

  for (let i = 0; i < lines.length; i++) {
    const lineNo = i + 1;
    const raw = lines[i];
    if (raw.trim() === '') continue;

    const fields = raw.split(';');

    // Заголовок отбрасываем, но только если он действительно заголовок.
    if (
      lineNo === 1 &&
      fields.length >= 2 &&
      HEADER_FIELDS.every((h, idx) => (fields[idx] ?? '').trim().toLowerCase() === h)
    ) {
      continue;
    }

    dataRows += 1;

    if (fields.length !== 2) {
      rejected.push({ line: lineNo, raw, barcode: null, reason: 'ожидалось два поля через «;»' });
      continue;
    }

    const barcode = fields[0].trim();
    const amountRaw = fields[1].trim();

    if (barcode === '') {
      rejected.push({ line: lineNo, raw, barcode: null, reason: 'баркод пустой' });
      continue;
    }
    if (!/^\d+$/.test(barcode)) {
      rejected.push({ line: lineNo, raw, barcode, reason: 'баркод не из цифр' });
      continue;
    }

    const parsed = parseAmount(amountRaw);
    if (parsed.error) {
      rejected.push({ line: lineNo, raw, barcode, reason: parsed.error });
      continue;
    }

    const prev = seen.get(barcode);
    if (prev === undefined) {
      seen.set(barcode, { amount: parsed.amount, line: lineNo });
      continue;
    }

    if (prev.amount === parsed.amount) {
      // Дубль с тем же числом ничему не мешает: берём один раз.
      notes.push({
        barcode,
        lines: [prev.line, lineNo],
        amount: parsed.amount,
        text: 'баркод встречается дважды с одинаковым остатком, взят один раз',
      });
      continue;
    }

    // Противоречие: какое число верное — знает только складская программа.
    conflicting.add(barcode);
    rejected.push({
      line: lineNo,
      raw,
      barcode,
      reason: `баркод встречается дважды с разными остатками (строка ${prev.line}: ${prev.amount}, строка ${lineNo}: ${parsed.amount}) — какое число верное, решает человек`,
    });
  }

  for (const [barcode, { amount }] of seen) {
    if (conflicting.has(barcode)) continue;
    items.push({ sku: barcode, amount });
  }

  return {
    items,
    rejected,
    notes,
    // Именно строк в файле: схлопнутые дубли тут не теряются.
    dataRows,
  };
}

function parseAmount(raw) {
  if (raw === '') return { error: 'остаток не указан' };

  // Запятая как десятичный разделитель — это всё равно дробь, см. ниже.
  const normalized = raw.replace(',', '.');

  if (!/^-?\d+(\.\d+)?$/.test(normalized)) {
    return { error: `остаток не число: «${raw}»` };
  }

  const value = Number(normalized);

  if (!Number.isInteger(value)) {
    // Штука товара дробной не бывает. Округлить вверх — продадим то, чего нет;
    // вниз — потеряем продажу. Это ошибка выгрузки, её правят на складе.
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
