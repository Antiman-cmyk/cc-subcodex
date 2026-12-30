import type { EngineInterface } from 'claude-code'

import {
  CODEX_HOME,
  OWN_CODEX_HOME,
  PLUGIN,
  RUN_DIR,
  SHARED,
  WRITE_CHARS,
} from './config'
import { checkShared, jsonOf, loginOf, ownConfig, resolvedPath, sandboxChoice, skillRoots } from './codex-home'
import { hostCommand, isWindows } from './host'
import { trace } from './log'
import type { Conn, Rpc, Thread } from './types'

// Runs `codex app-server` and speaks its newline-delimited JSON-RPC: the
// engine holds the server open (`$.process.open`), and the mod writes each
// message to its stdin (`send`) and reads its output.

/** What the server is started with, after the Codex binary. */
const SERVER_ARGS = [
  'app-server',
  '--disable',
  'memories',
  '--disable',
  'chronicle',
  '--disable',
  'plugins',
  '--disable',
  'apps',
  '-c',
  'skills.bundled.enabled=false',
  '-c',
  'notify=[]',
]

let version: string | undefined

/** The mod's version, from its plugin.json; read once. */
async function versionOf($: EngineInterface): Promise<string> {
  version ??= (await jsonOf<{ version?: string }>($, `${$.plugin.root}/.claude-plugin/plugin.json`))?.version
  return version ?? 'unknown'
}

/**
 * Writes one message to the server after those before it, in writes of at
 * most `WRITE_CHARS`, each once the one before it was taken.
 */
export async function send($: EngineInterface, conn: Conn, message: Rpc): Promise<void> {
  const token = conn.child
  if (token === undefined) throw new Error('app-server is not running')
  const line = `${JSON.stringify(message)}\n`
  const sent = conn.sending.then(async () => {
    for (let at = 0; at < line.length; ) {
      let end = Math.min(at + WRITE_CHARS, line.length)
      // A surrogate pair stays in one write.
      if (end < line.length && /[\uD800-\uDBFF]/.test(line[end - 1] ?? '')) end--
      await $.process.send({ token, text: line.slice(at, end) })
      at = end
    }
  })
  conn.sending = sent.catch(() => undefined)
  await sent
}

/** The next whole message of the output read so far. */
function nextMessage(conn: Conn): Rpc | undefined {
  for (let at = conn.partial.indexOf('\n'); at >= 0; at = conn.partial.indexOf('\n')) {
    const line = conn.partial.slice(0, at)
    conn.partial = conn.partial.slice(at + 1)
    try {
      return JSON.parse(line) as Rpc
    } catch {
      // Not a message.
    }
  }
  return undefined
}

/** Has every reader that waits look again. */
const tell = (conn: Conn): void => conn.waiters.splice(0).forEach(look => look())

/** Reads a piece of the server's output, for every reader. */
async function readPiece(conn: Conn): Promise<void> {
  const piece = await conn.next()
  if (piece === undefined) conn.hasEnded = true
  else conn.partial += piece
  tell(conn)
}

/** Takes a message to where it goes: a response to the request that waits for it, anything else to the route or, while there is none yet, to those held for it. */
async function take(conn: Conn, message: Rpc): Promise<void> {
  const waiter = message.id !== undefined && message.method === undefined ? conn.waiting.get(message.id) : undefined
  if (waiter !== undefined) {
    conn.waiting.delete(message.id as number | string)
    await waiter(message)
  } else if (conn.route === undefined) conn.held.push(message)
  else await conn.route(message)
}

/** Whether an error comes from the agent being stopped. */
export const isAbort = (error: unknown): boolean =>
  /\baborted\b/.test(error instanceof Error ? error.message : String(error))

/** Whether an error comes from the mod being reloaded: the engine ends the processes its old copy (hooks module) held, and opens it none. */
export const isReloaded = (error: unknown): boolean => /\bhooks module\b/.test(String(error))

/**
 * Waits until one more message of the server's has been taken to where it goes,
 * by whichever reader; the route never waits for a response itself. Each
 * reader has a read of its own in flight (`reader`): the engine ends a hook
 * that waits too long with no call of its own under way. False once the server
 * has ended.
 */
export async function pump(conn: Conn, reader: { read?: Promise<void> }): Promise<boolean> {
  for (const { taken } = conn; conn.taken === taken; ) {
    if (conn.taking === undefined) {
      const message = (conn.route === undefined ? undefined : conn.held.shift()) ?? nextMessage(conn)
      if (message !== undefined) {
        conn.taking = take(conn, message).finally(() => {
          conn.taking = undefined
          conn.taken++
          tell(conn)
        })
      } else if (conn.hasEnded) return false
    }
    if (conn.taking !== undefined) {
      await conn.taking
      return true
    }
    // One left in flight by an earlier hook ends with that hook, and took nothing: this one reads anew.
    const isOld = reader.read !== undefined
    const read = (reader.read ??= readPiece(conn).finally(() => (reader.read = undefined)))
    try {
      await new Promise<void>((resolve, reject) => {
        conn.waiters.push(resolve)
        read.then(resolve, reject)
      })
    } catch (error) {
      if (!isOld || !isAbort(error)) throw error
    }
  }
  return true
}

/** Sends a request and waits for its response; what comes between goes where it goes. */
export async function request(
  $: EngineInterface,
  conn: Conn,
  method: string,
  params: Record<string, unknown>,
): Promise<Rpc> {
  const id = conn.nextId++
  let response: Rpc | undefined
  conn.waiting.set(id, answer => {
    response = answer
  })
  await send($, conn, { id, method, params })
  const reader = {}
  while (response === undefined) {
    if (!(await pump(conn, reader))) {
      conn.waiting.delete(id)
      return { error: { message: 'app-server ended' } }
    }
  }
  return response
}

/**
 * Starts an app-server (`openOnce`), up to three times if it exits at once:
 * servers started together on a fresh Codex home can fail to set up its state.
 */
export async function openConn($: EngineInterface, bin: string, home: string): Promise<Conn> {
  for (let tries = 1; ; tries++) {
    const conn = await openOnce($, bin, home)
    if (conn.isUp || conn.isStopped || tries === 3) return conn
    trace($, `app-server gave no answer (try ${tries}); starting it again`)
    await closeConn($, conn, false)
    await $.clock.sleep(tries * 1000).catch(() => undefined)
  }
}

/** A connection with no server yet, which `pidFile` is to name. */
export function newConn($: EngineInterface, pidFile: string): Conn {
  const conn: Conn = {
    child: undefined,
    next: async () => {
      if (conn.child === undefined) return undefined
      const piece = await $.process.read({ token: conn.child })
      if ('exit' in piece) return undefined
      return piece.stream === 'stdout' && 'text' in piece ? piece.text : ''
    },
    pidFile,
    partial: '',
    held: [],
    taking: undefined,
    taken: 0,
    waiters: [],
    waiting: new Map(),
    route: undefined,
    shownOnce: new Set(),
    nextId: 1,
    thread: undefined,
    roots: undefined,
    isUp: false,
    isLoggedIn: false,
    loginError: undefined,
    isStopped: false,
    hasEnded: false,
    sending: Promise.resolve(),
    subs: new Map(),
  }
  return conn
}

/** Starts an app-server on the mod's Codex home, logs it in and gives it Claude's skills. */
async function openOnce($: EngineInterface, bin: string, home: string): Promise<Conn> {
  const name = Math.random().toString(36).slice(2, 12)
  const pidFile = `${home}/${RUN_DIR}/${name}.pid`
  const own = `${home}/${OWN_CODEX_HOME}`
  const mod = `${home}/${CODEX_HOME}`
  const config = await $.fs.read(`${own}/config.toml`).catch(() => '')
  const written = `${mod}/config.toml.${name}`
  const homes = { own: [own, await resolvedPath($, own)], mod: await resolvedPath($, mod) }
  await $.fs.write(written, ownConfig(config, homes)).catch(() => undefined)
  const serve = hostCommand($, 'serve', [pidFile, mod, own, written, ...SHARED, '--', bin, ...SERVER_ARGS, ...sandboxChoice($, config)])
  const conn = newConn($, pidFile)
  // The connection is returned even when start-up fails, so that it is closed.
  try {
    conn.child = (await $.process.open({ argv: serve.argv, env: { CODEX_HOME: mod } })).token
    // The helper's own script, where it takes it on stdin, comes before the server's messages.
    if (serve.stdin !== undefined) await $.process.send({ token: conn.child, text: serve.stdin })
    const greeted = await request($, conn, 'initialize', {
      clientInfo: { name: PLUGIN, title: PLUGIN, version: await versionOf($) },
      capabilities: { experimentalApi: true },
    })
    conn.isUp = greeted.error === undefined
    if (!conn.isUp) return conn
    await checkShared($, home)
    await send($, conn, { method: 'initialized' })
    const login = await loginOf($, home)
    if (login !== undefined) {
      const started = await request($, conn, 'account/login/start', { type: 'chatgptAuthTokens', ...login })
      conn.loginError = started.error?.message
    }
    const account = await request($, conn, 'account/read', {})
    // A provider of its own (an API key) needs no OpenAI login.
    conn.isLoggedIn = account.result?.account != null || account.result?.requiresOpenaiAuth === false
    const roots = await skillRoots($, home)
    if (roots.length > 0) {
      const set = await request($, conn, 'skills/extraRoots/set', { extraRoots: roots })
      trace($, `skills: ${roots.length} folders ${set.error === undefined ? 'given' : `refused (${set.error.message})`}`)
    }
  } catch (error) {
    conn.hasEnded = true
    conn.isUp = false
    // A stopped agent's waits are refused; a server that ended by itself leaves them working, and is retried.
    conn.isStopped = isReloaded(error) || (isAbort(error) && !(await $.clock.sleep(0).then(() => true, () => false)))
    await $.fs.remove(written).catch(() => undefined)
  }
  return conn
}

/** Interrupts a thread's turn in flight, if there is one. */
export async function interrupt($: EngineInterface, conn: Conn, thread: Thread | undefined): Promise<void> {
  if (thread?.turnId === undefined || conn.hasEnded) return
  await send($, conn, { id: conn.nextId++, method: 'turn/interrupt', params: { threadId: thread.id, turnId: thread.turnId } }).catch(() => undefined)
}

/** A text as app-server takes it, for a turn's start or a steer. */
export const inputOf = (text: string): Record<string, unknown>[] => [{ type: 'text', text, text_elements: [] }]

/** Passes a text into a thread's turn in flight. Returns whether there was a turn to pass it to. */
export async function steer($: EngineInterface, conn: Conn | undefined, thread: Thread | undefined, text: string): Promise<boolean> {
  if (conn === undefined || thread?.turnId === undefined || conn.hasEnded) return false
  await send($, conn, { id: conn.nextId++, method: 'turn/steer', params: { threadId: thread.id, expectedTurnId: thread.turnId, input: inputOf(text) } })
  return true
}

/** Removes the server's pid file, then stops the server (interrupting a turn in flight). */
export async function closeConn(
  $: EngineInterface,
  conn: Conn,
  isMidTurn: boolean,
): Promise<void> {
  if (isMidTurn) await interrupt($, conn, conn.thread)
  conn.hasEnded = true
  // Before the server: ending its tree can last until the session's exit. On Windows the file goes with the server's helper.
  if (!isWindows($)) await $.fs.remove(conn.pidFile).catch(() => undefined)
  if (conn.child !== undefined) await $.process.close({ token: conn.child }).catch(() => undefined)
}
