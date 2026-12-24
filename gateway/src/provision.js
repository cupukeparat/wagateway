// Menerima hasil scripts/chatwoot-provision.rb lewat stdin, lalu membuat sesi WAHA
// dan menghubungkannya ke inbox Chatwoot. Aman dijalankan berulang.
import { renameSync, writeFileSync } from 'node:fs';
import { text } from 'node:stream/consumers';
import { createWaha } from './waha.js';

const line = (await text(process.stdin)).split('\n').find((l) => l.startsWith('PROVISION:'));
if (!line) throw new Error('Data Chatwoot tidak diterima');
const data = JSON.parse(line.slice('PROVISION:'.length));

const { account_id, bot_token, bot_secret } = data;
const file = `${process.env.DATA_DIR || '/data'}/chatwoot.json`;
writeFileSync(`${file}.tmp`, JSON.stringify({ account_id, bot_token, bot_secret }), { mode: 0o600 });
renameSync(`${file}.tmp`, file);

const waha = createWaha({ url: process.env.WAHA_URL, apiKey: process.env.WAHA_API_KEY });
const existing = new Set((await waha.sessions()).map((s) => s.name));

for (const inbox of data.inboxes) {
  if (!existing.has(inbox.session)) {
    await waha.call('/api/sessions', {
      body: { name: inbox.session, start: true, config: { ignore: { status: true, groups: true, channels: true, broadcast: true } } },
      timeout: 60000,
    });
  }
  const app = {
    id: inbox.app_id, session: inbox.session, app: 'chatwoot', enabled: true,
    config: {
      url: process.env.CHATWOOT_URL, accountId: account_id, accountToken: data.integration_token,
      inboxId: inbox.inbox_id, inboxIdentifier: inbox.identifier, locale: 'id-ID', linkPreview: 'OFF', templates: {},
      commands: { server: true, queue: false },
      // status null = satu percakapan per pelanggan, dibuka lagi saat pelanggan menulis.
      conversations: { sort: 'created_newest', status: null, markAsRead: true, markAsReadOnPhoneReply: true, syncMessageStatus: true, outgoing: 'message' },
    },
  };
  const apps = await waha.call(`/api/apps?session=${encodeURIComponent(inbox.session)}`);
  const current = apps.find((a) => a.app === 'chatwoot');
  if (current && current.id !== app.id) await waha.call(`/api/apps/${current.id}`, { method: 'DELETE' });
  if (current?.id === app.id) await waha.call(`/api/apps/${app.id}`, { method: 'PUT', body: app, timeout: 60000 });
  else await waha.call('/api/apps', { body: app, timeout: 60000 });
  console.log(`  ${inbox.session} -> inbox "${inbox.name}"`);
}
