import test from 'node:test';
import assert from 'node:assert/strict';

// Режим CHRTID_COLLISION читается при загрузке настроек, поэтому переменная
// ставится до импорта модуля. node:test запускает каждый файл тестов в своём
// процессе, так что соседние тесты это не задевает.
//
// stop — запасной режим на случай, если на один размер попадут действительно
// разные товары. По умолчанию работает sum, так решил владелец магазина.
process.env.CHRTID_COLLISION = 'stop';
const { mapToChrtIds, setCatalogForTests } = await import('../src/catalog.js');

test('в режиме stop спорный размер не отправляется ни одним из чисел', async () => {
  setCatalogForTests([
    ['2054457466597', 186292895],
    ['2079390698140', 186292895],
  ]);
  const r = await mapToChrtIds([
    { sku: '2054457466597', amount: 74 },
    { sku: '2079390698140', amount: 184 },
  ]);

  assert.equal(r.mapped.length, 0, 'ни 74, ни 184');
  assert.equal(r.collisions.length, 1);
  assert.equal(r.collisions[0].sent, null);
  assert.deepEqual(r.collisions[0].amounts, [74, 184]);
  assert.match(r.collisions[0].reason, /решает человек/);
});
