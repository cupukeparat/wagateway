import { inWindow, localTime, normalizePhone } from './util.js';

const clean = (s) => String(s ?? '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

const matches = (text, keywords = []) => keywords.some((k) => {
  const key = clean(k);
  // Angka menu harus persis; kata boleh muncul di tengah kalimat.
  return key && (/^\d+$/.test(key) ? text === key : ` ${text} `.includes(` ${key} `));
});
const exact = (text, keywords = []) => keywords.some((k) => clean(k) === text);

export function contactPhone(sender) {
  const jid = sender?.custom_attributes?.waha_whatsapp_jid;
  return normalizePhone(sender?.phone_number) ?? (typeof jid === 'string' ? normalizePhone(jid.split('@')[0]) : null);
}

export function createBot({ db, chatwoot, config, timezone, orders = null, now = Date.now }) {
  const chains = new Map();

  async function handoff(id, cfg, announce = true) {
    if (announce) {
      const t = localTime(now(), timezone);
      const h = cfg.businessHours;
      const open = h.days.includes(t.weekday) && inWindow(t.time, h.start, h.end);
      await chatwoot.reply(id, open ? cfg.handoffMessage : cfg.handoffMessageClosed);
    }
    await chatwoot.open(id);
    db.prepare('DELETE FROM bot_state WHERE conversation_id = ?').run(id);
    orders?.clear(id);
  }

  async function process(event) {
    const id = event.conversation.id;
    const sender = event.conversation.meta?.sender;
    const chatId = sender?.custom_attributes?.waha_whatsapp_chat_id ?? '';
    const cfg = config();
    const isPending = async () => (await chatwoot.conversation(id)).status === 'pending';

    // CS membalas dari Chatwoot saat bot masih aktif: serahkan ke CS.
    if (event.message_type === 'outgoing') {
      const human = event.sender?.type === 'user' && !event.private && !event.content_attributes?.external_echo;
      if (human && (await isPending())) await handoff(id, cfg, false);
      return;
    }
    if (event.message_type !== 'incoming') return;

    // Kontak sistem WAHA (QR, status koneksi) dan grup langsung ke CS tanpa balasan bot.
    if (chatId === 'whatsapp.integration' || chatId.endsWith('@g.us') || !cfg.enabled) {
      if (await isPending()) await handoff(id, cfg, false);
      return;
    }

    const text = clean(event.content);
    if (exact(text, cfg.optOutKeywords) || exact(text, cfg.optInKeywords)) {
      const out = exact(text, cfg.optOutKeywords);
      const phone = contactPhone(sender);
      if (!phone) return handoff(id, cfg); // Nomor tersembunyi: biar CS yang mencatat.
      if (out) db.prepare('INSERT OR IGNORE INTO opt_outs VALUES (?, ?)').run(phone, now());
      else db.prepare('DELETE FROM opt_outs WHERE phone = ?').run(phone);
      return chatwoot.reply(id, out ? cfg.optOutMessage : cfg.optInMessage);
    }

    if (!(await isPending())) return;
    const save = (misses) => db.prepare('INSERT OR REPLACE INTO bot_state VALUES (?, ?, ?)').run(id, misses, now());

    // Di tengah pesanan, kata seperti "admin" bisa bagian dari alamat, jadi harus persis untuk memanggil CS.
    if (orders?.active(id) && !exact(text, cfg.handoffKeywords)) {
      await orders.resume(id, event.content);
      return void save(0);
    }
    if (!text || matches(text, cfg.handoffKeywords)) return handoff(id, cfg);

    const ord = orders && cfg.order;
    const known = db.prepare('SELECT 1 FROM bot_state WHERE conversation_id = ?').get(id);
    if (ord) {
      if (known && exact(text, ord.ignoreKeywords)) return;
      const action = exact(text, ord.cancelKeywords) ? 'cancel'
        : matches(text, ord.statusKeywords) ? 'status'
          : matches(text, ord.keywords) ? 'start' : null;
      if (action) {
        const phone = contactPhone(sender);
        if (!phone) return handoff(id, cfg); // Nomor tersembunyi: pesanan dicatat CS.
        await orders[action](id, phone, `cw-${id}-${event.id}`);
        return void save(0);
      }
    }
    const menu = (reply) => (ord ? `${reply}\n${ord.menu}` : reply);
    const rule = cfg.rules.find((r) => matches(text, r.keywords));
    if (rule) {
      await chatwoot.reply(id, rule.reply);
      return rule.handoff ? handoff(id, cfg, false) : void save(0);
    }

    const state = db.prepare('SELECT * FROM bot_state WHERE conversation_id = ?').get(id);
    if (!state || now() - state.last_at > cfg.newSessionAfterHours * 3600e3) {
      await chatwoot.reply(id, menu(cfg.greeting));
      return void save(0);
    }
    if (state.misses + 1 >= cfg.maxMisses) return handoff(id, cfg);
    await chatwoot.reply(id, menu(cfg.fallback));
    save(state.misses + 1);
  }

  // Satu percakapan diproses berurutan, dan pesan yang dikirim ulang Chatwoot hanya diproses sekali.
  function handle(event) {
    if (event?.event !== 'message_created' || !event.conversation?.id) return Promise.resolve();
    const id = event.conversation.id;
    const run = (chains.get(id) ?? Promise.resolve()).catch(() => {}).then(async () => {
      if (db.prepare('SELECT 1 FROM bot_handled WHERE message_id = ?').get(event.id)) return;
      await process(event);
      db.prepare('INSERT OR IGNORE INTO bot_handled VALUES (?, ?)').run(event.id, now());
      db.prepare('DELETE FROM bot_handled WHERE at < ?').run(now() - 7 * 86400e3);
    });
    chains.set(id, run);
    const release = () => chains.get(id) === run && chains.delete(id);
    run.then(release, release);
    return run;
  }

  return { handle };
}
