import { randomUUID } from 'node:crypto';
import { HttpError, inWindow, localTime, normalizePhone, render } from './util.js';
import { messageKey } from './waha.js';

const MAX_ATTEMPTS = 4;
const ACK_STATUS = { 1: 'sent', 2: 'delivered', 3: 'read', 4: 'read' };
const RANK = { sending: 0, uncertain: 0, sent: 1, delivered: 2, read: 3 };

export function createQueue({ db, waha, numbers, templates, settings, now = Date.now, random = Math.random }) {
  const nextAt = new Map();

  // Proses mati di tengah pengiriman: tidak diketahui terkirim atau belum, jadi jangan dikirim ulang.
  db.prepare(`UPDATE messages SET status = 'uncertain', error = 'gateway berhenti saat mengirim' WHERE status = 'sending'`).run();

  const get = (id) => db.prepare('SELECT * FROM messages WHERE id = ?').get(id);
  const optedOut = (phone) => Boolean(db.prepare('SELECT 1 FROM opt_outs WHERE phone = ?').get(phone));
  const usedToday = (session, day) =>
    db.prepare('SELECT count(*) AS n FROM messages WHERE session = ? AND sent_day = ?').get(session, day).n;

  // Penerima yang sama memakai nomor pengirim yang sama; penerima baru ke antrean paling sepi.
  function chooseSession(phone) {
    const pool = numbers.filter((n) => n.role === 'notification').map((n) => n.session);
    if (!pool.length) throw new HttpError(400, 'Tidak ada nomor dengan role "notification"');
    const last = db.prepare('SELECT session FROM messages WHERE phone = ? ORDER BY created_at DESC, rowid DESC LIMIT 1').get(phone);
    if (last && pool.includes(last.session)) return last.session;
    const { day } = localTime(now(), settings.timezone);
    const load = db.prepare(`SELECT count(*) AS n FROM messages WHERE session = ? AND (status = 'queued' OR sent_day = ?)`);
    return pool.map((s) => [load.get(s, day).n, s]).sort((a, b) => a[0] - b[0])[0][1];
  }

  function enqueue(input) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw new HttpError(400, 'Body harus objek JSON');
    const phone = normalizePhone(input.to);
    if (!phone) throw new HttpError(400, '"to" bukan nomor telepon yang valid');

    const key = input.idempotency_key == null ? null : String(input.idempotency_key);
    if (key) {
      const existing = db.prepare('SELECT * FROM messages WHERE idempotency_key = ?').get(key);
      if (existing) return { message: existing, duplicate: true };
    }

    let text = input.text;
    if (input.template != null) {
      const all = templates();
      if (!Object.hasOwn(all, input.template)) throw new HttpError(400, `Template "${input.template}" tidak ada`);
      const result = render(all[input.template], input.vars ?? {});
      if (result.missing.length) throw new HttpError(400, `Variabel template belum diisi: ${result.missing.join(', ')}`);
      text = result.text;
    }
    if (typeof text !== 'string' || !text.trim()) throw new HttpError(400, 'Isi "text" atau "template"');
    if (text.length > 4096) throw new HttpError(400, 'Pesan maksimal 4096 karakter');
    if (input.from != null && !numbers.some((n) => n.session === input.from)) throw new HttpError(400, `Nomor "${input.from}" tidak terdaftar`);
    if (optedOut(phone)) throw new HttpError(409, 'Penerima sudah meminta berhenti menerima notifikasi');

    let notBefore = now();
    if (input.send_after != null) {
      notBefore = Date.parse(input.send_after);
      if (Number.isNaN(notBefore)) throw new HttpError(400, '"send_after" harus tanggal ISO 8601');
      notBefore = Math.max(notBefore, now());
    }

    const id = randomUUID();
    db.prepare(`INSERT INTO messages (id, idempotency_key, session, phone, text, status, created_at, not_before, expires_at)
      VALUES (?, ?, ?, ?, ?, 'queued', ?, ?, ?)`)
      .run(id, key, input.from ?? chooseSession(phone), phone, text, now(), notBefore, notBefore + settings.expireHours * 3600e3);
    return { message: get(id), duplicate: false };
  }

  const finish = (id, status, error = null) =>
    db.prepare('UPDATE messages SET status = ?, error = ? WHERE id = ?').run(status, error, id);

  function retry(job, error) {
    if (job.attempts + 1 >= MAX_ATTEMPTS) return finish(job.id, 'failed', error);
    db.prepare(`UPDATE messages SET status = 'queued', attempts = attempts + 1, error = ?, not_before = ?, sent_day = NULL WHERE id = ?`)
      .run(error, now() + 60e3 * 2 ** job.attempts, job.id);
  }

  async function sendNext(session) {
    const time = localTime(now(), settings.timezone);
    if (!inWindow(time.time, settings.sendStart, settings.sendEnd)) return false;
    if (now() < (nextAt.get(session) ?? 0)) return false;
    if (usedToday(session, time.day) >= settings.dailyLimit) return false;
    const job = db.prepare(`SELECT * FROM messages WHERE session = ? AND status = 'queued' AND not_before <= ? ORDER BY not_before, rowid LIMIT 1`).get(session, now());
    if (!job) return false;
    if (optedOut(job.phone)) return finish(job.id, 'cancelled', 'penerima berhenti berlangganan'), true;

    const delay = settings.delayMin + random() * (settings.delayMax - settings.delayMin);
    nextAt.set(session, now() + delay * 1000);

    let contact;
    try {
      contact = await waha.checkExists(session, job.phone);
    } catch (err) {
      return retry(job, err.message), true; // Belum ada yang terkirim, aman diulang.
    }
    if (!contact?.numberExists) return finish(job.id, 'failed', 'nomor tidak terdaftar di WhatsApp'), true;

    // Dihitung ke batas harian sebelum dikirim, supaya batas tidak terlampaui bila proses mati.
    db.prepare(`UPDATE messages SET status = 'sending', sent_day = ? WHERE id = ?`).run(time.day, job.id);
    try {
      const sent = await waha.sendText(session, contact.chatId ?? `${job.phone}@c.us`, job.text);
      db.prepare(`UPDATE messages SET status = 'sent', error = NULL, wa_id = ?, sent_at = ? WHERE id = ?`).run(messageKey(sent), now(), job.id);
    } catch (err) {
      // 4xx: pasti ditolak. Selain itu (timeout, 5xx, putus) bisa jadi sudah terkirim.
      if (err instanceof HttpError && err.status < 500) retry(job, err.message);
      else finish(job.id, 'uncertain', err.message);
    }
    return true;
  }

  let ticking = false;
  async function tick() {
    if (ticking) return;
    ticking = true;
    try {
      db.prepare(`UPDATE messages SET status = 'expired', error = 'melewati batas waktu antrean' WHERE status = 'queued' AND expires_at < ?`).run(now());
      const waiting = db.prepare(`SELECT DISTINCT session FROM messages WHERE status = 'queued' AND not_before <= ?`).all(now());
      if (!waiting.length) return;
      const live = new Set((await waha.sessions()).filter((s) => s.status === 'WORKING').map((s) => s.name));
      await Promise.all(waiting.filter((w) => live.has(w.session)).map((w) => sendNext(w.session)));
    } finally {
      ticking = false;
    }
  }

  function ack(payload) {
    const key = messageKey(payload);
    const row = key && db.prepare('SELECT id, status FROM messages WHERE wa_id = ?').get(key);
    if (!row) return;
    if (payload.ack === -1) return finish(row.id, 'failed', 'WhatsApp melaporkan gagal kirim');
    const status = ACK_STATUS[payload.ack];
    if (status && RANK[status] > (RANK[row.status] ?? -1)) finish(row.id, status);
  }

  function stats() {
    const { day } = localTime(now(), settings.timezone);
    return numbers.map((n) => ({
      ...n,
      sent_today: usedToday(n.session, day),
      daily_limit: settings.dailyLimit,
      queued: db.prepare(`SELECT count(*) AS n FROM messages WHERE session = ? AND status = 'queued'`).get(n.session).n,
    }));
  }

  return { enqueue, get, tick, ack, stats };
}

export const publicMessage = (m) => ({
  id: m.id, from: m.session, to: m.phone, text: m.text, status: m.status, error: m.error,
  created_at: new Date(m.created_at).toISOString(), sent_at: m.sent_at ? new Date(m.sent_at).toISOString() : null,
});
