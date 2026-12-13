import { expect, test } from 'claude-code/testing'

// A checkpoint's rows in a Codex agent's transcript.

const ID = 'toolu_subcodex_abc123_turn0001_checkpoint'
const CHECKPOINT = 'mcp__subcodex__checkpoint'

test('a checkpoint and its result are drawn as nothing, on every surface', async ($, on) => {
  // Stands for the engine, drawing the row itself.
  on('ui.render', ($, e) => $.ui.resolve(e).Text({ children: 'the row' }))
  for (const surface of ['terminal', 'desktop', 'vscode', 'mobile'] as const) {
    const use = await $.ui.mount({
      plugin: 'subcodex',
      component: 'ToolUse',
      requestId: ID,
      surface,
      props: { tool_use_id: ID, tool: CHECKPOINT, input: { turn: 1 }, isRunning: false, isErrored: false, isInterrupted: false },
    })
    expect(await use.find({ type: 'Text' })).toBe(undefined)
    await use.unmount()
    const result = await $.ui.mount({
      plugin: 'subcodex',
      component: 'ToolResult',
      requestId: ID,
      surface,
      props: { tool_use_id: ID, tool: CHECKPOINT, output: 'Codex protocol checkpoint.', isErrored: false },
    })
    expect(await result.find({ type: 'Text' })).toBe(undefined)
    await result.unmount()
  }
})

test('a checkpoint that failed or was cut is drawn as the engine draws it', async ($, on) => {
  on('ui.render', ($, e) => $.ui.resolve(e).Text({ children: 'the row' }))
  const rows = [
    { component: 'ToolUse', props: { tool_use_id: ID, tool: CHECKPOINT, input: {}, isRunning: false, isErrored: true, isInterrupted: false } },
    { component: 'ToolUse', props: { tool_use_id: ID, tool: CHECKPOINT, input: {}, isRunning: false, isErrored: false, isInterrupted: true } },
    { component: 'ToolResult', props: { tool_use_id: ID, tool: CHECKPOINT, output: 'Interrupted', isErrored: true } },
  ] as const
  for (const row of rows) {
    const ui = await $.ui.mount({ plugin: 'subcodex', requestId: ID, surface: 'desktop', ...row })
    expect((await ui.find({ type: 'Text' }))?.text).toBe('the row')
    await ui.unmount()
  }
})

test("another tool's row is drawn as the engine draws it", async ($, on) => {
  on('ui.render', ($, e) => $.ui.resolve(e).Text({ children: 'the row' }))
  const ui = await $.ui.mount({
    plugin: 'subcodex',
    component: 'ToolResult',
    requestId: ID,
    surface: 'desktop',
    props: { tool_use_id: ID, tool: 'mcp__subcodex__claude_tool', output: 'done', isErrored: false },
  })
  expect((await ui.find({ type: 'Text' }))?.text).toBe('the row')
  await ui.unmount()
})
