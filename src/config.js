import fs from 'node:fs';
import path from 'node:path';

// Свой мини-парсер .env вместо dotenv: 20 строк кода против лишней зависимости.
function readEnvFile(file) {
  if (!fs.existsSync(file)) return {};
  const out = {};
  const text = fs.readFileSync(file, 'utf8').replace(/^﻿/, '');
  for (const line of text.split(/\r?\n/)) {
    const s = line.trim();
    if (!s || s.startsWith('#')) continue;
    const eq = s.indexOf('=');
    if (eq === -1) continue;
    const key = s.slice(0, eq).trim();
    let value = s.slice(eq + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    out[key] = value;
  }
  return out;
}

const root = path.resolve(import.meta.dirname, '..');
const fileEnv = readEnvFile(path.join(root, '.env'));

// Переменные окружения важнее .env: так сервис запускается и в докере, и в CI.
function get(key, fallback) {
  const v = process.env[key] ?? fileEnv[key];
  return v === undefined || v === '' ? fallback : v;
}

function num(key, fallback) {
  const raw = get(key, null);
  if (raw === null) return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n)) {
    throw new Error(`Настройка ${key} должна быть числом, получено: ${raw}`);
  }
  return n;
}

export const config = {
  root,
  token: get('WB_TOKEN', ''),
  marketplaceApi: get('WB_MARKETPLACE_API', 'https://marketplace-api.essentq.ru').replace(/\/+$/, ''),
  contentApi: get('WB_CONTENT_API', 'https://content-api.essentq.ru').replace(/\/+$/, ''),
  commonApi: get('WB_COMMON_API', 'https://common-api.essentq.ru').replace(/\/+$/, ''),
  warehouseId: get('WB_WAREHOUSE_ID', ''),
  // Для старого формата выгрузки без колонки «склад»: куда писать всё.
  defaultWarehouseName: get('DEFAULT_WAREHOUSE_NAME', 'Основной'),
  stockFile: path.resolve(root, get('STOCK_FILE', './stocks.csv')),
  // Коды маркировки «Честного знака»: по одному в строке.
  sgtinFile: path.resolve(root, get('SGTIN_FILE', './коды_маркировки.txt')),
  pollIntervalSec: num('POLL_INTERVAL_SEC', 60),
  staleAfterSec: num('STALE_AFTER_SEC', 3600),
  batchSize: Math.min(num('BATCH_SIZE', 1000), 1000), // жёсткий предел метода WB
  batchDelayMs: num('BATCH_DELAY_MS', 400),
  maxAttempts: num('MAX_ATTEMPTS', 5),
  // Через сколько пересобирать справочник «баркод -> chrtId» из карточек WB
  catalogTtlSec: num('CATALOG_TTL_SEC', 900),
  // Что делать, если на один размер карточки WB в выгрузке приходится
  // несколько баркодов. Владелец подтвердил: это один и тот же товар,
  // на складе лежит вместе — значит складываем. stop оставлен на случай,
  // если в будущем появятся размеры с действительно разными товарами.
  chrtIdCollision: get('CHRTID_COLLISION', 'sum'),
  port: num('PORT', 3000),
  // Флаг командной строки важнее настройки: один проход запускается
  // одинаково и в PowerShell, и в bash, без cross-env.
  mode: process.argv.includes('--once') ? 'once' : get('MODE', 'watch'),
  logDir: path.join(root, 'logs'),
  stateDir: path.join(root, 'state'),
  dryRun: get('DRY_RUN', '') === '1',
};

export function assertConfig() {
  const problems = [];
  if (!config.token) {
    problems.push('WB_TOKEN пуст. Скопируйте .env.example в .env и вставьте токен учебного кабинета.');
  }
  if (!fs.existsSync(config.stockFile)) {
    problems.push(`Файл выгрузки не найден: ${config.stockFile}`);
  }
  if (!['once', 'watch'].includes(config.mode)) {
    problems.push(`MODE должен быть once или watch, получено: ${config.mode}`);
  }
  return problems;
}
