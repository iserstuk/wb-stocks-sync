import fs from 'node:fs';
import path from 'node:path';
import { config } from './config.js';

/**
 * Состояние последнего прохода. Держим в памяти и дублируем на диск, чтобы
 * после перезапуска страница статуса не была пустой.
 */

const file = path.join(config.stateDir, 'last-run.json');

export const state = {
  startedAt: new Date().toISOString(),
  mode: config.mode,
  warehouseId: null,
  lastRun: null,       // результат последнего прохода
  lastSuccessAt: null, // когда последний раз всё прошло без потерь
  alert: null,         // текст тревоги для страницы статуса
  runs: 0,
};

export function loadState() {
  try {
    if (!fs.existsSync(file)) return;
    const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
    state.lastRun = saved.lastRun ?? null;
    state.lastSuccessAt = saved.lastSuccessAt ?? null;
    state.alert = saved.alert ?? null;
    // warehouseId намеренно НЕ восстанавливаем. Иначе склад, выбранный
    // однажды через переменную окружения, молча использовался бы и после,
    // когда в .env уже пусто. Склад определяется при каждом запуске заново.
  } catch {
    /* битый файл состояния не должен мешать запуску */
  }
}

export function saveState() {
  try {
    fs.mkdirSync(config.stateDir, { recursive: true });
    fs.writeFileSync(
      file,
      JSON.stringify(
        {
          lastRun: state.lastRun,
          lastSuccessAt: state.lastSuccessAt,
          alert: state.alert,
          warehouseId: state.warehouseId,
        },
        null,
        2,
      ),
    );
  } catch {
    /* не смогли записать состояние — это не причина падать */
  }
}
