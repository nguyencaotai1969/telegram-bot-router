import { afterAll, describe, expect, test } from 'bun:test'
import { claudeArgs } from '../src/claude-runner'
import { parseStreamLine, startsTurn } from '../src/claude-stream-events'
import { waitFor } from './helpers/fake-telegram'
import { routerHarness as setup } from './helpers/router-harness'

const canUseTool = (tool_name: string, input: object) =>
  JSON.stringify({ type: 'control_request', request_id: 'r1', request: { subtype: 'can_use_tool', tool_name, input } })

describe('Claude asking the user (AskUserQuestion) in the stream', () => {
  test('an AskUserQuestion request becomes a question with its well-formed questions; another tool is a permission request', () => {
    // Arrange
    const questions = [
      { question: 'Màu nào?', header: 'Màu', multiSelect: false, options: [{ label: 'Đỏ', description: 'nóng' }, { label: '' }, { label: 'Xanh' }] },
      { question: 'Không có lựa chọn', options: [] },
    ]

    // Act
    const [asked] = parseStreamLine(canUseTool('AskUserQuestion', { questions }))
    const [other] = parseStreamLine(canUseTool('Bash', { command: 'ls' }))

    // Assert
    expect(asked).toEqual({
      kind: 'question',
      requestId: 'r1',
      input: { questions },
      questions: [{ question: 'Màu nào?', header: 'Màu', multiSelect: false, options: [{ label: 'Đỏ', description: 'nóng' }, { label: 'Xanh' }] }],
    })
    expect(other).toEqual({ kind: 'permission', requestId: 'r1', input: { command: 'ls' } })
    expect(asked && startsTurn(asked)).toBe(true) // a question with no turn open opens one: a panel and the time limit
  })

  test('Claude sends its permission requests to the router and is told to ask with AskUserQuestion', () => {
    // Arrange
    const args = claudeArgs({})

    // Act
    const promptTool = args[args.indexOf('--permission-prompt-tool') + 1]
    const note = args[args.indexOf('--append-system-prompt') + 1] ?? ''

    // Assert
    expect(promptTool).toBe('stdio')
    expect(args).toContain('--dangerously-skip-permissions')
    expect(note).toContain('AskUserQuestion')
  })
})

describe('a question Claude asks, answered in the topic while Claude waits', () => {
  const env = setup()
  afterAll(env.cleanUp)
  const panelsOf = (threadId: number) => env.api.log.filter(item => item.kind === 'send' && item.threadId === threadId && item.text.startsWith('❓'))
  const panelOf = (threadId: number, nth = 0) => waitFor(() => panelsOf(threadId)[nth])
  const lastEdit = (messageId: number) => env.api.log.filter(item => item.kind === 'edit' && item.messageId === messageId).at(-1)
  const at = (item: object | undefined) => env.api.log.indexOf(item as never)

  test('a tapped option goes back to Claude, which goes on in the same turn; the panel closes and a second tap does nothing', async () => {
    // Arrange
    const topic = await env.boundTopic()
    await topic.send('QUESTION pick a colour')
    const panel = await panelOf(topic.threadId)

    // Act
    await topic.press(panel.messageId, 'ask:2')
    const answer = await topic.answer('echo:QUESTION pick a colour')
    await topic.idle()
    await topic.press(panel.messageId, 'ask:1')

    // Assert
    expect(panel.text).toBe('❓ [Màu] Màu nào?\n1. Đỏ — nóng\n2. Xanh\n👆 Bấm để chọn, hoặc nhắn câu trả lời của bạn.')
    expect(panel.buttons).toEqual([['ask:1'], ['ask:2']])
    const intro = env.api.log.find(item => item.threadId === topic.threadId && item.text === 'Cần bạn chọn màu.')
    expect(intro).toBeDefined()
    expect(at(intro)).toBeLessThan(at(panel))
    expect(answer).toContain('answers:{"Màu nào?":"Xanh"}')
    expect(answer).toContain('turn:1')
    expect(lastEdit(panel.messageId)?.text).toBe('❓ Màu nào?\n✅ Xanh')
    expect(lastEdit(panel.messageId)?.buttons).toBeUndefined()
    expect(env.api.log.at(-1)?.text).toContain('đã được trả lời')
  })

  test('a message typed while Claude waits is the answer in the user own words, not a new message', async () => {
    // Arrange
    const topic = await env.boundTopic()
    await topic.send('QUESTION typed')
    const panel = await panelOf(topic.threadId)

    // Act
    await topic.send('tím nhạt')
    const answer = await topic.answer('echo:QUESTION typed')

    // Assert
    expect(answer).toContain('answers:{"Màu nào?":"tím nhạt"}')
    expect(answer).toContain('echo:QUESTION typed|')
    expect(lastEdit(panel.messageId)?.text).toBe('❓ Màu nào?\n✅ tím nhạt')
    expect(env.api.log.find(item => item.threadId === topic.threadId && item.text.startsWith('📨'))).toBeUndefined()
  })

  test('several questions come one after the other; a multi-select one is ticked, then sent; sending none is refused', async () => {
    // Arrange
    const topic = await env.boundTopic()
    await topic.send('QUESTION_MULTI setup')
    const first = await panelOf(topic.threadId)
    await topic.press(first.messageId, 'ask:1')
    const second = await panelOf(topic.threadId, 1)

    // Act
    await topic.press(second.messageId, 'ask:send')
    const refused = env.api.log.at(-1)
    await topic.press(second.messageId, 'ask:t1')
    await topic.press(second.messageId, 'ask:t3')
    const ticked = lastEdit(second.messageId)
    await topic.press(second.messageId, 'ask:send')
    const answer = await topic.answer('echo:QUESTION_MULTI setup')

    // Assert
    expect(first.text).toContain('(1/2)')
    expect(second.text).toContain('❓ [Kiểm tra] Bật gì? (2/2)')
    expect(second.buttons).toEqual([['ask:t1'], ['ask:t2'], ['ask:t3'], ['ask:send']])
    expect(refused?.text).toContain('Chưa đánh dấu')
    expect(ticked?.buttons).toEqual([['ask:t1'], ['ask:t2'], ['ask:t3'], ['ask:send']])
    expect(answer).toContain('answers:{"Màu nào?":"Đỏ","Bật gì?":"Lint, Build"}')
  })

  test('/stop while Claude waits closes the question: a later tap does nothing', async () => {
    // Arrange
    const topic = await env.boundTopic()
    await topic.send('QUESTION then stop')
    const panel = await panelOf(topic.threadId)

    // Act
    await topic.send('/stop')
    await waitFor(() => lastEdit(panel.messageId)?.text.includes('⏹️'))
    await topic.idle()
    await topic.press(panel.messageId, 'ask:1')

    // Assert
    expect(env.api.log.at(-1)?.text).toContain('đã được trả lời')
    expect(env.api.find('send', 'echo:QUESTION then stop')).toBeUndefined()
  })

  test('a message typed before the panel is out is a message to Claude, not the answer', async () => {
    // Arrange
    const topic = await env.boundTopic()
    env.api.sendDelay = text => (text.startsWith('❓ [Màu]') ? 600 : 0)
    await topic.send('QUESTION early')
    await waitFor(() => env.api.log.find(item => item.threadId === topic.threadId && item.text === 'Cần bạn chọn màu.'))

    // Act
    await topic.send('thêm ý')
    const panel = await panelOf(topic.threadId)
    env.api.sendDelay = () => 0
    await topic.press(panel.messageId, 'ask:1')
    const answer = await topic.answer('echo:QUESTION early')

    // Assert
    expect(answer).toContain('answers:{"Màu nào?":"Đỏ"}')
    expect(answer).toContain('echo:QUESTION early + thêm ý|')
  })

  test('/stop while the panel is on its way: the panel comes closed', async () => {
    // Arrange
    const topic = await env.boundTopic()
    env.api.sendDelay = text => (text.startsWith('❓ [Màu]') ? 600 : 0)
    await topic.send('QUESTION slow panel')
    await waitFor(() => env.api.log.find(item => item.threadId === topic.threadId && item.text === 'Cần bạn chọn màu.'))

    // Act
    await topic.send('/stop')
    const panel = await panelOf(topic.threadId)
    env.api.sendDelay = () => 0

    // Assert
    await waitFor(() => lastEdit(panel.messageId)?.text.includes('⏹️'))
  })

  test('a message typed right after /stop is a new message, not the answer to the dropped question', async () => {
    // Arrange
    const topic = await env.boundTopic()
    await topic.send('QUESTION then new work')
    await panelOf(topic.threadId)

    // Act
    await topic.send('/stop')
    await topic.send('việc mới')
    const answer = await topic.answer('echo:việc mới')

    // Assert
    expect(answer).toContain('answers:-')
  })

  test('another ask for permission (one Claude Code makes even with --dangerously-skip-permissions) is declined', async () => {
    // Arrange
    const topic = await env.boundTopic()

    // Act
    await topic.send('PERMISSION ls')
    const answer = await topic.answer('echo:PERMISSION ls')

    // Assert
    expect(answer).toContain('allowed:deny')
  })
})
