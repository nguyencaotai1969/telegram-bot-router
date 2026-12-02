import { join } from 'node:path'
import { BOT_COMMANDS, PRIVATE_COMMANDS } from './bot-commands'
import { knownModels } from './claude-model-list'
import { killAllRunsSync } from './claude-process-kill'
import { loadConfig } from './config'
import { MediaGroupCollector } from './media-group-collector'
import { MessageRouter } from './message-router'
import { formatElapsed } from './progress-status'
import { RunScheduler } from './run-scheduler'
import { acquireSingleInstanceLock } from './single-instance-lock'
import { TelegramApi, TelegramApiError } from './telegram-api'
import { pruneInbox } from './telegram-attachments'
import type { TgUpdate } from './telegram-types'
import { TopicConversations } from './topic-conversations'
import { TopicStore } from './topic-store'
import { errorText } from './topic-run'

const INBOX_MAX_AGE_MS = 7 * 24 * 3600_000
const DAY_MS = 24 * 3600_000

async function main(): Promise<void> {
  const config = loadConfig()
  const releaseLock = acquireSingleInstanceLock(join(config.dataDir, 'router.lock'))
  // However the router ends (a crash too), no Claude it started outlives it.
  process.on('exit', () => {
    killAllRunsSync()
    releaseLock()
  })
  installShutdown()

  const api = new TelegramApi(config.botToken)
  const store = new TopicStore(join(config.dataDir, 'state.json'))
  const scheduler = new RunScheduler(config.maxParallelRuns)
  const inboxDir = join(config.dataDir, 'inbox')
  pruneInbox(inboxDir, INBOX_MAX_AGE_MS)
  setInterval(() => pruneInbox(inboxDir, INBOX_MAX_AGE_MS), DAY_MS).unref()

  const me = await api.getMe()
  if (!me.username) throw new Error('Bot không có username')
  const menus = [
    { commands: BOT_COMMANDS, scope: 'all_group_chats' as const },
    { commands: PRIVATE_COMMANDS, scope: 'all_private_chats' as const },
    // Each allowed group also gets its own list: Telegram pushes it to the group's members, so an app that kept an older menu refreshes it.
    ...[...config.allowedChatIds].filter(id => id < 0).map(chatId => ({ commands: BOT_COMMANDS, scope: { chatId } })),
  ]
  for (const { commands, scope } of menus) {
    await api
      .setMyCommands(commands, scope)
      .catch(err => console.warn(`Không đặt được menu lệnh (${typeof scope === 'string' ? scope : scope.chatId}): ${errorText(err)}`))
  }

  knownModels(config) // starts asking Claude Code now, so the first /model panel lists every model
  const conversations = new TopicConversations()
  const router = new MessageRouter({ api, config, store, scheduler, conversations, inboxDir, botUsername: me.username })
  const collector = new MediaGroupCollector(messages => void router.handle(messages))

  console.log(`✅ Bot @${me.username} đang chạy.`)
  console.log(`   Claude: ${config.claudeCommand.join(' ')}`)
  console.log(`   Group được phép: ${[...config.allowedChatIds].join(', ') || '(chưa có: nhắn trong group để lấy ID)'}`)
  console.log('   Đóng cửa sổ này hoặc Ctrl+C để tắt.')
  await pollForever(api, store, update => {
    if (update.message) collector.push(update.message)
    else if (update.callback_query) void router.handleButton(update.callback_query)
  })
}

/**
 * Ctrl+C, Ctrl+Break, closing the console window: end every running Claude and what it
 * started (dev servers, test runners), synchronously, before the process goes.
 */
function installShutdown(): void {
  let shuttingDown = false
  const shutdown = (signal: string) => {
    if (shuttingDown) return
    shuttingDown = true
    console.log(`Đang tắt (${signal}): dừng các việc đang chạy…`)
    killAllRunsSync()
    process.exit(0)
  }
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGBREAK'] as const) {
    try {
      process.on(signal, () => shutdown(signal))
    } catch {
      // signal not supported on this platform
    }
  }
}

/** Long polling. The offset is saved before a batch is handled, so a crash never runs a message twice. */
async function pollForever(api: TelegramApi, store: TopicStore, onUpdate: (update: TgUpdate) => void): Promise<never> {
  let backoffMs = 1000
  /** Since when Telegram cannot be reached (a 5xx, a timeout, no network): said once, not on every retry. */
  let lostSince: number | undefined
  for (;;) {
    try {
      const updates = await api.getUpdates(store.lastUpdateId + 1)
      if (lostSince !== undefined) console.log(`✅ Đã kết nối lại Telegram sau ${formatElapsed(Date.now() - lostSince)}.`)
      lostSince = undefined
      if (updates.length > 0) store.setLastUpdateId(Math.max(...updates.map(update => update.update_id)))
      for (const update of updates) onUpdate(update)
      backoffMs = 1000
    } catch (err) {
      if (err instanceof TelegramApiError && err.code === 401) throw new Error('Token bot sai (401). Kiểm tra TELEGRAM_BOT_TOKEN.')
      const conflict = err instanceof TelegramApiError && err.code === 409
      // Telegram's own hiccup (5xx) or the network (0: timeout, no connection): it passes by itself.
      const passing = err instanceof TelegramApiError && (err.code === 0 || err.code >= 500)
      if (conflict) {
        console.error('⚠️ 409: bot này đang được chương trình khác nhận tin (ví dụ plugin Telegram của Claude Code). Mỗi bot chỉ dùng ở một nơi.')
      } else if (!passing) {
        console.error(`⚠️ Lỗi nhận tin: ${errorText(err)}`)
      } else if (lostSince === undefined) {
        lostSince = Date.now()
        console.warn(`⚠️ Tạm mất kết nối Telegram (${errorText(err)}). Bot tự thử lại, không cần làm gì.`)
      }
      await Bun.sleep(backoffMs)
      backoffMs = Math.min(backoffMs * 2, 10_000) // a getUpdates is cheap: back soon after the network is
    }
  }
}

main().catch(err => {
  console.error(`❌ ${errorText(err)}`)
  process.exit(1)
})
