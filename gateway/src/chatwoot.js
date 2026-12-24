import { request } from './util.js';

export function createChatwoot({ url, credentials }) {
  const call = (path, body) => {
    const { account_id: account, bot_token: token } = credentials();
    return request(`${url}/api/v1/accounts/${account}/conversations/${path}`, { body, headers: { api_access_token: token }, timeout: 4000 });
  };
  return {
    conversation: (id) => call(id),
    reply: (id, content) => call(`${id}/messages`, { content, message_type: 'outgoing' }),
    open: (id) => call(`${id}/toggle_status`, { status: 'open' }),
  };
}
