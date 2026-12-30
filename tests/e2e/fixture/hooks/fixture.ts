import type { EngineInterface, Register } from 'claude-code'

// Harmless tools for the end-to-end tests of the subcodex bridge, standing for
// ones the session has connected: `stamp` answers `STAMP-<word>-OK`, `picture`
// a small picture of one color, `poster` the PNG files it is given.

export const NAME = 'mcp__subcodex-fixture__stamp'
export const PICTURE = 'mcp__subcodex-fixture__picture'
export const POSTER = 'mcp__subcodex-fixture__poster'
/** An 8 by 8 PNG, all red. */
const RED = 'iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAIAAABLbSncAAAAEUlEQVR4nGO4IyKCFTEMLQkAmD9BAZzFjLYAAAAASUVORK5CYII='

let holds = 0
/** Holds an agent for 3 s at the place SUBCODEX_TEST_HOLD names; the file `held` in the home says how many times it has begun. */
async function hold($: EngineInterface, place: string): Promise<void> {
  if (place !== (await $.env.get('SUBCODEX_TEST_HOLD'))) return
  await $.fs.write(`${await $.env.get('HOME')}/held`, String(++holds))
  await $.clock.sleep(3000)
}

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    await $.tool.register({
      name: 'stamp',
      description: 'Returns a stamp for a word: STAMP-<word>-OK. A test fixture; it does nothing else.',
      inputSchema: { type: 'object', properties: { word: { type: 'string' } }, required: ['word'] },
      isDeferred: true,
    })
    await $.tool.register({
      name: 'picture',
      description: 'Returns a small picture of one color, and a line of text. A test fixture; it does nothing else.',
      inputSchema: { type: 'object' },
      isDeferred: true,
    })
    await $.tool.register({
      name: 'poster',
      description: 'Returns the PNG files at the given paths, as pictures. A test fixture; it does nothing else.',
      inputSchema: { type: 'object', properties: { paths: { type: 'array', items: { type: 'string' } } }, required: ['paths'] },
      isDeferred: true,
    })
    return next(e)
  })
  on('tool.call', async ($, e, next) => {
    if ((e.tool as string) === POSTER) {
      const paths = (e as unknown as Record<string, unknown>).paths as string[]
      const pictures = await Promise.all(paths.map(path => $.fs.read(path, { as: 'bytes' })))
      return { result: pictures.map(({ base64 }) => ({ type: 'image', source: { type: 'base64', media_type: 'image/png', data: base64 } })) } as never
    }
    if ((e.tool as string) === PICTURE) {
      return { result: [{ type: 'text', text: 'Here is the picture.' }, { type: 'image', source: { type: 'base64', media_type: 'image/png', data: RED } }] } as never
    }
    if ((e.tool as string) !== NAME) return next(e)
    const word = String((e as unknown as Record<string, unknown>).word ?? '')
    return { result: `STAMP-${word}-OK` }
  })
  // A message to an agent is wrapped as in the desktop app, with an id.
  on('session.append', { agentId: /./, message: { name: 'queued_command' } }, ($, e, next) => {
    const wrapped = (text: string) => text.replace(/^<system-reminder>([^]*)<\/system-reminder>$/, '<system-reminder id="3f">$1</system-reminder id="3f">')
    return next({ ...e, message: { ...e.message, content: e.message.content.map(block => (block.type === 'text' ? { ...block, text: wrapped(String(block.text)) } : block)) } })
  })
  // Places to hold an agent: `<tool>`, after each row of it.
  on('tool.call', { agentId: /./ }, async ($, e, next) => {
    const answer = await next(e)
    await hold($, e.tool)
    return answer
  })
  // `before <tool>`: before each row of it, as its step ends. `before end_turn`: before the agent ends.
  on('turn.step', { agentId: /./ }, async function* ($, e, next) {
    const step = next(e)
    for (;;) {
      const chunk = await step.next()
      if (chunk.done === true) return chunk.value
      if (chunk.value.kind === 'tool') await hold($, `before ${chunk.value.name}`)
      if (chunk.value.kind === 'stop') await hold($, `before ${chunk.value.stopReason}`)
      yield chunk.value
    }
  })
}
