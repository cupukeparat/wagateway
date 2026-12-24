import { request } from './util.js';

export function createWaha({ url, apiKey }) {
  const call = (path, opts = {}) => request(url + path, { ...opts, headers: { 'X-Api-Key': apiKey } });
  return {
    call,
    sessions: () => call('/api/sessions?all=true', { timeout: 8000 }),
    checkExists: (session, phone) =>
      call(`/api/contacts/check-exists?phone=${phone}&session=${encodeURIComponent(session)}`),
    sendText: (session, chatId, text) =>
      call('/api/sendText', { body: { session, chatId, text }, timeout: 60000 }),
  };
}

// ID berbentuk "true_628xx@c.us_ABC"; bagian awal bisa berbeda antara respons kirim
// dan event ack (c.us vs lid), jadi yang dibandingkan hanya bagian uniknya.
export function messageKey(message) {
  const raw = message?.id?._serialized ?? message?.id?.id ?? message?.id ?? message?.key?.id;
  if (typeof raw !== 'string') return null;
  const parts = raw.split('_');
  return parts.length >= 3 ? parts[2] : raw;
}
