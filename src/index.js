import { config, assertConfig } from './config.js';
import { runOnce } from './run.js';
import { startServer } from './server.js';
import { loadState, state } from './state.js';
import { loadCatalogCache } from './catalog.js';
import { loadUsedCodes } from './orders.js';
import { logConsole } from './logger.js';

/**
 * Точка входа.
 *   npm start        — следить за файлом (по умолчанию)
 *   npm run once     — один проход и выход (кнопка «Проверка»)
 *
 * Опрос по таймеру, а не «секунда в секунду»: складская программа пишет файл
 * пачкой, между выгрузками остатки не меняются, а WB всё равно раскладывает
 * изменения по своим внутренним очередям. Подробнее — в README.
 */

async function main() {
  const problems = assertConfig();
  if (problems.length) {
    logConsole('Сервис не запущен:');
    for (const p of problems) logConsole(`  • ${p}`);
    process.exitCode = 1;
    return;
  }

  loadState();
  loadCatalogCache();
  loadUsedCodes();

  if (config.mode === 'once') {
    logConsole('Режим once: один проход и выход.');
    const run = await runOnce();
    logConsole(`Итог: ${run.status} — ${run.message}`);
    process.exitCode = run.status === 'ok' ? 0 : 1;
    return;
  }

  startServer();
  logConsole(`Следим за ${config.stockFile}, опрос раз в ${config.pollIntervalSec} с.`);

  let running = false;
  const tick = async () => {
    // Защита от наложения: если предыдущий проход ещё идёт, такт пропускаем.
    if (running) {
      logConsole('Предыдущий проход ещё не закончился — такт пропущен.');
      return;
    }
    running = true;
    try {
      await runOnce();
    } catch (error) {
      state.alert = `Сбой прохода: ${error.message}`;
      logConsole(`Сбой прохода: ${error.stack}`);
    } finally {
      running = false;
    }
  };

  await tick();
  const timer = setInterval(tick, config.pollIntervalSec * 1000);

  const stop = () => {
    clearInterval(timer);
    logConsole('Остановка по сигналу.');
    process.exit(0);
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
}

main();
