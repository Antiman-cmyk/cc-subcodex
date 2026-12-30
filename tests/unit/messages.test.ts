import type { EngineInterface } from 'claude-code'
import { describe, expect, test } from 'claude-code/testing'

import { agentOf, merged, newAgent, recordPath, remember, rowText, saidTo, untaken } from '../../hooks/agents'
import { unsentMessage } from '../../hooks/steps'

// The test runner's own timer, which the Mod API types do not declare.
declare const setTimeout: (callback: (...args: unknown[]) => void, ms: number) => unknown

// What an agent has been told, and which of it is new since its last reply.

const agentWith = (turns: number) => ({
  ...newAgent({ model: undefined, effort: undefined }, 'default', undefined),
  turns,
})
const sessionOf = (rows: unknown) => ({ session: { messages: async () => rows } }) as unknown as EngineInterface

describe('what the agent has been told', () => {
  test("a message row's text is what the agent reads, without the engine's reminder wrapper", () => {
    // As the engine stored the person's message to a running agent (2.1.345).
    const said =
      'The user sent a new message while you were working:\nHow long now?\n\nAddress the message above as you continue this turn.'
    expect(rowText([{ type: 'text', text: `<system-reminder>\n${said}\n</system-reminder>` }])).toBe(said)
    expect(rowText([{ type: 'text', text: `<system-reminder id="3f">\n${said}\n</system-reminder id="3f">` }])).toBe(said)
    expect(rowText([{ type: 'text', text: said }, { type: 'image' }])).toBe(said)
  })

  test('its task and each later message, without what the host adds', async () => {
    const rows = [
      { role: 'user', text: 'Fix the bug.', toolUses: [] },
      { role: 'assistant', text: '', toolUses: [{ name: 'Bash' }] },
      { role: 'user', text: '', toolUses: [], toolResults: [{ tool_use_id: 'x', text: 'ok', isError: false }] },
      { role: 'assistant', text: 'Fixed.', toolUses: [] },
      { role: 'user', text: '<system-reminder>context</system-reminder>', toolUses: [] },
      { role: 'user', text: 'Now add a test.', toolUses: [] },
      { role: 'user', text: 'And run it.', toolUses: [] },
    ]
    expect(await saidTo(sessionOf(rows), 'a')).toEqual(['Fix the bug.', 'Now add a test.', 'And run it.'])
  })

  test('nothing where the conversation cannot be read', async () => {
    expect(await saidTo(sessionOf({ deny: 'not readable' }), 'a')).toEqual([])
  })
})

describe('messages merged for a Codex turn', () => {
  test('keeps the order and drops a message already there', () => {
    expect(merged(['Fix the bug.', 'Add a test.'], ['Add a test. ', 'Run it.', 'Run it.'])).toEqual([
      'Fix the bug.',
      'Add a test.',
      'Run it.',
    ])
  })
})

describe('messages Codex has not taken in', () => {
  test("are those not among what Codex's latest turn was given", () => {
    const agent = { ...agentWith(1), unsent: ['Fix the bug.', 'Also add a test.'], given: ['Fix the bug.'] }
    expect(untaken(agent)).toEqual(['Also add a test.'])
  })
})

/** A session that lists no agents, with the given files under the home directory `/h`. */
const filesOf = (files: Record<string, string>) =>
  ({
    plugin: { root: '/m' },
    agent: { list: async () => [] },
    env: { get: async (name: string) => (name === 'HOME' ? '/h' : undefined) },
    process: { run: async () => ({ stdout: '', stderr: '', code: 0 }) },
    fs: {
      exists: async (path: string) => path in files,
      read: async (path: string) => {
        if (!(path in files)) throw new Error('ENOENT')
        return files[path]
      },
    },
  }) as unknown as EngineInterface

describe('an agent the session does not list', () => {
  test('is a Codex agent where the mod keeps its record, restored with its thread and messages', async () => {
    const record = { threadId: 'thread-1', settings: { model: 'gpt-x', effort: 'low' }, mode: 'auto', unsent: ['Go on.'] }
    const $ = filesOf({ '/h/.claude/subcodex/agents/agent-1.json': JSON.stringify(record) })
    const agent = await agentOf($, 'agent-1')
    expect(agent?.threadId).toBe('thread-1')
    expect(agent?.unsent).toEqual(['Go on.'])
  })

  test('is not one where the mod keeps no record', async () => {
    expect(await agentOf(filesOf({}), 'someone-else')).toBe(undefined)
  })
})

describe("a message of Codex's that a reload of the mod came before", () => {
  const asks = { tool: 'mcp__subcodex__claude_tool', input: { name: 'message_parent', arguments: { message: 'Halfway there.' } } }
  const left = (...toolUses: unknown[]) => unsentMessage(sessionOf(toolUses.map(use => ({ role: 'assistant', text: '', toolUses: [use] }))), 'a', { ...agentWith(1), caller: 'parent' })

  test('is the one the transcript asks for last, and is sent to the caller', async () => {
    const message = { to: 'parent', summary: 'Message from Codex', message: 'Halfway there.' }
    expect(await left({ tool: 'Bash', input: {} }, asks)).toEqual(message)
    expect(await left(asks, { tool: 'mcp__subcodex__checkpoint', input: {} })).toEqual(message)
  })

  test('is none where it was sent, where something else came last, or where the transcript cannot be read', async () => {
    expect(await left(asks, { tool: 'SendMessage', input: {} })).toBeUndefined()
    expect(await left(asks, { tool: 'Bash', input: {} })).toBeUndefined()
    expect(await left({ tool: 'mcp__subcodex__claude_tool', input: { name: 'mcp__easel__chart', arguments: {} } })).toBeUndefined()
    expect(await unsentMessage(sessionOf({ deny: 'no such agent' }), 'a', agentWith(1))).toBeUndefined()
  })
})

describe("an agent's record", () => {
  test('is a file named by the agent id, which cannot leave the records folder', async () => {
    const $ = filesOf({})
    expect(await recordPath($, 'a1b2c3')).toBe('/h/.claude/subcodex/agents/a1b2c3.json')
    expect(await recordPath($, '../x')).toBe('/h/.claude/subcodex/agents/%2E%2E%2Fx.json')
  })

  test('is written one write at a time, the later state last', async () => {
    const steps: string[] = []
    let open = 0
    const $ = {
      ...filesOf({}),
      fs: {
        write: async (_path: string, text: string) => {
          open++
          steps.push(`${open}:${(JSON.parse(text) as { unsent: string[] }).unsent.length}`)
          await new Promise(resolve => setTimeout(resolve, 5))
          open--
        },
      },
    } as unknown as EngineInterface
    const agent = agentWith(1)
    agent.unsent = ['One.']
    const first = remember($, 'a1', agent)
    agent.unsent = ['One.', 'Two.']
    await Promise.all([first, remember($, 'a1', agent)])
    expect(steps).toEqual(['1:2', '1:2'])
  })
})
