# subcodex

A Claude Code mod that adds OpenAI Codex as a native subagent type, `subcodex:codex`. The main agent dispatches it like any other subagent: it appears in the task list, Codex's work shows in the agent's transcript, and it can be sent follow-up messages, steered while it works, and stopped. Codex does the task; its closing message is the agent's result.

## Requirements

- Claude Code, tested with the version in `.github/versions.json`.
- The Codex CLI, tested with the version in `.github/versions.json`, installed and logged in with a ChatGPT account (it uses experimental app-server APIs). An API key saved with `codex login --with-api-key` is not used. To use an API key, define a model provider in `~/.codex/config.toml` that reads the key from an environment variable (`env_key`), and set that variable for Claude Code.
- macOS, Linux or Windows. On Windows: PowerShell 7 (`pwsh`) installed and on the PATH, in which the mod's own work there runs; Developer Mode on (Settings > System > For developers): the mod links parts of your Codex home (its rules, hooks and sandbox setup) into its own. Where it cannot, `/subcodex` and the agent's transcript say so.

## Installation

In a Claude Code session in the terminal:

```
/plugin install subcodex --marketplace Antiman-cmyk/cc-subcodex
```

Or from a shell:

```bash
claude plugin install subcodex --marketplace Antiman-cmyk/cc-subcodex
```

In the desktop app: click + next to the input box, choose Plugins, add the marketplace `Antiman-cmyk/cc-subcodex`, then add the plugin. A plugin installed at user scope is also loaded by the desktop app's local sessions.

To load from source:

```bash
claude --plugin-dir /path/to/cc-subcodex
```

For the desktop app, set `CLAUDE_CODE_PLUGIN_DIRS` to this directory under `env` in `~/.claude/settings.json`.

## Usage

The main agent dispatches the agent with the Agent tool, `subagent_type: "subcodex:codex"`. The agent takes any task a general-purpose agent would, and its description tells Claude to use it only when you ask: name Codex, OpenAI or GPT, or ask for another model's view.

- **Model and effort**: begin the prompt with a Markdown quote of its own, `> @codex <Codex model id> <level>`, both optional, and a blank line after it. The levels are low, medium, high, xhigh, max and, on most models, ultra. The quote stays at the top of the agent's page and is not passed to Codex. With a directory (below):

  ```
  > @codex gpt-6.2-sol low
  > ~/projects/shop

  Fix the total of the cart.
  ```

  A first line `@codex model=<id> effort=<level> cwd=<path>`, a path with spaces in double quotes, is read too.
- **Persistent**: the level `persistent`, on a model that offers it (gpt-6.3-astra as of Codex 0.179), has Codex work through one large task on its own, for a long time. The agent's description names the models whose entry in Codex's model cache offers it, and tells Claude to agree with you first on the overall goal, what Codex is to deliver and the criteria the delivery must meet, then to give Codex the whole task with all three in the prompt.
- **Defaults**: what the quote does not name is the model or effort in `~/.codex/config.toml`: its active profile's (`profile`), else those at its top.
- **Fast**: `fast` on the quote's first line runs Codex in its Fast mode (service tier `priority`), Codex's own sub-agents too: faster, and for most models it uses more of your usage limits. The agent's description tells Claude to add it only when you ask. Without it, the `service_tier` in `~/.codex/config.toml` applies.
- **Working directory**: a path on the quote's second line, in full or from the home folder (`~`): the task's project directory, such as a git worktree, when it is not the session's. Codex works there instead: its commands run there, and its sandbox lets it write there and not in the session's directory. A path that is not a directory refuses the call.
- **Follow-ups**: send the agent a message after it finishes; Codex continues in the same thread. Codex gets each message in the words Claude Code gives any agent, which say who sent it.
- **Steering**: a message sent while the agent runs, by its caller or by you, goes into Codex's current turn when the agent's current or next row ends; Codex stops waiting on a command to take it in, and the command runs on. One that Codex does not take in before its turn ends starts another Codex turn before the agent finishes. A message to one of Codex's own sub-agents goes to Codex, which alone can pass it on.
- **Stopping**: stopping the agent interrupts Codex's current turn; stopping one of Codex's own sub-agents, that sub-agent alone, with the commands it left running, and Codex is told where none is at work any more. A later message continues the same thread, except that Claude Code refuses one to an agent stopped with the desktop app's stop button; messages Codex had not yet taken in are kept in the agent's record, across a restart too, and given to it with the new one.
- **Questions**: when Codex needs a decision from its caller, it asks in a message while it works, or ends its turn with the question; answer with a message to the agent.

## How it works

The agent's loop is run by Claude Code, so the task list, background runs, transcripts and notifications behave as for any subagent. While Codex works, the mod answers each step of the agent from Codex's event stream instead of sending a Claude request:

- Codex's text becomes text rows, each shown once the message is said; its commands become Bash rows (on Windows PowerShell rows, where the session has the PowerShell tool), each titled with what the command reads, lists or searches, else with the command itself, and carrying Codex's real output (nothing is run again), with the latest lines of output shown under the row while a command runs; its edits of files in place and its new files become native Edit and Write rows with the diff (the tools are not run); a delete, a move or a failed edit is a row with the diff.
- A command's row stays while Codex waits on the command, however often it looks at it. The row ends with the output so far when Codex goes on and there is something else to show, at once when a message for Codex comes from the session, or after 19 minutes. Codex keeps the command running: after 10 seconds with nothing else to show it gets a row again ("Wait for …"), and its last row shows how it ended. A message typed into the agent's page reaches Codex when the row ends. In auto mode Claude Code passes over a row where a message came before it began ("This call has not run …"); the mod writes that row again.
- Codex's other actions each get a line, shown as it comes: web searches and their results, its own MCP tools, plans, viewing or generating images, waiting, context compaction, each run of its hooks that said something or did not complete (how it ended and what the hook said), its service moving a turn to another model or holding a response back for a safety check (and letting it go), warnings (each once per server), and usage limits nearly used up.
- Each of Codex's own sub-agents is an agent of its own, below the one that started it, under the name Codex gave its task: its transcript shows its words, commands, edits and closing message as a Codex agent's does, while it works, and goes on when Codex gives it more to do. The transcript of the one that started it says when it starts, with its model and effort, and when it finishes or is interrupted. Codex manages its sub-agents and takes in their results itself, so the session is told of none. One still at work when Codex's turn ends stops there, as its own transcript says.
- Claude's own conversation and its other agents work as without the mod: the engine hands it Codex agents' events, and what it cannot tell apart, the responses and model requests of other agents, the mod passes on unchanged.
- Agents nest three deep unless the session is set otherwise: beyond that a sub-agent's work is not shown, only when it starts and finishes.
- When a Codex turn ends, the message Codex marks as its final answer is the agent's result, also where it says more after it. When a `SubagentStop` hook keeps the agent from ending, Codex is given the hook's output, marked as the hook's, in another turn of the same thread, whose closing message is then the result.

### Native delivery without Claude requests

The engine shows what the mod writes itself only when the agent's step ends, with the next command. So each text row but Codex's closing message is a local Messages API response, which the engine shows at once. In auto mode, so is each `SendMessage` and `SubagentHandback` call; in other modes the mod writes a `SendMessage` itself, and there is no hand-back. The engine builds the normal request under the reserved model name `subcodex-local`; the mod's `http.fetch` hook answers it before it reaches the network. The native tool still executes, so delivery, background notifications, follow-ups and explicit deny rules stay with the engine.

The response to a call includes a **simulated classifier acknowledgement** for that exact tool call. No Claude safety review takes place. This prevents the engine from attaching a classifier-unavailable warning to the report or Desktop notification. The report remains Codex's closing message, word for word, without generated hand-off notes. The records of these calls are marked `<synthetic>` with zero usage.

The mechanism is scoped to this mod's own agents and pending protocol calls. Unexpected requests are refused rather than sent to a Claude model. It depends on the engine's protocol, which CI tests with the Claude Code version in `.github/versions.json`; organization guards that restrict `http.fetch` can make it unavailable.

There are **no Claude model calls inside a Codex agent**, including auto-mode messages and end-of-turn delivery. The main Claude agent still makes its own normal requests. Engine debug logs may show a request being constructed for `subcodex-local`; the local protocol log records that it was answered without a network call.

## Permissions

- **Sandbox**: as configured for Codex (`sandbox_mode`, network access). The directories added to the Claude session (`additionalDirectories`, `--add-dir`, `/add-dir`) are workspace roots of Codex's thread too, where a workspace-write sandbox lets it write; one added while the agent works is taken in at its next Codex turn. On Windows, where the Codex config sets neither `features.prefer_mxc` nor `windows.sandbox`, at its top or in its active profile, Codex prefers its MXC sandbox (`features.prefer_mxc=true`, with `suppress_unstable_features_warning=true`); on a device without MXC, Codex chooses its sandbox as it does by itself.
- **When Codex asks**: per `approval_policy` in the Codex config, at its top or in its active profile; if unset, when it needs more than the sandbox allows.
- **Who approves**: Codex's own automatic reviewer (`auto_review`, "Approve for me" in the Codex app). When it refuses, Codex takes a safer route or ends its turn asking for approval; once the caller explicitly approves, Codex goes on. The transcript shows only a refusal, as the output of the command that did not run.
- Claude's permission mode and its Bash allow and deny rules do not apply to Codex's commands; Codex's reviewer, `~/.codex/rules` and your Codex hooks do.

## Capabilities given to Codex

- **Skills**: Claude's skill folders: the person's, the session project's, those of plugins installed for the person or for this project that the settings (`enabledPlugins`) do not turn off, and those of plugin folders named in `CLAUDE_CODE_PLUGIN_DIRS`.
- **Tools**: the MCP servers, connectors and other plugins' tools connected to the Claude session when the agent's thread starts, as deferred tools in one namespace per connection (`claude_<connection>`), which Codex's own tool search finds and loads. Claude's built-in tools, the desktop app's own controls (`mcp__ccd_*`) and this mod's tools are not offered. Calls run on Claude's side as Codex asks, with no permission prompt; a tool a deny rule takes from the session is not offered, and a call that a deny rule covers, such as one on a tool's argument (`mcp__server__tool(field:value*)`), is refused. No input schemas are available, so Codex infers arguments from each tool's description. Results are text, cut at 30,000 characters, and the images a tool returns.
- **Messages**: a message or a question Codex sends with its own tools while it works (`send_message_to_user_async`, `request_user_input_async`, and `request_user_input` where Codex offers it) goes to the caller, and is not part of the agent's result; Codex goes on without waiting for an answer, and a reply reaches it as a message to the agent. Codex decides which models have them: as of Codex 0.179 the gpt-6.3 and gpt-6.2 models can do both, the gpt-6.1 and gpt-6 models only ask, and gpt-5.6-luna neither.
- **Project instructions**: the instruction files Claude Code loaded for the session (`CLAUDE.md`, `CLAUDE.local.md`, rules and their imports, the auto memory index `MEMORY.md`), as additional instructions.
- **Working directory**: the one the `@codex` quote names, else the agent's own: its worktree when isolated in one. It changes where Codex works and what its sandbox lets it write, not its context: the skills, the project instructions and the project settings that turn plugins on or off are the session's project's, as for Claude's own subagents in a worktree.

## Data, login and usage

- **Session data**: kept in `~/.claude/subcodex/codex-home/`, apart from `~/.codex`. Full sessions are kept there so that follow-ups resume the same thread; they do not appear in the session lists or archives of Codex or the ChatGPT desktop app.
- **Agent records**: one small file per agent in `~/.claude/subcodex/agents/`, naming the Codex thread it goes on in, the sub-agent of Codex's own it shows if any, its model and effort, the directories the mod added to the thread's workspace roots, and messages Codex has not yet taken in. A later message resumes from it after a reload or in a resumed session. `/subcodex clean` removes the records whose session is gone.
- **Usage**: a Codex agent runs on the model `<Codex model>-subcodex`, and the messages the mod writes for it report the tokens of Codex's requests, the cached parts as cache reads and writes; those of a sub-agent of Codex's own are on the sub-agent's page, or on the agent's where the sub-agent is not shown. Each request is reported once, by one message: a row or, for a request that led to none (Codex waited for a command, or read output it already had), a message that shows nothing, an empty thinking block as Claude's own agents leave them. What is left when a turn ends without a closing message may be summed on its last row. Claude Code shows them as the agent's tokens and counts no cost for them; usage tools that read Claude Code's transcripts, such as codeburn, list them under that model and price them as the Codex model. A row with nothing to report records zero tokens, and the rows of the local responses (auto mode) are `<synthetic>`. Codex usage counts against your Codex account.
- **Configuration used**: default model and effort, sandbox and network access, approval policy, feature flags, personality, `rules`, hooks (`hooks.json` and those in the config) with the trust you gave them in Codex, and on Windows the sandbox that `codex sandbox setup` set up. `~/.codex/config.toml` is copied at each start, without the parts that add context.
- **Not used**: the global `AGENTS.md`, Codex's own skills and plugins, MCP servers from the config, memories, sub-agent roles and global instructions; memories and chronicle are disabled and the notify program is not run. A project's own `AGENTS.md` and project skills still apply.
- **Login**: the access token in `~/.codex/auth.json` is read at each server start and passed to the server in memory, on its standard input. If the token has expired, open Codex once.
- **Context**: Codex manages and compacts its own context. Claude Code counts the context it keeps for the agent by the agent's latest message, the size of Codex's latest request, which stays under its compaction threshold; should it fill anyway, the mod compacts it without a model to one line, and the transcript shows "Conversation compacted"; the saved transcript is unaffected. Command output in transcript rows keeps the first 2,000 and last 6,000 characters.

## `/subcodex`

| Command | Effect |
|---|---|
| `/subcodex` | Shows the Codex binary and version, default model and effort, the links the session could not make, login, the usage limits last reported, and what is kept: session files, records, and Codex's own databases. The status is for you alone: it goes in no request to Claude |
| `/subcodex clean <days>` | Removes session files older than the given number of days, with their records; Codex's own databases stay (Codex prunes its logs itself) |
| `/subcodex clean all` | Removes all of `~/.claude/subcodex/`; use before uninstalling |

Sessions are never removed automatically. Cleaning touches only the mod's own files, and `clean all` does nothing while a Codex agent is running. If the mod was uninstalled without cleaning:

```bash
rm -rf ~/.claude/subcodex
```

On Windows, in PowerShell 7 (`Directory.Delete` removes the links in the folder without following them):

```powershell
[IO.Directory]::Delete("$HOME\.claude\subcodex", $true)
```

## Differences from native subagents

| Feature | Status |
|---|---|
| `model` and `effort` set on the Agent tool | Not supported; use the `@codex` quote |
| Workflows (`agentType` in a workflow script) | Not supported |
| Thinking | Not shown |
| Live command output | The latest lines, under the running row, where the app draws them; the output, held to its start and end, when the command ends |
| Image input | As for native subagents: the task is text; Codex opens image files by path itself |
| The model's name on the agent's page in the desktop app | Not shown: the app names Claude's models alone. The agent runs on `<model>-subcodex`, the Codex model so named |
| User hooks on commands | Not applicable: commands run in Codex's sandbox, and transcript rows mirror them |
| Codex usage accounting | Not available for native subagents |

## Known limitations

- If the mod is reloaded during a turn, Codex goes on in another turn of the same thread, told that it was cut off. The response it was writing is lost, and its commands and sub-agents then running are stopped.
- A tool connected to the session after an agent's thread started is not offered to that agent.
- The tasks Codex passes to its own sub-agents are encrypted: a sub-agent's transcript shows its work, not its task.
- More work that Codex gives an earlier sub-agent once the session has been restarted is shown as a new agent.
- The tokens of Codex's automatic reviewer are not reported: the server does not say them.
- Codex's tools that only look something up for Codex show nothing, as its server does not report them: listing models (`list_agent_models`) or its sub-agents (`list_agents`), reading the clock, its tool search, and waiting on a running script (`wait`). In code mode the script Codex runs (`exec`) is not shown; the tools it calls are. Reading an MCP resource (`read_mcp_resource`) shows nothing either; Codex is given no MCP servers to read from.
- Codex still reads `~/.agents/skills`.
- Where the settings allow only some models (`availableModels`), Claude Code runs a Codex agent under the name of one of those: its tokens count as that model's, in auto mode its result comes with a warning that it was not reviewed, and one at work when the mod is reloaded goes on as a Claude agent.
- Where managed settings define hooks, Claude Code gives a mod's `http.fetch` hook none of its model requests, so the mod cannot answer its agents' requests locally: in auto mode, a Codex agent's native steps send its conversation to the API under the model name `subcodex-local`, and the agent does not end with Codex's result. What Codex says is shown with its next command there.
- Tested on macOS and on Windows 11.

## Development

| File | Content |
|---|---|
| `hooks/register.ts` | Hook entry point; the answers to command and edit rows; the agent's context compaction without a model |
| `hooks/steps.ts` | The agent's steps: Codex's events written as rows, with the tokens of Codex's requests, and what follows a Codex turn |
| `hooks/turn.ts` | A Codex turn: open or resume the thread, start the turn, take the server's messages, pass messages into it |
| `hooks/threads.ts` | Codex's own sub-agents: the agents that show them, and the lines about them; server requests and their answers |
| `hooks/runs.ts` | The events one agent's transcript reads, in order, and what its command rows wait for |
| `hooks/app-server.ts` | Start app-server, send and receive, log in, stop |
| `hooks/events.ts` | Maps app-server notifications to events |
| `hooks/agents.ts` | Agent state, settings and persistence |
| `hooks/model-mock.ts` | Intercepts model requests and supplies local mock responses |
| `hooks/usage.ts` | Codex usage-limit formatting |
| `hooks/bridge.ts` | The tools given to Codex |
| `hooks/codex-home.ts` | Finding Codex, login, the config copy and the sandbox options on Windows, skill folders, Claude's instruction files, the links a session could not make |
| `hooks/upkeep.ts` | The `/subcodex` command |
| `hooks/edits.ts` | Codex's edits as Edit and Write rows |
| `hooks/live.tsx` | Running commands' output under their rows |
| `hooks/config.ts` | Shared names, paths and limits |
| `hooks/types.ts` | Shared types |
| `hooks/log.ts` | Debug log lines (`claude --debug`) |
| `hooks/host.ts` | The host system: which one, and each host operation's command on it |
| `hooks/posix.ts` | The host operations on macOS and Linux: `/bin/sh` scripts and commands |
| `hooks/windows.ts` | The host operations on Windows: PowerShell 7 scripts |
| `types/index.d.ts` | The values the mod keeps in the session's state |

The mod registers two tools, both written only by the mod as rows of an agent's transcript and offered to Codex agents alone: `mcp__subcodex__checkpoint` (ends a step where Codex goes on in the next: with a message that came as its turn ended, or after the mod was reloaded; the mod asks that its rows not be drawn, unless one failed or was cut) and `mcp__subcodex__claude_tool` (Codex using a session tool or sending a message).

Validate, which also type-checks the code and tests against the Mod API types of the `claude` on `PATH` (`--strict` fails on any warning):

```bash
claude plugin validate --strict .
```

### Tests

Unit tests (`tests/unit/`, no usage):

```bash
claude plugin test .
```

End-to-end tests (`tests/e2e/`, no usage): each case starts a headless session (`claude -p`) with the mod loaded from this checkout, dispatches `subcodex:codex`, and checks the agent's transcript, the debug log, Codex's session files and the results on disk. Codex runs for real (`codex app-server`, with its sandbox); only the two model APIs are scripted, by local stand-ins (`tests/e2e/mocks.py`) that answer each request from the case's script. Each case has a folder and a home of its own (`HOME`, `CLAUDE_CONFIG_DIR`) in a temporary run folder: no request leaves the machine, and nothing of your own Claude Code or Codex is read or written. A run that passes removes its folder.

```bash
python3 tests/e2e/run.py            # all cases
python3 tests/e2e/run.py leave      # cases whose name contains the word
python3 tests/e2e/run.py --keep     # every check shown, run folder kept
```

The tests need `claude` and `codex` on `PATH`, and a shell that may reach local ports. On Windows, run them with `python` in place of `python3`, with PowerShell 7 and Developer Mode as for the mod, on a Windows 11 that has MXC; Codex's commands in the cases are written for PowerShell there. A case's home there is also its `USERPROFILE`; its `LOCALAPPDATA` is yours, and the cache Claude Code writes in it for each case folder (`claude-cli-nodejs\Cache`) is removed when the run ends. Codex takes the home folder from Windows itself: it may read your `~/.agents/skills`, and its MXC sandbox setup keeps empty marker files (`.codex-provisioning-*.guard`) in your `~/.codex`.

Live cases (`cases/live.py`) run only when asked for. They run real Codex, on your own ChatGPT login, against your Codex usage limits; the main session stays scripted, so they use no Claude usage. Each case links your `~/.codex/auth.json` into its home (the file alone, never copied), runs `gpt-6-luna` at low effort, and prints the tokens Codex used. They check outcomes, since the model is not scripted: a fix on disk, a deferred session tool found and called, a message shown as it is said, a decision of Codex's reviewer. Without a ChatGPT login they are skipped. Their Codex sessions stay in the run folder, so codeburn does not count them.

```bash
python3 tests/e2e/run.py --live     # the live cases only
```

| File | Content |
|---|---|
| `mocks.py` | The scripted model APIs, and helpers that write Codex's and the main session's steps; a case fails if its script calls a tool that Codex did not offer its model |
| `harness.py` | A case's folder and home, a session run against the mocks, and what is read back from it |
| `fixture/` | The tests' own plugin: harmless tools for the session, messages to an agent wrapped as the desktop app wraps them, and a way to hold an agent before or after a row, or before it ends |
| `host.py` | The host system: the processes running, waiting for one, and stopping a session, on Windows or elsewhere |
| `cases/engine.py` | The mod's own tools kept from the main session, verbatim results, a turn without a closing message, local hand-backs, follow-ups, a `SubagentStop` hook that keeps the agent from ending, the tokens of each of Codex's requests, long runs, background agents |
| `cases/subagents.py` | Codex's own sub-agents, each on a page of its own: side by side, beside Codex, outlived, given more to do, too deep, with a long command, with a `SubagentStop` hook |
| `cases/codex.py` | A fix and the tokens it reports, commands that run long, that Codex leaves running and that it waits on again, what Codex says shown at once, action lines, context given to Codex (the session's, also to an agent working in a worktree or the directory the `@codex` quote names), the person's Codex hooks and one that blocks a command, web search, a response held back for a safety check, Fast mode from the `@codex` quote (a sub-agent's requests too), persistent effort, the tools Codex offers each model of its catalog against those the mod was checked with |
| `cases/leave.py` | Requests outside the sandbox, a sub-agent's too: Codex's reviewer. Writes with no request: in the session's added directories (none once a new process lacks one) and in the directory the `@codex` quote names |
| `cases/messages.py` | Messages between Codex and its caller, each way: one that comes while a command runs, while Codex waits on its sub-agents, before a row the engine then passes over, as the agent ends, and once Codex has ended but the agent has not; one to a sub-agent of Codex's own |
| `cases/lifecycle.py` | Resume, stop (sub-agents of Codex's own too, one with the desktop app's stop button), kill, continue after either, the mod reloaded while Codex's model thinks, while Codex waits, as the agent starts and with a message of Codex's on its way, a thread Codex cannot reopen, worktree, parallel agents, a login Codex refuses |
| `cases/bridge.py` | Codex calling session tools (those of `fixture/`): a result, one a sub-agent asked for, one while a command runs, a picture, large pictures, a deny rule, one on an argument |
| `cases/upkeep.py` | `/subcodex` and its cleaning, usage limits, pid files of servers no longer running, agent records, Codex or PowerShell 7 not found |
| `cases/live.py` | Real Codex, with `--live` only: a fix, tool search for a session tool, what Codex says along the way, Codex's reviewer |

### Following new releases

- `.github/versions.json` holds the Claude Code and Codex versions the code is tested against. `.github/actions/install` installs them with each CLI's own installer (`claude.ai/install.sh` or `install.ps1`, and `chatgpt.com/codex/install.sh` or `install.ps1`). The `CI` workflow, started by hand or through the API (`workflow_dispatch`), runs with them strict validation (which type-checks the mod against the Mod API types of the installed Claude Code), the unit tests and the offline end-to-end tests on macOS and Windows 11. When the end-to-end tests fail, it uploads their run folder as the artifact `e2e-macOS` or `e2e-Windows`.
- The `Remote` workflow, started by hand or through the API with a system (`os`) and a channel name, is a shell on a macOS or Windows 11 runner. It installs the versions in `.github/versions.json` as CI does; then `.github/remote.sh serve` runs, in the runner's checkout, each command pushed to the branch `remote/<channel>/in`, and pushes its output and exit code to `remote/<channel>/out`. `remote.sh wait`, `run` and `close` are the other end. Commands get no credentials. The job ends on `close` or after 20 minutes without a command, and deletes both branches.
- A Claude Code cloud scheduled task (claude.ai/code/routines) runs each day on Opus. When the Claude Code that the current Claude Desktop release bundles, or the newest Codex on npm, is newer than the version in `main`'s `.github/versions.json`, it works on the branch `upstream`: it sets the new versions there and writes what the versions on `main` and the new ones each give the mod, the Mod API skill and Codex's app-server protocol (`python3 tests/upstream.py DIR`), and the diff between them. It fixes what fails and uses what the new versions make possible.
- `.github/upstream-checks.md` lists what each run checks first. When the new versions allow an item, the run does it and removes it from the list.
- To work on macOS or Windows it starts the `Remote` workflow. After each push to the branch it runs CI there (`gh workflow run ci.yml --ref upstream`) and reads the result. When the branch changes the mod's code, it raises the version in `.claude-plugin/plugin.json`; otherwise the version stays. When CI passes on the branch's latest commit, it brings the branch to `main` as one commit, made as `.claude/CLAUDE.md` says.
- It stops once CI has failed 5 times on commits made since `main`'s last one, failures in the install step and jobs no runner took up aside, and opens an issue saying so. Fix the branch, or reset it to `main`, and the next run goes on.
