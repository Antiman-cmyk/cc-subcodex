import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register } from 'claude-code'

import { LIVE_CHARS, TYPE } from './config'

// The output of Codex's commands while they run, drawn under each running
// command row (Bash or PowerShell) of a Codex agent; the row's result shows
// the whole output once the command ends. And the tokens of Codex's latest
// request, beside its agent's row in the agent list.

/** The latest output of each running mirrored command, by its row's tool_use_id. */
const live = atom({ plugin: 'subcodex', key: 'live' } as const, {})

/** The tokens of each Codex agent's latest request to its model, by agent id. */
const tokens = atom({ plugin: 'subcodex', key: 'tokens' } as const, {})

/** How many of a command's last lines are drawn. */
const DRAWN_LINES = 5

/** Adds a piece of a running command's output. */
export async function addOutput($: EngineInterface, toolUseId: string, text: string): Promise<void> {
  await update($, live, now => ({ ...now, [toolUseId]: `${now[toolUseId] ?? ''}${text}`.slice(-LIVE_CHARS) }))
}

/** Drops the output kept for rows whose tool_use_id starts with `prefix`: one row, or all of an agent's. */
export async function dropOutput($: EngineInterface, prefix: string): Promise<void> {
  await update($, live, now =>
    Object.keys(now).some(id => id.startsWith(prefix))
      ? Object.fromEntries(Object.entries(now).filter(([id]) => !id.startsWith(prefix)))
      : now,
  )
}

/** Keeps the tokens of a Codex agent's latest request. */
export async function setTokens($: EngineInterface, agentId: string, count: number): Promise<void> {
  await update($, tokens, now => (now[agentId] === count ? now : { ...now, [agentId]: count }))
}

/** A token count as the agent list words it. */
export function tokensText(count: number): string {
  return count < 1000 ? `${count} tokens` : `${(count / 1000).toFixed(1)}k tokens`
}

/** The last lines of a command's output, without terminal control codes. */
export function lastLines(text: string): string[] {
  return text
    .replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, '')
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map(line => line.replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, '').trimEnd())
    .filter(line => line !== '')
    .slice(-DRAWN_LINES)
}

export function registerLive(on: Parameters<Register>[0]): void {
  // A Codex agent's row in the agent list: the tokens of Codex's latest request after its words.
  on('ui.render', { component: 'AgentRow', props: { type: TYPE } }, async ($, e, next) => {
    const count = (await read($, tokens))[e.props.id]
    return count === undefined ? next(e) : next({ ...e, props: { ...e.props, label: `${e.props.label} · ${tokensText(count)}` } })
  })
  on('ui.render', { component: 'ToolUse' }, async ($, e, next) => {
    if ((e.props.tool !== 'Bash' && e.props.tool !== 'PowerShell') || !e.props.isRunning) return next(e)
    const output = (await read($, live))[e.props.tool_use_id]
    const lines = output === undefined ? [] : lastLines(output)
    if (lines.length === 0) return next(e)
    const { Box, Text } = $.ui.resolve(e)
    return (
      <Box flexDirection="column">
        {await next(e)}
        <Text dimColor wrap="truncate-end">
          {lines.join('\n')}
        </Text>
      </Box>
    )
  })
}
