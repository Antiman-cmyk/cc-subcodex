import { expect, test } from 'claude-code/testing'

import { register } from '../../hooks/register'

// What the engine hands the mod of Claude's own work: as little as can be.

test("the main conversation and Claude's other agents are left to the engine", () => {
  const heard: { event: string; only: Record<string, unknown> | undefined }[] = []
  register(((event: string, only: unknown) => {
    heard.push({ event, only: typeof only === 'function' ? undefined : (only as Record<string, unknown>) })
    return { catch: () => undefined }
  }) as never, {} as never)
  // The start, the instruction files, and a message whose receiver may be a Codex agent.
  expect(heard.filter(({ only }) => only === undefined).map(({ event }) => event)).toEqual(['session.start', 'prompt.context', 'session.send'])
  // The engine passes over a tool that is not named; a pattern it has the mod look at for every call.
  const calls = heard.filter(({ event }) => event === 'tool.call').map(({ only }) => ({ tools: [only?.tool].flat(), ofAgents: only?.agentId !== undefined }))
  expect(calls.flatMap(({ tools }) => tools).filter(tool => typeof tool !== 'string')).toEqual([])
  // Of the tools the main conversation has too, an agent's calls alone.
  expect(calls.filter(({ tools, ofAgents }) => !ofAgents && !String(tools).startsWith('mcp__subcodex__'))).toEqual([])
})
