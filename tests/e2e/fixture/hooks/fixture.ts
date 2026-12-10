import type { Register } from 'claude-code'

// Harmless tools for the end-to-end tests of the subcodex bridge, standing for
// ones the session has connected: `stamp` answers `STAMP-<word>-OK`, `picture`
// a small picture of one color, `poster` the PNG file it is given.

export const NAME = 'mcp__subcodex-fixture__stamp'
export const PICTURE = 'mcp__subcodex-fixture__picture'
export const POSTER = 'mcp__subcodex-fixture__poster'
/** An 8 by 8 PNG, all red. */
const RED = 'iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAIAAABLbSncAAAAEUlEQVR4nGO4IyKCFTEMLQkAmD9BAZzFjLYAAAAASUVORK5CYII='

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
      description: 'Returns the PNG file at a path, as a picture. A test fixture; it does nothing else.',
      inputSchema: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
      isDeferred: true,
    })
    return next(e)
  })
  on('tool.call', async ($, e, next) => {
    if ((e.tool as string) === POSTER) {
      const { base64 } = await $.fs.read(String((e as unknown as Record<string, unknown>).path ?? ''), { as: 'bytes' })
      return { result: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: base64 } }] } as never
    }
    if ((e.tool as string) === PICTURE) {
      return { result: [{ type: 'text', text: 'Here is the picture.' }, { type: 'image', source: { type: 'base64', media_type: 'image/png', data: RED } }] } as never
    }
    if ((e.tool as string) !== NAME) return next(e)
    const word = String((e as unknown as Record<string, unknown>).word ?? '')
    return { result: `STAMP-${word}-OK` }
  })
}
