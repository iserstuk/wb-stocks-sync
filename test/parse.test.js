import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { parseStockFile, splitIntoBatches } from '../src/parse.js';

const root = path.resolve(import.meta.dirname, '..');

// Строки теперь несут ещё и склад; там, где он для проверки не важен,
// сравниваем только баркод и остаток.
function plain(items) {
  return items.map(({ sku, amount }) => ({ sku, amount }));
}

function reasonFor(result, barcode) {
  return result.rejected.find((r) => r.barcode === barcode)?.reason ?? null;
}
function amountFor(result, barcode) {
  return result.items.find((i) => i.sku === barcode)?.amount ?? null;
}

const KNOWN = new Map([
  ['Основной', '728509'],
  ['Химки', '819005'],
]);

test('нормальные строки разбираются, заголовок отбрасывается', () => {
  const r = parseStockFile('баркод;остаток\n2020211248181;13\n2007935547516;0\n');
  assert.deepEqual(plain(r.items), [
    { sku: '2020211248181', amount: 13 },
    { sku: '2007935547516', amount: 0 },
  ]);
  assert.equal(r.rejected.length, 0);
});

test('BOM и CRLF не ломают разбор', () => {
  const r = parseStockFile('﻿баркод;остаток\r\n2020211248181;13\r\n');
  assert.deepEqual(plain(r.items), [{ sku: '2020211248181', amount: 13 }]);
});

test('отрицательный остаток не отправляется, а показывается', () => {
  const r = parseStockFile('баркод;остаток\n2098420492855;-1\n2097571879485;-3\n');
  assert.equal(r.items.length, 0);
  assert.equal(r.rejected.length, 2);
  assert.match(reasonFor(r, '2098420492855'), /отрицательный/);
});

test('дробный остаток не округляется молча', () => {
  const r = parseStockFile('баркод;остаток\n2093564101793;12,5\n2093564101794;12.5\n');
  assert.equal(r.items.length, 0);
  assert.match(reasonFor(r, '2093564101793'), /дробный/);
  assert.match(reasonFor(r, '2093564101794'), /дробный/);
});

test('текст вместо числа отправкой не считается', () => {
  const r = parseStockFile('баркод;остаток\n2083128790983;н/д\n2083128790984;abc\n');
  assert.equal(r.items.length, 0);
  assert.match(reasonFor(r, '2083128790983'), /не число/);
});

test('пустой остаток отличается от нуля', () => {
  const r = parseStockFile('баркод;остаток\n2005205630104;\n2005205630105;0\n');
  assert.deepEqual(plain(r.items), [{ sku: '2005205630105', amount: 0 }]);
  assert.match(reasonFor(r, '2005205630104'), /не указан/);
});

test('дубль с одинаковым остатком берётся один раз и попадает в замечания', () => {
  const r = parseStockFile('баркод;остаток\n2014091726686;50\n2014091726686;50\n');
  assert.deepEqual(plain(r.items), [{ sku: '2014091726686', amount: 50 }]);
  assert.equal(r.rejected.length, 0);
  assert.equal(r.notes.length, 1);
  assert.deepEqual(r.notes[0].lines, [2, 3]);
});

test('дубль с разными остатками не отправляется ни в одном из вариантов', () => {
  const r = parseStockFile('баркод;остаток\n2050512773181;283\n2050512773181;243\n');
  assert.equal(amountFor(r, '2050512773181'), null, 'ни 283, ни 243 — сервис не угадывает');
  assert.equal(r.items.length, 0);
  assert.match(reasonFor(r, '2050512773181'), /дважды/);
  assert.match(reasonFor(r, '2050512773181'), /283/);
  assert.match(reasonFor(r, '2050512773181'), /243/);
});

test('кривой баркод и лишние поля отбраковываются', () => {
  const r = parseStockFile('баркод;остаток\nне-баркод;5\n;7\n2020211248181;13;лишнее\n');
  assert.equal(r.items.length, 0);
  assert.equal(r.rejected.length, 3);
  assert.match(r.rejected[0].reason, /не из цифр/);
  assert.match(r.rejected[1].reason, /пустой/);
  assert.match(r.rejected[2].reason, /поля через/);
});

test('пустые строки и хвостовой перевод строки пропускаются', () => {
  const r = parseStockFile('баркод;остаток\n2020211248181;13\n\n\n');
  assert.equal(r.items.length, 1);
  assert.equal(r.rejected.length, 0);
});

test('файл без заголовка разбирается целиком', () => {
  const r = parseStockFile('2020211248181;13\n2007935547516;7\n');
  assert.equal(r.items.length, 2);
});

test('номера строк в отбраковке совпадают с файлом', () => {
  const r = parseStockFile('баркод;остаток\n2020211248181;13\n2083128790983;н/д\n');
  assert.equal(r.rejected[0].line, 3);
  assert.equal(r.rejected[0].raw, '2083128790983;н/д');
});

test('пачки нарезаются по размеру, последняя неполная', () => {
  const items = Array.from({ length: 2500 }, (_, i) => ({ sku: String(i), amount: i }));
  const batches = splitIntoBatches(items, 1000);
  assert.deepEqual(batches.map((b) => b.length), [1000, 1000, 500]);
  assert.equal(splitIntoBatches([], 1000).length, 0);
});

// --- колонка «склад» ---

test('старый формат без колонки «склад» работает по-прежнему', () => {
  const r = parseStockFile('баркод;остаток\n2020211248181;13\n', {
    defaultWarehouse: 'Основной',
  });
  assert.equal(r.columns, 2);
  assert.deepEqual(r.items, [{ sku: '2020211248181', amount: 13, warehouse: 'Основной' }]);
});

test('новый формат разносит остатки по складам', () => {
  const r = parseStockFile(
    'баркод;склад;остаток\n2020211248181;Основной;13\n2049023771861;Химки;183\n',
    { knownWarehouses: KNOWN },
  );
  assert.equal(r.columns, 3);
  assert.deepEqual(r.items, [
    { sku: '2020211248181', amount: 13, warehouse: 'Основной' },
    { sku: '2049023771861', amount: 183, warehouse: 'Химки' },
  ]);
});

test('один баркод на двух складах — две строки, а не спор', () => {
  const r = parseStockFile(
    'баркод;склад;остаток\n2020211248181;Основной;13\n2020211248181;Химки;7\n',
    { knownWarehouses: KNOWN },
  );
  assert.equal(r.items.length, 2, 'остаток хранится на складе, спора тут нет');
  assert.equal(r.rejected.length, 0);
});

test('один баркод дважды на ОДНОМ складе с разными числами — спор', () => {
  const r = parseStockFile(
    'баркод;склад;остаток\n2020211248181;Химки;13\n2020211248181;Химки;7\n',
    { knownWarehouses: KNOWN },
  );
  assert.equal(r.items.length, 0);
  assert.match(reasonFor(r, '2020211248181'), /Химки/);
});

test('неизвестный склад не угадывается', () => {
  const r = parseStockFile(
    'баркод;склад;остаток\n2020211248181;Основной;13\n2007935547516;Марс;5\n',
    { knownWarehouses: KNOWN },
  );
  assert.equal(r.items.length, 1);
  assert.match(reasonFor(r, '2007935547516'), /не найден среди складов/);
});

test('пустое название склада — строка откладывается', () => {
  const r = parseStockFile('баркод;склад;остаток\n2020211248181;;13\n', {
    knownWarehouses: KNOWN,
  });
  assert.equal(r.items.length, 0);
  assert.match(r.rejected[0].reason, /склад не указан/);
});

// Выгрузка заказчика в репозиторий не выкладывается. Если её нет — тест
// пропускается, остальные 34 работают на обезличенном stocks.example.csv.
const realDump = path.join(root, 'stocks.csv');
test('настоящая выгрузка: два склада, 3639 строк, мусор отбракован', { skip: !fs.existsSync(realDump) && 'stocks.csv нет в репозитории' }, () => {
  const text = fs.readFileSync(realDump, 'utf8');
  const r = parseStockFile(text, { knownWarehouses: KNOWN });

  assert.equal(r.columns, 3, 'новый формат с колонкой «склад»');
  assert.equal(r.dataRows, 3639);

  // Мусор: два минуса, дробь, два «н/д», пусто и один дубль-противоречие.
  assert.equal(r.rejected.length, 7);
  assert.equal(r.notes.length, 2);

  assert.deepEqual([...new Set(r.items.map((i) => i.warehouse))].sort(), [
    'Основной',
    'Химки',
  ]);
  assert.ok(r.items.every((i) => Number.isInteger(i.amount) && i.amount >= 0));
  assert.ok(r.items.every((i) => /^\d{13}$/.test(i.sku)));
});
