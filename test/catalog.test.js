import test from 'node:test';
import assert from 'node:assert/strict';
import { mapToChrtIds, setCatalogForTests } from '../src/catalog.js';

// По умолчанию CHRTID_COLLISION=sum — решение владельца магазина:
// два баркода на одном размере это один товар, лежащий на складе вместе.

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
    { chrtId: 786567909, amount: 13, barcode: '2020211248181', warehouse: null },
    { chrtId: 591290657, amount: 0, barcode: '2007935547516', warehouse: null },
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

test('если в файле только один из двух баркодов размера — спора нет', async () => {
  setCatalogForTests([
    ['2054457466597', 186292895],
    ['2079390698140', 186292895],
  ]);
  const r = await mapToChrtIds([{ sku: '2054457466597', amount: 74 }]);
  assert.deepEqual(r.mapped, [
    { chrtId: 186292895, amount: 74, barcode: '2054457466597', warehouse: null },
  ]);
  assert.equal(r.collisions.length, 0);
});

test('по умолчанию остатки баркодов одного размера складываются', async () => {
  setCatalogForTests([
    ['2054457466597', 186292895],
    ['2079390698140', 186292895],
  ]);
  const r = await mapToChrtIds([
    { sku: '2054457466597', amount: 74 },
    { sku: '2079390698140', amount: 184 },
  ]);

  assert.equal(r.mapped.length, 1);
  assert.equal(r.mapped[0].chrtId, 186292895);
  assert.equal(r.mapped[0].amount, 258, '74 + 184');
  assert.equal(r.collisions.length, 1, 'сумма всё равно показывается человеку');
  assert.equal(r.collisions[0].sent, 258);
});

test('баркоды каталога, которых нет в файле, не трогаются совсем', async () => {
  // Решение владельца: «Те, которых нет в файле, не трогай».
  // Отправка строится только из строк выгрузки, каталог — словарь для
  // перевода. Товар, которого нет в файле, не получает ни нуля, ни единицы:
  // на WB по нему остаётся то, что было.
  setCatalogForTests([
    ['2020211248181', 786567909],
    ['2007935547516', 591290657], // в файле нет
    ['2038060471599', 774799551], // в файле нет
  ]);

  const r = await mapToChrtIds([{ sku: '2020211248181', amount: 13 }]);

  assert.equal(r.mapped.length, 1, 'уходит ровно один товар — тот, что в файле');
  assert.equal(r.mapped[0].chrtId, 786567909);
  const touched = r.mapped.map((m) => m.chrtId);
  assert.ok(!touched.includes(591290657), 'чужой chrtId не попал в отправку');
  assert.ok(!touched.includes(774799551), 'чужой chrtId не попал в отправку');
  assert.equal(r.notInCatalog.length, 0);
  assert.equal(r.collisions.length, 0);
});

test('пустая выгрузка не обнуляет ничего в каталоге', async () => {
  setCatalogForTests([
    ['2020211248181', 786567909],
    ['2007935547516', 591290657],
  ]);
  const r = await mapToChrtIds([]);
  assert.deepEqual(r.mapped, [], 'ни одного запроса на запись не получится');
});
