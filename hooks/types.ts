import type { Child } from 'claude-code'

/** One thing Codex did, in order. */
export type Ev =
  // A whole message or line. `isAside` marks a line the mod writes about what
  // Codex did (it started a sub-agent, it compacted its context): shown, but
  // not Codex's own words. `isClosing` marks the message Codex itself calls its
  // final answer, apart from what it says along the way. `once` is the key of a
  // line shown once per server (a warning every thread of it gives, a usage
  // limit nearly used up).
  | { t: 'text'; text: string; isAside?: boolean; isClosing?: boolean; once?: string }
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
  // Codex's model began a response (its reasoning started): Codex is no
  // longer waiting on the tool calls before it. Not shown.
  | { t: 'responding' }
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
  /** The events no step has shown yet, in order; steps alone take them (`pull`). */
  events: Ev[]
  /** True once a step has asked for its first event. */
  hasBegun: boolean
  /** Takes the next event, reading the server on until there is one. */
  pull: () => Promise<Ev>
  /**
   * Reads the server on by one message, for a row that waits for its command;
   * false where the read was cut short with the row's hook.
   */
  readOn: () => Promise<boolean>
  /** Adds an event of the turn's. */
  push: (ev: Ev) => Promise<void>
  /**
   * What the agent's own hooks are to do as they next read the server. The
   * message that calls for it may be read by another agent's, and the engine
   * takes a call to be of the agent whose hook makes it.
   */
  errands: (() => Promise<void>)[]
  /** Says why the turn goes no further, and ends it. */
  fail: (text: string) => Promise<void>
  /** Ends the turn for its agent, which was stopped: it waits no longer, though the read in flight may be another agent's. */
  stop: () => void
  /** True once the turn's end has come, or the server's. */
  isOver: boolean
  /** True where the server ended because the agent was stopped, or the mod reloaded. */
  isCut: boolean
  /** tool_use_id of a row not answered yet -> what it shows. */
  rows: Map<string, Ev>
  /** Output of commands whose row is not answered yet, by Codex item. */
  early: Map<string, string>
  /** How many times Codex's model was heard in a response. */
  responses: number
  /** Aborted once a message to the agent is queued: its row ends, which is when the engine hands it over (`hear`). */
  mail: AbortController
  /** Codex item -> how its command ended, until the command's row shows it. */
  ends: Map<string, Extract<Ev, { t: 'cmd_done' }>>
  /** Codex item -> command line, of commands whose row ended while they ran: their end is a row of its own. */
  background: Map<string, string>
  /** Answers something Codex asked (`rpc`); nothing where it asked nothing. */
  reply: (rpc: number | string | undefined, result: Record<string, unknown>) => Promise<void>
  /** What the thread has said so far, across the turn's steps: its final answer (`closing`), and its latest message (`last`). */
  said: { closing: string; last: string }
}

/** A thread of the server's. */
export type Thread = {
  id: string
  /** Its turn in flight. */
  turnId: string | undefined
  /** How many tokens its context held at its last request, as Codex reports: the size a compaction starts from. */
  asked: number | undefined
}

/** One of Codex's own sub-agents: its thread, and what the agent that shows it (a child of the one that started it) shows. */
export type Sub = Thread & {
  /** Its path below Codex's own. */
  name: string
  /** The thread that started it: the agent of that thread is the one under which it is shown. */
  from: string
  settings: Settings
  /** Its turn in flight or last; undefined where no agent shows it. */
  run: Run | undefined
  /** Tokens of its requests that no row has reported yet. */
  spent: Tokens[]
}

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
  /** The server's child, once it has started. */
  child: Child | undefined
  /** The next piece of the server's output; undefined once it has ended. */
  next: () => Promise<string | undefined>
  /** The file that names the server's process while it runs. */
  pidFile: string
  /** Output read so far that ends mid-line. */
  partial: string
  /** Messages read before there was anything to take them, in order. */
  held: Rpc[]
  /** The message on its way to where it goes, and how many have been taken there. */
  taking: Promise<void> | undefined
  taken: number
  /** What has each reader that waits look again. */
  waiters: (() => void)[]
  /** Requests waiting for their response, by id. */
  waiting: Map<number | string, (response: Rpc) => void | Promise<void>>
  /** What takes the server's messages: the route of the agent's Codex turn in flight or last, once its thread is open. */
  route: ((message: Rpc) => Promise<void>) | undefined
  /** The keys of the lines already shown once (`Ev` `once`). */
  shownOnce: Set<string>
  nextId: number
  /** The agent's own thread, once it is open. */
  thread: Thread | undefined
  /** The thread's workspace roots: Codex's own as it opened the thread (`base`), and those it has now (`now`). */
  roots: { base: string[]; now: string[] } | undefined
  /** False when the server never answered its greeting. */
  isUp: boolean
  /** False when the server could not be logged in. */
  isLoggedIn: boolean
  /** What Codex said when it refused the login. */
  loginError: string | undefined
  /** True when the agent was stopped, or the mod reloaded, while the server was starting. */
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
  /** The Codex turn in flight, if one is. */
  run: Run | undefined
  /**
   * Why there is a next step after a Codex turn has ended: the native closing
   * call did not end the agent's turn (`delivered`); or another Codex turn is to
   * start, for messages sent as the last one ended, which Codex has not taken in
   * (`late`), or as a SubagentStop hook kept the agent from ending (`hook`,
   * `hookOutput`).
   */
  after: 'delivered' | 'late' | 'hook' | undefined
  /** The output of the SubagentStop hook that last kept the agent from ending. */
  hookOutput: string
  /** The agent turn under way (`turnId`); undefined between turns. */
  turnId: string | undefined
  /** Codex turns begun. */
  turns: number
  /** Codex's thread, which a later turn resumes. */
  threadId: string | undefined
  /** The directories the mod added to the workspace roots of Codex's thread, beyond Codex's own. */
  roots: string[]
  /** The app-server this agent's Codex turns run under, while one is up; a sub-agent's is that of the agent that started it. */
  conn: Conn | undefined
  /** The name of the sub-agent of Codex's own that the agent shows, for one that does: Codex alone gives it work. */
  subName: string | undefined
  /** That sub-agent, as the server it last ran on has it. */
  sub: Sub | undefined
  /** Usage limits reported during this turn, for /subcodex. */
  limits: Map<string, Limit>
  /** Tokens of Codex's requests that no row has reported yet. */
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
  /** A message of Codex's to the agent's caller, which the next step sends. */
  message: { to: string; summary: string; message: string } | undefined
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
