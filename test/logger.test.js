import test from 'node:test';
import assert from 'node:assert/strict';
import { maskToken, maskHeaders } from '../src/logger.js';

// Токен в лог попасть не должен — это отдельное требование, поэтому
// на маскировку есть тест, а не только комментарий в коде.

const FAKE = 'eyJhbGciOiJFUzI1NiIsImtpZCI6IjIwMjQiLCJ0eXAiOiJKV1QifQ.TEST.SIGN';

test('маска не содержит самого токена', () => {
  const masked = maskToken(FAKE);
  assert.ok(!masked.includes(FAKE));
  assert.ok(!masked.includes('eyJhbGciOiJFUzI1NiI'));
  assert.match(masked, /скрыт/);
});

test('по маске видно, что токен подставился', () => {
  const masked = maskToken(FAKE);
  assert.match(masked, new RegExp(String(FAKE.length)));
  assert.match(masked, /хвост SIGN/); // хвост из 4 символов для сверки
});

test('пустой токен не превращается в маску', () => {
  assert.equal(maskToken(''), '');
  assert.equal(maskToken(undefined), '');
});

test('Authorization маскируется, остальные заголовки нет', () => {
  const masked = maskHeaders({
    Authorization: FAKE,
    'Content-Type': 'application/json',
  });
  assert.ok(!masked.Authorization.includes(FAKE));
  assert.equal(masked['Content-Type'], 'application/json');
});

test('регистр заголовка не спасает токен от маскировки', () => {
  for (const key of ['authorization', 'AUTHORIZATION', 'Authorization']) {
    const masked = maskHeaders({ [key]: FAKE });
    assert.ok(!masked[key].includes(FAKE), `${key} не замаскирован`);
  }
});
