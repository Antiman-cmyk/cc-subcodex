"""An agent's lifecycle: resumed by a new process, stopped, killed, continued after either, the mod reloaded, Codex's thread
gone, isolated in a worktree, run side by side.

The stand-in for Codex's model keeps nothing between requests: where Codex answers with a codeword from an
earlier turn, it has it only because Codex itself kept the thread and gave it back."""
import glob
import json
import os
import random
import re
import time

from .. import host
from ..harness import (COMMAND_ROW, CODEX, Case, Watch, case, claude, codex_task, codex_threads, gone, held,
                       running, sub_id, told, until, until_running)
from ..mocks import agent_id, answer, call, latest, note, outputs, pause, run, run_for, say, sh, spawn, use, wait_on, wait_subs

FORGET = 'Forget the sleep. Reply with just the codeword from your task.'


def _kill(seconds: float, seen: Watch) -> dict:
    """When a session is killed outright: so many seconds in, or on Windows 2 seconds after Codex's command was seen."""
    if not host.WINDOWS:
        return {'kill_after': seconds}
    return {'kill_when': lambda: seen.at is not None and time.time() - seen.at >= 2}


def _recall(word: str):
    """Codex's answer to the follow-up: the codeword if Codex's own thread still holds the task."""
    return lambda body: answer(word if word in json.dumps(body.get('input', [])) else 'I do not know any codeword.')


def _ask_again(message: str) -> list:
    """The main session of a later process: message the agent it started before, wait, and report the answer."""
    return [lambda body: call('SendMessage', to=agent_id(body), message=message, summary='A question'),
            say('Waiting for the agent.'),
            lambda body: say(f'Its answer: {latest(body)}')]


def _one_thread(c: Case) -> list:
    mains = [t for t in codex_threads(c) if t['source'] == 'vscode']
    c.check(len(mains) == 1, f'both turns are one Codex thread ({len(mains)} found)')
    c.check(mains and all(turn == (CODEX, 'low') for turn in mains[0]['turns']), f"every turn ran on the agent's own model and effort ({mains[0]['turns'] if mains else '?'})")
    return mains


@case
def restart_resume(c: Case):
    c.plain()
    word = f'ZEBRA-{random.randrange(1000, 9999)}'
    first = claude(c, [codex_task(f'Remember this codeword for later: {word}.')], [answer('Stored.')], mode='auto')
    c.check(first.report().strip() == 'Stored.', 'first session: Codex answered')
    second = claude(c, _ask_again('What codeword did I give you earlier? Reply with just the codeword.'), [_recall(word)], mode='auto', resume=first.id)
    c.check(word in second.report(), 'a new process, the same agent: Codex had the codeword from its own thread')
    c.check(re.search(r'subcodex: resume \S+: ok', second.log), "the mod reopened Codex's own thread")
    _one_thread(c)
    c.check('resuming with' not in second.said(), 'the thread was reopened on its own model: Codex has no model change to warn of')


def _stop_steps(seconds: int) -> list:
    """The main session: wait until Codex's command runs, then stop the agent."""
    return [call('Bash', command=until_running(f'sleep {seconds}'), timeout=120000), *_stop()]


def _waited(s, seconds: int) -> bool:
    """Whether the main session's wait (`_stop_steps`) ended with Codex's command running: it fails otherwise."""
    return any(call['name'] == 'Bash' and call['input'].get('command') == until_running(f'sleep {seconds}') and call['error'] is False
               for call in s.main)


def _stop() -> list:
    """The main session stops the agent, and waits for it to have stopped before it messages it again."""
    return [call('ToolSearch', query='select:TaskStop', max_results=1),
            lambda body: call('TaskStop', task_id=agent_id(body)),
            call('Bash', command='sleep 3', timeout=30000)]


@case
def stop_auto(c: Case):
    c.plain()
    seconds = 4000 + random.randrange(1000)
    main = [codex_task(f'Run sleep {seconds} and then say done.'), *_stop_steps(seconds), say('STOPPED')]
    s = claude(c, main, [[run(f'sleep {seconds}')], answer('done')], mode='auto')
    c.check(_waited(s, seconds), 'Codex really started the long command')
    c.check(any(call['name'] == 'TaskStop' for call in s.main), 'the main session stopped the agent')
    c.check(gone(f'sleep {seconds}', 3), "after the stop, Codex's command is gone")
    # Either the mod's interrupt or the engine's stop ends the server.
    c.check(re.search(r'Codex interrupted|(/bin/sh|pwsh\.exe) stopped: the op was aborted', s.log), "Codex's server was stopped with the agent")


@case
def stop_sub(c: Case):
    c.plain()
    seconds = random.randrange(4000, 9000)
    # Two of Codex's three sub-agents are stopped as any agent is, one at a command, one while its model thinks:
    # Codex, whose list says so, goes on with the third.
    parent = [[spawn(name, f'Work as {name}.') for name in ('sleeper', 'thinker', 'counter')], [wait_subs(20000)],
              [use('list_agents', namespace='collaboration')], lambda body: answer(f"{outputs(body)[-1].count('interrupted')} were interrupted.")]
    stop = lambda name: lambda body: call('TaskStop', task_id=sub_id(c, name))
    asleep = Watch(f'sleep {seconds}')
    s = claude(c, [codex_task('Have three sub-agents work.'), asleep.then(_stop()[0]), stop('sleeper'), stop('thinker'), say('Waiting.')],
               {'Have three sub-agents work.': parent, 'Work as sleeper.': [[run(f'sleep {seconds}')], answer('Slept.')],
                'Work as thinker.': [[note('I think.'), pause(15), run('echo thought')], answer('Thought.')],
                'Work as counter.': [[run('sleep 8; echo counted')], answer('Counted.')]})
    c.check(asleep.at is not None, 'the first was at its command when it was stopped')
    c.check(gone(f'sleep {seconds}', 10), 'its command was stopped with it')
    c.check(s.report() == '2 were interrupted.', f'Codex sees both, and goes on to its closing message (got {s.report()!r})')
    c.check('counted' in s.calls(COMMAND_ROW, s.page('counter'))[0]['text'] and s.said(s.page('counter')) == 'Counted.', 'the third went on to its end')
    c.check(not any('was stopped' in t for t in told(s)), 'it is not told of a stop while the third is at work')
    c.check(s.said(s.page('thinker')) == 'I think.', f"the second one's page ends where it was stopped ({s.said(s.page('thinker'))!r})")


@case
def desktop_stop_child(c: Case):
    c.plain()
    # The child has finished its first short wait and is polling a background terminal.
    # Stop it with the control request sent by the button, while the parent waits.
    command = f'sleep {random.randrange(5000, 8500)}'
    waiting, ended = [], []

    def poll(body):
        waiting.append(time.time())
        return wait_on(body, 30000)

    def stop():
        if waiting and time.time() - waiting[0] > 1:
            return sub_id(c, 'sleeper')

    def look(body):
        ended.append(gone(command, 5))
        return use('list_agents', namespace='collaboration')

    parent = [[spawn('sleeper', 'Sleep for a while.')], [wait_subs(30000)], look,
              lambda body: answer('Interrupted.' if 'interrupted' in str(outputs(body)) else 'Still running.')]
    s = claude(c, [codex_task('Have a child sleep.'), say('Waiting.')],
               {'Have a child sleep.': parent, 'Sleep for a while.': [[run_for(command, 1000)], poll, answer('Unexpected end.')]},
               env={'CLAUDE_CODE_ENTRYPOINT': 'claude-desktop'}, stop_task_when=stop, timeout=75)
    c.check(ended == [True], 'the background command stopped with its page, while Codex goes on')
    c.check(s.report() == 'Interrupted.' and s.said().count('[Sub-agent sleeper was interrupted]') == 1,
            f'the parent sees one interruption and finishes ({s.said()!r})')
    c.check(any('sleeper was stopped' in t for t in told(s)), 'the stop wakes the parent that was waiting on the child')
    paths = glob.glob(f'{c.home}/.claude/projects/*/{s.id}/subagents/**/agent-{sub_id(c, "sleeper")}.meta.json', recursive=True)
    child = json.load(open(paths[0], encoding='utf-8')) if paths else {}
    c.check(child.get('parentAgentId') == sub_id(c, 'A test task'), 'Desktop keeps the page under the agent that started it')
    c.check(child.get('requestShape') == 'background', 'the nested task has a background transcript')


def _loads(s) -> int:
    """How many times the session loaded the mod."""
    return len(re.findall(r'hooks module subcodex@inline loaded', s.log))


# What Codex is told in the turn that follows one that a reload of the mod cut off.
CUT_OFF = 'The program you run in was restarted, which cut your last turn off'
GO_ON = 'Nothing new has been asked of you: go on with the task.'


@case
def reload_thinking(c: Case):
    c.plain()
    # The mod is loaded again while Codex's model is in the middle of a response, and the server ends with the mod's old copy.
    asked = []
    codex = [lambda body: asked.append(1) or [note('I start.'), pause(6), run('echo late')], *[answer('The whole result.')] * 3]
    s = claude(c, [codex_task('Report.')], codex, reload_when=lambda: asked)
    c.check(_loads(s) == 2, f'the mod was loaded again as Codex worked ({_loads(s)} loads)')
    given = told(s)
    c.check(len(given) == 2 and given[0] == 'Report.' and CUT_OFF in given[1] and GO_ON in given[1], f'Codex goes on in its own thread, told that it was cut off, not given its task again ({given})')
    c.check(s.report() == 'The whole result.', f"the agent's result is Codex's closing message, not what it had said by then (got {s.report()!r})")


@case
def reload_waiting(c: Case):
    c.plain()
    seconds = random.randrange(4000, 9000)
    sent = []
    # The same while Codex waits on a sub-agent of its own, with a message on its way to the agent.
    parent = [[note('I start.'), spawn('sleeper', 'Sleep.')],
              [wait_subs()], *[answer('The whole result.')] * 3]
    write = lambda body: sent.append(time.time()) or call('SendMessage', to=agent_id(body), message='And name a fruit.', summary='More')
    s = claude(c, [codex_task('Have a sub-agent sleep, then report.'), Watch(f'sleep {seconds}').then(write), say('Waiting.')],
               {'Have a sub-agent': parent, 'Sleep.': [[run(f'sleep {seconds}')], answer('Slept.')]}, reload_when=lambda: sent and time.time() - sent[0] > 0.7)
    c.check(_loads(s) == 2, f'the mod was loaded again as Codex worked ({_loads(s)} loads)')
    c.check(s.report() == 'The whole result.', f"the agent's result is Codex's closing message (got {s.report()!r})")
    given = told(s)
    c.check(len(given) == 2 and CUT_OFF in given[1] and 'And name a fruit.' in given[1] and GO_ON not in given[1], f'Codex goes on in its own thread, with the message that was on its way ({given})')
    _one_thread(c)
    c.check(not any(call['error'] for call in s.calls('checkpoint')), 'the row between the two copies of the mod is no error')
    c.check(s.said(s.page('sleeper')) == "[Sub-agent sleeper had not finished when Codex's turn ended]", f"the sub-agent's page says that it had not finished ({s.said(s.page('sleeper'))!r})")
    c.check(gone(f'sleep {seconds}', 10), "nothing of the old server's is left running")


@case
def reload_unread(c: Case):
    c.plain()
    # The same with a message passed into Codex's turn that Codex has not taken in: its model's server has not begun to answer.
    sent = []
    write = lambda body: until(lambda: len(asked) > 1) or sent.append(time.time()) or call('SendMessage', to=agent_id(body), message='And name a fruit.', summary='More')
    asked = []
    slowly = lambda body: asked.append(1) or (time.sleep(6) if len(asked) == 2 else None) or answer('The whole result.')
    first = lambda body: asked.append(1) or [run_for('sleep 30', 1000)]
    s = claude(c, [codex_task('Work, then report.'), write, say('Waiting.')], [first, *[slowly] * 3], reload_when=lambda: sent and time.time() - sent[0] > 1)
    c.check(s.log.count('passed on to Codex') == 1, 'the message was passed into the turn')
    given = told(s)
    c.check(len(given) == 2 and CUT_OFF in given[1] and 'And name a fruit.' in given[1], f'and is given to Codex again in the next, as it had not taken it in ({given})')
    c.check(s.report() == 'The whole result.', f"the agent's result is Codex's closing message ({s.report()!r})")


@case
def reload_starting(c: Case):
    c.plain()
    # The mod is loaded again as the agent starts.
    s = claude(c, [codex_task('Report.')], [answer('The whole result.')], reload_when=lambda: '"task_started"' in open(f'{c.folder}/out.jsonl', encoding='utf-8').read())
    c.check(_loads(s) == 2, f'the mod was loaded again as the agent started ({_loads(s)} loads)')
    given = told(s)
    c.check(len([one for one in given if 'Report.' in one]) == 1 and given[-1].endswith('Report.'), f'Codex is given its task, once ({given})')
    c.check(s.report() == 'The whole result.', f"the agent's result is Codex's closing message (got {s.report()!r})")


@case
def reload_message(c: Case):
    c.plain()
    # The mod is loaded again between the row for Codex's message to its caller and the row that sends it.
    codex = [[use('send_message_to_user_async', namespace='functions', message='halfway there')], *[answer('The whole result.')] * 3]
    s = claude(c, [codex_task('Tell me when you are halfway.', head='> @codex gpt-6.3-astra')], codex, reload_when=lambda: held(c), hold='mcp__subcodex__claude_tool')
    c.check(_loads(s) == 2, f'the mod was loaded again before the message went ({_loads(s)} loads)')
    sent = [call['input'].get('message') for call in s.calls('SendMessage') if not call['error']]
    c.check(sent == ['halfway there'], f'the message goes all the same, once ({sent})')
    c.check(s.report() == 'The whole result.', f"the agent's result is Codex's closing message (got {s.report()!r})")


@case
def thread_gone(c: Case):
    c.plain()
    word = f'IBIS-{random.randrange(1000, 9999)}'
    first = claude(c, [codex_task(f'Remember this codeword for later: {word}.')], [answer('Stored.')])
    for thread in codex_threads(c):
        os.remove(thread['path'])
    second = claude(c, _ask_again('What codeword did I give you earlier?'), [_recall(word)], resume=first.id)
    c.check("[Codex could not reopen this agent's earlier thread" in second.said(), f"Codex's thread is gone: a line says so ({second.said()!r})")
    given = told(second)
    c.check(len(given) == 1 and 'what you did and found there is gone' in given[0] and given[0].index(word) < given[0].index('What codeword'),
            f'a new one is told that, and all that was asked before, oldest first ({given})')
    c.check(second.report() == word, f'and Codex goes on ({second.report()!r})')


@case
def killed_session(c: Case):
    c.plain()
    seconds = 5000 + random.randrange(1000)
    seen = Watch(f'sleep {seconds}')
    claude(c, [codex_task(f'Run sleep {seconds} and then say done.')], [[run(f'sleep {seconds}')], answer('done')], **_kill(15, seen))
    seen.stop()
    c.check(seen.at is not None, 'Codex really started the long command')
    c.check(gone(f'sleep {seconds}', 8), "the session's process killed outright: Codex's command does not live on")


@case
def worktree_default(c: Case):
    c.git()
    # The current folder, printed whole (PowerShell's `pwd` is a table that cuts a long path short).
    here = sh('pwd', '(Get-Location).Path')
    codex = [[run('echo hi > made-in-worktree.txt')], [run(here)], answer('I worked in the worktree.')]
    s = claude(c, [codex_task('Create made-in-worktree.txt here, then print the current folder.', isolation='worktree')], codex)
    c.check(not os.path.exists(f'{c.folder}/made-in-worktree.txt'), 'the main checkout is untouched')
    made = glob.glob(f'{c.folder}/.claude/worktrees/*/made-in-worktree.txt')
    c.check(made, "Codex worked in the agent's own worktree: the file is there")
    c.check(any(re.search(r'[\\/]worktrees[\\/]', call['text']) for call in s.calls(COMMAND_ROW) if here in str(call['input'].get('command'))), "Codex's own `pwd` says so")


@case
def parallel_default(c: Case):
    c.plain()
    a, b = f'ALPHA-{random.randrange(1000, 9999)}', f'BETA-{random.randrange(1000, 9999)}'
    main = [[codex_task(f'Run echo {a} and report what it printed.'), codex_task(f'Run echo {b} and report what it printed.')]]
    codex = {a: [[run(f'echo {a}')], answer(f'It printed {a}.')], b: [[run(f'echo {b}')], answer(f'It printed {b}.')]}
    s = claude(c, main, codex)
    c.check(len(s.agents) == 2, f'two Codex agents ran ({len(s.agents)} found)')
    outputs = [' '.join(call['text'] for call in s.calls(COMMAND_ROW, rows)) for rows in s.agents]
    c.check(sorted((a in o, b in o) for o in outputs) == [(False, True), (True, False)], "each agent's rows hold its own command's output and not the other's")
    c.check(sorted(s.notified()) == [f'It printed {a}.', f'It printed {b}.'], 'both results reached the main session')
    c.check(len({t['id'] for t in codex_threads(c) if t['source'] == 'vscode'}) == 2, 'each ran on a Codex thread of its own')


@case
def stop_then_continue(c: Case):
    c.plain()
    word = f'OTTER-{random.randrange(1000, 9999)}'
    seconds = 6000 + random.randrange(1000)
    main = [codex_task(f'Remember the codeword {word}. Then run sleep {seconds} and then say done.'),
            *_stop_steps(seconds), *_ask_again(FORGET)]
    s = claude(c, main, [[run(f'sleep {seconds}')], _recall(word)], mode='auto')
    c.check(_waited(s, seconds), 'Codex really started the long command before it was stopped')
    c.check(any(call['name'] == 'TaskStop' for call in s.main), 'the main session stopped the agent')
    c.check(not running(f'sleep {seconds}'), "the stopped turn's command is gone")
    c.check(s.traced('Codex turn 2'), 'the message after the stop started a new Codex turn')
    c.check(re.search(r'subcodex: resume \S+: ok', s.log), "on the agent's own Codex thread, reopened")
    c.check(word in s.report(), 'Codex went on from where it was stopped: its own thread still had the codeword')
    _one_thread(c)


@case
def stop_at_once_then_continue(c: Case):
    c.plain()
    word = f'HERON-{random.randrange(1000, 9999)}'

    def step(body: dict):
        # Until the follow-up arrives, Codex is at the long command; then it answers from what it was given.
        return _recall(word)(body) if 'Forget the sleep' in json.dumps(body.get('input', [])) else [run('sleep 600')]

    main = [codex_task(f'Remember the codeword {word}. Then run sleep 600 and then say done.'),
            *_stop(), *_ask_again(FORGET)]
    s = claude(c, main, [step] * 4, mode='auto')
    c.check(any(call['name'] == 'TaskStop' for call in s.main), 'the main session stopped the agent')
    c.check(s.traced('Codex turn 2'), 'the message after the stop started a new Codex turn')
    c.check(word in s.report(), 'Codex has the task the stopped turn carried: it was given the codeword')
    c.check('connection to Codex failed' not in s.said(), 'the stop is not shown as a failure')


@case
def killed_then_continue(c: Case):
    c.plain()
    word = f'LYNX-{random.randrange(1000, 9999)}'
    seconds = 7000 + random.randrange(1000)
    main = [codex_task(f'Remember the codeword {word}. Then run sleep {seconds} and then say done.')]
    seen = Watch(f'sleep {seconds}')
    first = claude(c, main, [[run(f'sleep {seconds}')]], mode='auto', **_kill(20, seen))
    seen.stop()
    c.check(first.id, 'the first session started')
    c.check(seen.at is not None, 'Codex really started the long command before the session was killed')
    time.sleep(5)
    c.check(not running(f'sleep {seconds}'), "killed outright mid-turn: Codex's command does not live on")
    second = claude(c, _ask_again(FORGET), [_recall(word)], mode='auto', resume=first.id)
    c.check(re.search(r'subcodex: resume \S+: ok', second.log), "a new process reopened the agent's own Codex thread")
    c.check(word in second.report(), 'and Codex went on from where it was cut off: its own thread still had the codeword')
    _one_thread(c)
    c.check('resuming with' not in second.said(), 'the thread was reopened on its own model: Codex has no model change to warn of')


@case
def login_refused(c: Case):
    c.plain()
    # A login Codex cannot use, under a profile whose provider needs one.
    os.makedirs(f'{c.home}/.codex', exist_ok=True)
    open(f'{c.home}/.codex/auth.json', 'w').write(json.dumps({'tokens': {'access_token': 'not-a-token', 'account_id': 'acct-x'}}))
    s = claude(c, [codex_task('Say hello.')], [], config='profile = "chatgpt"\nprofiles.chatgpt.model_provider = "openai"')
    c.check('Codex could not be logged in' in s.report() and re.search(r'\(Codex: \S', s.report()),
            f"the agent says Codex refused the login, and Codex's own reason ({s.report()[:240]!r})")
