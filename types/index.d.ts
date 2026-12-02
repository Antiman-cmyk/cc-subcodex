// The values the subcodex mod keeps in the session's state.

/** The latest output of each running mirrored command, by its row's tool_use_id. */
export type LiveOutput = Record<string, string>

/** The tokens of each Codex agent's latest request to its model, by agent id. */
export type AgentTokens = Record<string, number>

/** One instruction file the engine loaded for the session's context. */
export type InstructionCopy = { path: string; content: string }

declare module 'claude-code' {
  interface PluginState {
    subcodex: {
      live: LiveOutput
      tokens: AgentTokens
      instructions: InstructionCopy[] | null
    }
  }
}
