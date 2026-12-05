import test from 'node:test';
import assert from 'node:assert/strict';
import { mapToChrtIds, setCatalogForTests } from '../src/catalog.js';

/**
 * Учебный API принимает не баркод, а chrtId. Справочник собирается из
 * каталога карточек; баркод, которого в каталоге нет, отправить невозможно,
 * и он должен попасть в отдельный список, а не потеряться молча.
 */

const CATALOG = [
  ['2020211248181', 786567909],
  ['2007935547516', 591290657],
  ['2038060471599', 774799551],
];

test('баркоды из каталога переводятся в chrtId с сохранением остатка', async () => {
  setCatalogForTests(CATALOG);
  const r = await mapToChrtIds([
    { sku: '2020211248181', amount: 13 },
    { sku: '2007935547516', amount: 0 },
  ]);

  assert.equal(r.ok, true);
  assert.deepEqual(r.mapped, [
    { chrtId: 786567909, amount: 13, barcode: '2020211248181' },
    { chrtId: 591290657, amount: 0, barcode: '2007935547516' },
  ]);
  assert.equal(r.notInCatalog.length, 0);
});

test('баркод, которого нет в карточках, не отправляется и попадает в список', async () => {
  setCatalogForTests(CATALOG);
  const r = await mapToChrtIds([
    { sku: '2020211248181', amount: 13 },
    { sku: '2012165690963', amount: 42 },
  ]);

  assert.equal(r.mapped.length, 1);
  assert.equal(r.notInCatalog.length, 1);
  assert.equal(r.notInCatalog[0].barcode, '2012165690963');
  assert.equal(r.notInCatalog[0].amount, 42, 'остаток сохраняем, чтобы человек видел что потеряно');
  assert.match(r.notInCatalog[0].reason, /нет ни в одной карточке/);
});

test('ненайденный баркод не ломает отправку остальных', async () => {
  setCatalogForTests(CATALOG);
  const items = [
    { sku: 'нет-такого', amount: 1 },
    { sku: '2020211248181', amount: 5 },
    { sku: '2038060471599', amount: 7 },
  ];
  const r = await mapToChrtIds(items);
  assert.equal(r.mapped.length, 2);
  assert.equal(r.notInCatalog.length, 1);
});

test('пустой список не обращается к сети и не падает', async () => {
  setCatalogForTests(CATALOG);
  const r = await mapToChrtIds([]);
  assert.equal(r.ok, true);
  assert.deepEqual(r.mapped, []);
  assert.deepEqual(r.notInCatalog, []);
});

test('один баркод на несколько размеров не теряет chrtId своего размера', async () => {
  // В карточке у каждого размера свой chrtID и свой баркод.
  setCatalogForTests([
    ['2031392078788', 591290657], // S
    ['2025293694987', 774799551], // M
  ]);
  const r = await mapToChrtIds([
    { sku: '2025293694987', amount: 3 },
    { sku: '2031392078788', amount: 9 },
  ]);
  assert.deepEqual(
    r.mapped.map((m) => [m.barcode, m.chrtId, m.amount]),
    [
      ['2025293694987', 774799551, 3],
      ['2031392078788', 591290657, 9],
    ],
  );
});

test('два баркода на один размер WB не отправляются молча (режим stop)', async () => {
  // Один chrtId, два баркода, разные остатки: WB хранит число на размер,
  // так что последняя строка переписала бы первую.
  setCatalogForTests([
    ['2054457466597', 186292895],
    ['2079390698140', 186292895],
  ]);
  const r = await mapToChrtIds([
    { sku: '2054457466597', amount: 74 },
    { sku: '2079390698140', amount: 184 },
  ]);

  assert.equal(r.mapped.length, 0, 'ни 74, ни 184 — сервис не угадывает');
  assert.equal(r.collisions.length, 1);
  assert.equal(r.collisions[0].chrtId, 186292895);
  assert.equal(r.collisions[0].sent, null);
  assert.deepEqual(r.collisions[0].amounts, [74, 184]);
  assert.match(r.collisions[0].reason, /решает человек/);
});

test('если в файле только один из двух баркодов размера — спора нет', async () => {
  setCatalogForTests([
    ['2054457466597', 186292895],
    ['2079390698140', 186292895],
  ]);
  const r = await mapToChrtIds([{ sku: '2054457466597', amount: 74 }]);
  assert.deepEqual(r.mapped, [{ chrtId: 186292895, amount: 74, barcode: '2054457466597' }]);
  assert.equal(r.collisions.length, 0);
});
