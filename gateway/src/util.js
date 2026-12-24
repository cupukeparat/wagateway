import { readFileSync } from 'node:fs';
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';

export const readJson = (path) => JSON.parse(readFileSync(path, 'utf8'));

// Dibaca ulang setiap dipakai, jadi perubahan file berlaku tanpa restart.
// Bila file sedang rusak, versi terakhir yang valid tetap dipakai.
export function liveJson(path) {
  let last = readJson(path);
  return () => {
    try {
      last = readJson(path);
    } catch (err) {
      console.error(`Konfigurasi ${path} tidak valid, memakai versi terakhir: ${err.message}`);
    }
    return last;
  };
}

export function normalizePhone(input) {
  let digits = String(input ?? '').trim();
  if (!/^\+?[\d\s().-]+$/.test(digits)) return null;
  digits = digits.replace(/\D/g, '');
  if (digits.startsWith('0')) digits = `62${digits.slice(1)}`;
  return /^[1-9]\d{8,14}$/.test(digits) ? digits : null;
}

export function render(template, vars = {}) {
  const missing = [];
  const text = template.replace(/\{\{\s*(\w+)\s*\}\}/g, (_, key) => {
    if (!Object.hasOwn(vars, key) || vars[key] === null || vars[key] === '') missing.push(key);
    return String(vars[key] ?? '');
  });
  return { text, missing };
}

export function localTime(ms, timeZone) {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-CA', {
      timeZone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit',
    }).formatToParts(ms).map((p) => [p.type, p.value]),
  );
  const day = `${parts.year}-${parts.month}-${parts.day}`;
  return { day, time: `${parts.hour}:${parts.minute}`, weekday: new Date(`${day}T00:00:00Z`).getUTCDay() };
}

export const inWindow = (time, start, end) =>
  start <= end ? time >= start && time < end : time >= start || time < end;

export function safeEqual(a, b) {
  const hash = (v) => createHash('sha256').update(String(v ?? '')).digest();
  return timingSafeEqual(hash(a), hash(b));
}

export const hmac = (algorithm, key, data) => createHmac(algorithm, key).update(data).digest('hex');

export class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

export async function request(url, { headers, body, method = body ? 'POST' : 'GET', timeout = 20000 } = {}) {
  const res = await fetch(url, {
    method,
    headers: { 'Content-Type': 'application/json', ...headers },
    body: body && JSON.stringify(body),
    signal: AbortSignal.timeout(timeout),
  });
  const text = await res.text();
  if (!res.ok) throw new HttpError(res.status, `${method} ${new URL(url).pathname} -> ${res.status}: ${text.slice(0, 300)}`);
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}
