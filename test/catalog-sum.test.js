import test from 'node:test';
import assert from 'node:assert/strict';

// Режим CHRTID_COLLISION=sum читается при загрузке настроек, поэтому
// переменная ставится до импорта модуля. node:test запускает каждый файл
// тестов в своём процессе, так что соседние тесты это не задевает.
process.env.CHRTID_COLLISION = 'sum';
const { mapToChrtIds, setCatalogForTests } = await import('../src/catalog.js');

test('в режиме sum остатки баркодов одного размера складываются', async () => {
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
