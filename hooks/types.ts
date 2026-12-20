import type { Child } from 'claude-code'

/** One thing Codex did, in order. */
export type Ev =
  // `id` names the message a piece of streamed text belongs to. `isAside`
  // marks a line the mod writes about what Codex did (it started a sub-agent,
  // it compacted its context): shown, but not Codex's own words. `isClosing`
  // marks the message Codex itself calls its final answer, apart from what it
  // says along the way. `once` is the key of a line shown once per server (a
  // warning every thread of it gives).
  | { t: 'text'; text: string; id?: string; isAside?: boolean; isClosing?: boolean; once?: string }
  | { t: 'thinking'; text: string; id?: string }
  // A command line, whole, as Codex ran it; `description` is what Codex
  // made of it (`Read notes.txt`), where it could tell.
  | { t: 'cmd'; id: string; command: string; description?: string }
  // A file Codex changed in place (`update`, a unified diff) or made (`add`).
  | { t: 'edit'; id: string; path: string; kind: 'update' | 'add'; diff: string }
  | { t: 'cmd_done'; id: string; output: string; exitCode: number | null }
  // A piece of a running command's output.
  | { t: 'cmd_output'; id: string; text: string }
  // Codex asks something of the Claude session: a tool it has connected, or
  // a message to the agent's caller. `rpc` is the request to answer; a message
  // Codex sent without a request has none.
  | { t: 'ctool'; rpc?: number | string; name: string; args: Record<string, unknown> }
  // Codex compacted its own context, which had reached so many tokens.
  | { t: 'compacted'; tokens?: number }
  // Codex's model began a response (its reasoning started): Codex is no
  // longer waiting on the tool calls before it. Not shown.
  | { t: 'responding' }
  // Codex's latest request to its model: the tokens its context held, and what it used.
  | { t: 'usage'; tokens: number; used: Tokens }
  // How much of the person's Codex usage limits is used. Counted, not shown.
  | { t: 'limits'; limits: Limit[] }
  | { t: 'done' }

/** One usage limit of the person's Codex account: a window of time, and how much of it is used. */
export type Limit = {
  /** The limit's own name where it is not the account's general one. */
  name: string | undefined
  /** How long the window is, in minutes, and when it starts over (seconds since 1970). */
  minutes: number | undefined
  resetsAt: number | undefined
  /** How much is used, in percent. */
  used: number
}

/** One Codex turn in flight, as the agent's transcript shows it. */
export type Run = {
  /**
   * The next event. `isCuttable`: a read cut short with the reader's hook
   * rejects, and the run goes on; otherwise it ends the run.
   */
  pull: (isCuttable?: boolean) => Promise<Ev>
  /** Adds an event of the turn's, for the next pull. */
  push: (ev: Ev) => Promise<void>
  /** True once the turn's end is pushed, or the server has ended. */
  isOver: () => boolean
  /** Ends the run where its turn will say no more. */
  end: () => void
  /** Events a `tool.call` hook read past while it waited for its command. */
  buffered: Ev[]
  /** tool_use_id of a mirrored command row -> the Codex item it mirrors. */
  tools: Map<string, string>
  /** Codex item -> command line, of commands whose row ended while they ran: their end is a row of its own. */
  background: Map<string, string>
  /** tool_use_id of a mirrored Edit or Write call -> the edit it shows. */
  edits: Map<string, Extract<Ev, { t: 'edit' }>>
  /** tool_use_id of a row made for something Codex asked of the session -> what it asked. */
  calls: Map<string, Extract<Ev, { t: 'ctool' }>>
  /** Answers something Codex asked (`rpc`); nothing where it asked nothing. */
  reply: (rpc: number | string | undefined, result: Record<string, unknown>) => Promise<void>
  /**
   * What the thread has said so far, across the turn's steps: its final
   * answer (`closing`), and its latest message (`last`, with `lastOwn` the
   * message's id); `lastText` is the id of the latest text in the transcript.
   */
  said: { closing: string; last: string; lastOwn: string | undefined; lastText: string | undefined }
}

/** One of Codex's own sub-agents, by the thread it runs in: the name shown (its path below Codex's own) and whether it runs. */
export type Sub = { name: string; isRunning: boolean }

/** The tokens a request of Codex's used: its input, with the parts read from and written to the cache, and its output. */
export type Tokens = { input: number; cached: number; cacheWrite: number; output: number }

/** Which Codex model, reasoning effort and service tier a run uses; absent: Codex's own. */
export type Settings = { model: string | undefined; effort: string | undefined; serviceTier?: string }

/** One message of app-server's JSON-RPC, either way. */
export type Rpc = {
  id?: number | string
  method?: string
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  params?: Record<string, any>
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  result?: Record<string, any>
  error?: { code?: number; message?: string }
}

/** A running app-server, held open by the engine on its stdin and output. */
export type Conn = {
  /** The person's home directory. */
  home: string
  /** The server's child, once it has started. */
  child: Child | undefined
  /** The next piece of the server's output; `done` once it has ended. */
  next: () => Promise<{ done?: boolean; value?: { stream: string; text: string } }>
  /** The file that names the server's process while it runs. */
  pidFile: string
  /** Output read so far that ends mid-line. */
  partial: string
  /** Messages read before there was anything to take them, in order. */
  held: Rpc[]
  /** The read of the server's output in flight, which every reader waits for. */
  reading: Promise<boolean> | undefined
  /** Requests waiting for their response, by id. */
  waiting: Map<number | string, (response: Rpc) => void>
  /** What takes the server's messages: the route of the agent's Codex turn in flight or last, once its thread is open. */
  route: ((message: Rpc) => Promise<void>) | undefined
  /** The keys of the lines already shown once (`Ev` `once`). */
  shownOnce: Set<string>
  nextId: number
  /** The thread this server has loaded, and its turn in flight. */
  threadId: string | undefined
  turnId: string | undefined
  /** The thread's workspace roots: Codex's own as it opened the thread (`base`), and those it has now (`now`). */
  roots: { base: string[]; now: string[] } | undefined
  /** How many tokens Codex's own context held at its last request, as it reports. */
  contextTokens: number | undefined
  /** The usage limits this server has already said are nearly used up. */
  warned: Set<string>
  /** Messages passed on to Codex's turn, by request id, until Codex takes them. */
  steers: Map<number, string>
  /** False when the server never answered its greeting. */
  isUp: boolean
  /** False when the server could not be logged in. */
  isLoggedIn: boolean
  /** What Codex said when it refused the login. */
  loginError: string | undefined
  /** True when the agent was stopped while the server was starting. */
  isStopped: boolean
  hasEnded: boolean
  /** The last message written to the server, or being written. */
  sending: Promise<void>
  /** Codex's own sub-agents, by thread. */
  subs: Map<string, Sub>
}

/** One Codex agent of this session. */
export type Agent = {
  settings: Settings
  /** The permission mode the agent runs under: its parent's at the spawn, or at the message that last resumed it. */
  mode: string | undefined
  /** Where the agent works, when its call said. */
  cwd: string | undefined
  /** The agent that delegated the task, when it was not the main one. */
  caller: string | undefined
  /**
   * The task as the spawn gave it, for an agent whose conversation the mod
   * cannot read (a workflow's).
   */
  task: string
  /** The Codex turn in flight, if one is. */
  run: Run | undefined
  /**
   * What the next step does after a Codex turn has ended: `echo` repeats
   * Codex's closing message alone, as the agent's result; `deliver` makes the
   * native closing call; `delivered` means that call did not end the turn.
   */
  closing: 'echo' | 'deliver' | 'delivered' | undefined
  /**
   * Why the next step starts another Codex turn in the same agent turn:
   * messages sent as the last one ended, which Codex has not taken in
   * (`late`), a reminder to submit the workflow result (`remind`), or a
   * SubagentStop hook that kept the agent from ending (`hook`, `hookOutput`).
   */
  carryOn: 'late' | 'remind' | 'hook' | undefined
  /** The output of the SubagentStop hook that last kept the agent from ending. */
  hookOutput: string
  /** The agent turn (`turnId`) the mod last worked in. */
  turnId: string | undefined
  /** True once Codex has been reminded, in this agent turn, to submit the workflow result. */
  isReminded: boolean
  /** True once this agent turn's workflow result has been accepted. */
  hasResult: boolean
  /** Codex turns begun. */
  turns: number
  /** Codex's thread, which a later turn resumes. */
  threadId: string | undefined
  /** The directories the mod added to the workspace roots of Codex's thread, beyond Codex's own. */
  roots: string[]
  /** The app-server this agent's Codex turns run under, while one is up. */
  conn: Conn | undefined
  /** Usage limits reported during this turn, for /subcodex. */
  limits: Map<string, Limit>
  /** Tokens of Codex's requests, its sub-agents' too, that no row has reported yet. */
  spent: Tokens[]
  /** What Codex said to close the turn just ended; empty if nothing. */
  turnReport: string
  /**
   * Messages Codex has not taken in, oldest first: given to a turn it has not
   * begun on, passed into its turn and not yet confirmed, or sent while no
   * Codex turn ran. Kept in the agent's record until Codex takes them.
   */
  unsent: string[]
  /** The messages the latest Codex turn was given. */
  given: string[]
  /** Messages `session.receive` brought in the agent's turn, until their row in its transcript comes. */
  received: string[]
  /** True for an agent started by a workflow's script. */
  isWorkflow: boolean
  /** Whether this workflow's native tool schema has been read. */
  isPrepared: boolean
  outputSchema: Record<string, unknown> | undefined
  /** A message or structured result waiting for native delivery. */
  relay: Relay | undefined
}

/** A pending message or workflow result, submitted to its native tool once. */
export type Relay = {
  rpc: number | string | undefined
  tool: 'SendMessage' | 'StructuredOutput'
  input: Record<string, unknown>
  answer: (isLetThrough: boolean, why: string) => Record<string, unknown>
  isWritten: boolean
  /** The output of a SubagentStop hook that kept the agent from ending as the tool ran: the call was not let through. */
  hookOutput?: string
}

/** Where Codex is, and what its own setup says. */
export type Codex = {
  bin: string
  /** The person's home directory. */
  home: string
  /** The model and effort their Codex config sets, the models it lists, and those of them that offer persistent effort. */
  defaults: Settings
  models: string[]
  persistentModels: string[]
  /** Whether their Codex config says when Codex asks before it acts. */
  hasApprovalPolicy: boolean
  /** Whether the program the mod runs its own work in could not start (`HOST_MISSING`). */
  isHostMissing: boolean
}
