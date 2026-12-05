import fs from 'node:fs';
import path from 'node:path';
import { config } from './config.js';

/**
 * Лог запросов и ответов. Токен в лог не попадает: в заголовке Authorization
 * он заменяется на маску. Лог живёт в logs/, папка в .gitignore — файл
 * выгрузки и ответы WB это данные магазина, в репозиторий им не надо.
 */

export function maskToken(value) {
  const s = String(value ?? '');
  if (s === '') return '';
  // JWT WB длинный; показываем только хвост, чтобы в логе было видно,
  // что токен вообще подставился, но восстановить его было нельзя.
  const tail = s.slice(-4);
  return `***(скрыт, ${s.length} симв., хвост ${tail})`;
}

export function maskHeaders(headers) {
  const out = {};
  for (const [key, value] of Object.entries(headers ?? {})) {
    out[key] = /^authorization$/i.test(key) ? maskToken(value) : value;
  }
  return out;
}

// На всякий случай: если токен каким-то образом попал в тело или текст ошибки,
// вычищаем его и оттуда.
export function scrubToken(text) {
  if (!config.token) return text;
  return String(text ?? '').split(config.token).join(maskToken(config.token));
}

let stream = null;

function getStream() {
  if (stream) return stream;
  fs.mkdirSync(config.logDir, { recursive: true });
  const day = new Date().toISOString().slice(0, 10);
  stream = fs.createWriteStream(path.join(config.logDir, `requests-${day}.jsonl`), { flags: 'a' });
  return stream;
}

export function logEvent(event) {
  const record = { ts: new Date().toISOString(), ...event };
  const line = scrubToken(JSON.stringify(record));
  getStream().write(line + '\n');
  return record;
}

export function logConsole(message) {
  process.stdout.write(`[${new Date().toISOString()}] ${scrubToken(message)}\n`);
}
