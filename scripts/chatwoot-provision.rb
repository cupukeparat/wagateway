# Membuat akun, admin, bot, dan satu inbox per nomor di Chatwoot. Aman dijalankan berulang.
numbers = JSON.parse(ENV.fetch('NUMBERS_JSON'))

account = Account.order(:id).first || Account.create!(name: ENV.fetch('COMPANY_NAME'), locale: 'id')

ensure_admin = lambda do |email, name, password, klass|
  user = User.find_by(email: email.downcase)
  unless user
    user = klass.new(email: email, name: name, password: password, password_confirmation: password)
    user.skip_confirmation!
    user.save!
  end
  AccountUser.find_or_create_by!(account: account, user: user) { |au| au.role = :administrator }
  user
end

admin = ensure_admin.call(ENV.fetch('ADMIN_EMAIL'), 'Admin', ENV.fetch('ADMIN_PASSWORD'), SuperAdmin)
integration = ensure_admin.call('wa-gateway@integration.invalid', 'WhatsApp', "Aa1!#{SecureRandom.hex(24)}", User)

bot = AgentBot.find_or_initialize_by(account: account, name: 'Bot WhatsApp')
bot.outgoing_url = 'http://gateway:3000/webhooks/chatwoot-bot'
bot.save!

inboxes = numbers.map do |n|
  session = n.fetch('session')
  prefix = "http://waha:3000/webhooks/chatwoot/#{session}/"
  channel = Channel::Api.where(account: account).detect { |c| c.webhook_url.to_s.start_with?(prefix) }
  channel ||= Channel::Api.create!(account: account, webhook_url: "#{prefix}app_#{SecureRandom.hex(20)}")
  inbox = channel.inbox || Inbox.create!(account: account, channel: channel, name: n.fetch('label'), lock_to_single_conversation: true)
  InboxMember.find_or_create_by!(inbox: inbox, user: admin)
  AgentBotInbox.find_or_create_by!(inbox: inbox) { |abi| abi.agent_bot = bot }
  { session: session, name: inbox.name, inbox_id: inbox.id, identifier: channel.identifier,
    app_id: channel.webhook_url.delete_prefix(prefix) }
end

# Admin sudah dibuat di sini, jadi halaman pemasangan awal Chatwoot dimatikan.
Redis::Alfred.delete(Redis::Alfred::CHATWOOT_INSTALLATION_ONBOARDING)

puts "PROVISION:#{{ account_id: account.id, integration_token: integration.access_token.token,
                    bot_token: bot.access_token.token, bot_secret: bot.secret, inboxes: inboxes }.to_json}"
