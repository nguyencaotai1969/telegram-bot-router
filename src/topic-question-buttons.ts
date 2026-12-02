import type { ClaudeLiveSession } from './claude-runner'
import { oneLine, type Question, type QuestionEvent } from './claude-stream-events'
import { splitForTelegram } from './reply-text-chunks'
import type { BotApi, InlineButton } from './telegram-api'
import { errorText, type TopicContext } from './topic-run'

/**
 * Claude's AskUserQuestion in a topic, as in VS Code: Claude waits mid-turn while its questions are
 * shown one after the other, each as a panel of buttons. `ask:<n>` picks option n; on a multi-select
 * question `ask:t<n>` ticks or unticks it and `ask:send` sends the ticked ones. A message typed while
 * a panel shows is the answer in the user's own words. Once the last question is answered, Claude goes on.
 */
const PREFIX = 'ask:'
const LABEL_CHARS = 60
const CLOSED = '⌛ Câu hỏi này đã được trả lời hoặc đã cũ.'

/** The process that asked: it takes the answers, while it still runs. */
export type Asker = Pick<ClaudeLiveSession, 'alive' | 'answerQuestion'>

interface Asking {
  key: string
  chatId: number
  threadId?: number
  event: QuestionEvent
  claude: Asker
  /** The question shown now. */
  index: number
  answers: Record<string, string>
  ticked: Set<number>
  /** The panel of the question shown now, once it is out: until then nothing typed is taken as its answer. */
  messageId?: number
}

/** Per topic: the questions Claude waits on (it can only wait on one call at a time). */
const asking = new Map<string, Asking>()

/** Claude (`claude`) asks in the topic. Returns the send of the first panel, for the caller to run after the topic's earlier posts. */
export function askInTopic(api: BotApi, place: Omit<TopicContext, 'messageId'>, event: QuestionEvent, claude: Asker): () => Promise<void> {
  const ask: Asking = { key: place.key, chatId: place.chatId, threadId: place.threadId, event, claude, index: 0, answers: {}, ticked: new Set() }
  asking.set(place.key, ask)
  return () => showQuestion(api, ask)
}

/** Claude stopped (turn over, /stop, crash): its questions are no longer waited on. */
export function dropQuestions(api: BotApi, key: string): void {
  const ask = asking.get(key)
  if (!ask) return
  asking.delete(key)
  if (ask.messageId) closePanel(api, ask, ask.messageId)
}

/** A message typed while a question shows: the answer in the user's own words. False: no question waits. */
export function answerByText(api: BotApi, key: string, text: string): boolean {
  const ask = waiting(key)
  if (!ask?.messageId || !text) return false
  void record(api, ask, text)
  return true
}

/** A press on a question panel. False: not ours. */
export async function onQuestionButton(
  api: BotApi,
  panel: TopicContext & { messageId: number },
  data: string,
  queryId: string,
): Promise<boolean> {
  if (!data.startsWith(PREFIX)) return false
  const toast = async (text?: string) => {
    await api.answerCallback(queryId, text).catch(() => {})
    return true
  }
  const ask = waiting(panel.key)
  const question = ask?.event.questions[ask.index]
  if (!ask || !question || ask.messageId !== panel.messageId) return toast(CLOSED)
  const action = data.slice(PREFIX.length)
  if (action.startsWith('t')) {
    const n = Number(action.slice(1))
    if (!question.multiSelect || !question.options[n - 1]) return toast('⛔ Nút không hợp lệ.')
    if (!ask.ticked.delete(n)) ask.ticked.add(n)
    const redrawn = questionPanel(ask)
    await Promise.all([api.editText(ask.chatId, panel.messageId, redrawn.text, redrawn.buttons).catch(() => {}), toast()])
    return true
  }
  const picks = action === 'send' ? [...ask.ticked].sort((a, b) => a - b) : [Number(action)]
  const labels = picks.flatMap(n => question.options[n - 1]?.label ?? [])
  if (labels.length === 0) return toast(action === 'send' ? 'Chưa đánh dấu mục nào.' : '⛔ Nút không hợp lệ.')
  await Promise.all([record(api, ask, labels.join(', ')), toast()])
  return true
}

/** The topic's questions, if the process that asked can still take the answer (not killed by /stop or the time limit). */
function waiting(key: string): Asking | undefined {
  const ask = asking.get(key)
  return ask?.claude.alive ? ask : undefined
}

/** Notes the answer to the question shown now, then shows the next one or hands all answers to Claude. Never throws. */
async function record(api: BotApi, ask: Asking, answer: string): Promise<void> {
  const question = ask.event.questions[ask.index]
  if (!question) return
  ask.answers[question.question] = answer
  ask.index++
  ask.ticked = new Set()
  const closing = ask.messageId
  ask.messageId = undefined // synchronously: a double tap finds the panel closed
  const done = ask.index >= ask.event.questions.length
  if (done) {
    asking.delete(ask.key)
    ask.claude.answerQuestion(ask.event, ask.answers)
  }
  try {
    if (closing) await api.editText(ask.chatId, closing, `❓ ${question.question}\n✅ ${answer}`).catch(() => {})
    if (!done) await showQuestion(api, ask)
  } catch (err) {
    console.error(`Gửi câu hỏi của Claude lỗi: ${errorText(err)}`)
  }
}

async function showQuestion(api: BotApi, ask: Asking): Promise<void> {
  if (asking.get(ask.key) !== ask) return // dropped before its panel went out
  const panel = questionPanel(ask)
  const sent = await api.sendText(ask.chatId, panel.text, { threadId: ask.threadId, buttons: panel.buttons })
  if (asking.get(ask.key) === ask) ask.messageId = sent.message_id
  else closePanel(api, ask, sent.message_id) // dropped while it was on its way
}

function closePanel(api: BotApi, ask: Asking, messageId: number): void {
  const question = ask.event.questions[ask.index]?.question ?? ''
  void api.editText(ask.chatId, messageId, `❓ ${question}\n⏹️ Claude đã dừng, câu hỏi này bỏ qua.`).catch(() => {})
}

function questionPanel(ask: Asking): { text: string; buttons: InlineButton[][] } {
  const question = ask.event.questions[ask.index] as Question
  const count = ask.event.questions.length > 1 ? ` (${ask.index + 1}/${ask.event.questions.length})` : ''
  const how = question.multiSelect ? 'Bấm để đánh dấu (chọn được nhiều) rồi bấm Gửi' : 'Bấm để chọn'
  const lines = [
    `❓ ${question.header ? `[${question.header}] ` : ''}${question.question}${count}`,
    ...question.options.map((o, i) => `${i + 1}. ${o.label}${o.description ? ` — ${o.description}` : ''}`),
  ]
  const hint = `👆 ${how}, hoặc nhắn câu trả lời của bạn.`
  const buttons = question.options.map((o, i) => {
    const mark = question.multiSelect ? `${ask.ticked.has(i + 1) ? '✅' : '⬜'} ` : ''
    return [{ text: oneLine(`${mark}${i + 1}. ${o.label}`, LABEL_CHARS), data: `${PREFIX}${question.multiSelect ? 't' : ''}${i + 1}` }]
  })
  return {
    // A very long question is cut to one message: the buttons still carry every option.
    text: `${splitForTelegram(lines.join('\n'), 3800)[0] ?? ''}\n${hint}`,
    buttons: question.multiSelect ? [...buttons, [{ text: '📨 Gửi', data: `${PREFIX}send` }]] : buttons,
  }
}
