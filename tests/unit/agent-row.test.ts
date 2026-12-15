import { expect, test } from 'claude-code/testing'

import { tagOf } from '../../hooks/agents'

// An agent's row among the background tasks: a Codex agent's shows the Codex
// model and effort, and Fast, after the words the engine's row shows; a
// workflow's agent's does not.

const rowOf = (id: string, type: string) => ({
  plugin: 'subcodex',
  component: 'AgentRow' as const,
  requestId: id,
  surface: 'desktop' as const,
  props: {
    id,
    type,
    description: 'Fix the bug',
    label: 'Fix the bug',
    status: 'running' as const,
    kind: 'local_agent' as const,
    taskStatus: 'running' as const,
    startTime: 0,
    cwd: '/repo',
    tokenCount: 0,
    tokenSamples: [],
    hasRow: true,
    concurrent: 1,
    depth: 0,
    isBackgroundEnabled: true,
    rowIds: [id],
    isHidden: false,
  },
})

test('the tag names the model, the effort and Fast, those known alone', () => {
  expect(tagOf({ model: 'gpt-x', effort: 'high', serviceTier: 'priority' })).toBe('gpt-x · high · fast')
  expect(tagOf({ model: 'gpt-x', effort: undefined })).toBe('gpt-x')
  expect(tagOf({ model: undefined, effort: undefined })).toBe('')
})

test("a Codex agent's row shows its tag after the engine's words; another agent's is the engine's", async ($, on) => {
  // Stands for the engine, drawing the row's words.
  on('ui.render', { component: 'AgentRow' }, ($, e) => $.ui.resolve(e).Text({ children: e.props.label }))
  // Stands for the machine: a home directory, and in it the mod's record of the Codex agent.
  on('env.get', (_$, e) => ({ value: e.name === 'HOME' || e.name === 'USERPROFILE' ? '/home/u' : undefined }))
  const settings = { model: 'gpt-x', effort: 'high', serviceTier: 'priority' }
  let reads = 0
  on('fs.read', (_$, e) => {
    const id = /[\\/](agent-row-[a-z]+)\.json$/.exec(e.path)?.[1]
    if (id === 'agent-row-codex') reads++
    if (id === 'agent-row-codex') return { value: JSON.stringify({ settings }) }
    if (id === 'agent-row-workflow') return { value: JSON.stringify({ settings, isWorkflow: true }) }
    return { deny: 'not found' }
  })
  const codex = await $.ui.mount(rowOf('agent-row-codex', 'subcodex:codex'))
  expect((await codex.find({ type: 'Text' }))?.text).toBe('Fix the bug · gpt-x · high · fast')
  await codex.unmount()
  // Drawing does not restore the agent into memory, which only its own turn does: a second drawing reads the record again.
  const again = await $.ui.mount(rowOf('agent-row-codex', 'subcodex:codex'))
  expect((await again.find({ type: 'Text' }))?.text).toBe('Fix the bug · gpt-x · high · fast')
  await again.unmount()
  expect(reads).toBe(2)
  // A workflow's agent's row is the engine's.
  const workflow = await $.ui.mount(rowOf('agent-row-workflow', 'subcodex:codex'))
  expect((await workflow.find({ type: 'Text' }))?.text).toBe('Fix the bug')
  await workflow.unmount()
  const other = await $.ui.mount(rowOf('agent-row-other', 'general-purpose'))
  expect((await other.find({ type: 'Text' }))?.text).toBe('Fix the bug')
  await other.unmount()
})
