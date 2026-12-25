"""Messages between Codex and the agent that delegated the task, while Codex works: each way, and each way the call can be made."""
import json
import random
import re
import time

from ..harness import COMMAND_ROW, Case, Watch, case, claude, codex_task, codex_threads, is_codex_model, no_claude_spend, sub_id, told, until_running
from ..mocks import LINES, agent_id, answer, call, latest, outputs, pause, run, run_for, say, sh, use, wait_on

SEND = [[use('message_parent', message='halfway there')], [run(LINES)], answer('notes.txt has 3 lines.')]


def _until(seen: list) -> None:
    """Waits, in the stand-in for the main session's model, until `seen` holds something."""
    while not seen:
        time.sleep(0.05)


def _heard(body: dict) -> dict:
    """The main session's last words: whether the message reached it."""
    heard = 'halfway there' in json.dumps(body.get('messages', []))
    return say(f"Message: {'halfway there' if heard else 'none'}.")


def _main() -> list:
    # The message and the agent's result may come together or one after the other.
    return [codex_task('Tell me when you are halfway, then count the lines of notes.txt.'), say('Waiting.'), _heard, _heard]


@case
def message_default(c: Case):
    c.plain()
    s = claude(c, _main(), SEND)
    sends = s.calls('SendMessage')
    c.check(len(sends) == 1 and is_codex_model(sends[0]['by']) and not sends[0]['error'], 'the mod itself wrote the call that sent the message, and it went')
    c.check('halfway there' in str(sends[0]['input'].get('message') if sends else ''), "the message is Codex's own words")
    c.check('Message: halfway there' in s.result, 'the main session received the message')
    no_claude_spend(c, s)
    c.check(any(LINES in str(call['input'].get('command')) for call in s.calls(COMMAND_ROW)), 'Codex went on working after sending it')


@case
def message_auto(c: Case):
    c.plain()
    s = claude(c, _main(), SEND, mode='auto')
    sends = s.calls('SendMessage')
    c.check(any(call['by'] == '<synthetic>' and not call['error'] and 'halfway there' in str(call['input'].get('message')) for call in sends),
            'the local protocol sent the message, word for word')
    c.check('Message: halfway there' in s.result, 'the main session received the message')
    no_claude_spend(c, s)


@case
def message_auto_allowed(c: Case):
    c.plain()
    s = claude(c, _main(), SEND, mode='auto', extra=('--allowedTools', 'SendMessage'))
    sends = s.calls('SendMessage')
    c.check(len(sends) == 1 and sends[0]['by'] == '<synthetic>' and not sends[0]['error'], 'with the tool allowed by rule, the message goes as in auto mode')
    c.check('Message: halfway there' in s.result, 'the main session received the message')
    no_claude_spend(c, s)


@case
def steer_auto(c: Case):
    c.plain()
    seconds = f'{random.randrange(6, 9)}.{random.randrange(10, 99)}'
    fruit = lambda body: 'BANANA' if 'BANANA' in json.dumps(body.get('input', [])) else 'APPLE'
    # The engine hands the message over at the agent's next tool round, the end of the first sleep: the second
    # keeps Codex's turn going meanwhile, so the message joins that turn.
    codex = [[run(f'sleep {seconds}')], [run('sleep 3')], lambda body: [run(f'echo {fruit(body)}')], lambda body: answer(f'I echoed {fruit(body)}.')]
    main = [codex_task('Sleep, then echo the fruit word, APPLE unless a message says otherwise, and report it.'),
            call('Bash', command=until_running(f'sleep {seconds}'), timeout=60000),
            lambda body: call('SendMessage', to=agent_id(body), message='Change of plan: the fruit word is BANANA.', summary='A change'),
            say('Waiting for the agent.'),
            lambda body: say(f'Its report: {latest(body)}')]
    s = claude(c, main, codex, mode='auto')
    c.check(s.traced('passed on to Codex'), 'the message reached Codex while it was at work, in the turn it was in')
    c.check(s.log.count('passed on to Codex') == 1, "it was passed on once: its row in the agent's transcript was not passed on again")
    echoes = [str(call['input'].get('command')) for call in s.calls(COMMAND_ROW) if 'echo' in str(call['input'].get('command'))]
    c.check(any('BANANA' in e for e in echoes) and not any('APPLE' in e for e in echoes), f'Codex acted on it: it echoed BANANA, not APPLE ({echoes})')
    c.check(not s.traced('Codex turn 2'), 'the message did not also start a second Codex turn that does the task again')
    c.check('BANANA' in s.report(), "Codex's own report says BANANA")


@case
def steer_running_auto(c: Case):
    c.plain()
    # Codex waits on its long command in parts (on Windows of 10 s and 5 s at the least). The message, sent during
    # the first, reaches the agent when its row ends, as Codex answers again; Codex takes it after the part it is
    # in, the command still running.
    taken = []
    def codex(body: dict):
        text = json.dumps(body.get('input', []))
        if 'BANANA' in text:
            taken.append('Process exited' in text)
            return answer('I heard BANANA.')
        return answer('I heard nothing.') if 'Process exited' in text else wait_on(body, 3000)
    main = [codex_task('Run the long command, and say what you hear.'),
            call('Bash', command=until_running(sh('sleep 25', 'sleep 25; echo END')), timeout=60000),
            lambda body: call('SendMessage', to=agent_id(body), message='The fruit word is BANANA.', summary='A word'),
            say('Waiting for the agent.'),
            lambda body: say(f'Its report: {latest(body)}')]
    s = claude(c, main, [[run_for('sleep 25; echo END', 6000)], *[codex] * 8], mode='auto')
    c.check(s.traced('passed on to Codex'), 'the message was passed into the Codex turn in flight')
    c.check(taken[:1] == [False], f'Codex had it while its command still ran ({taken})')
    c.check('BANANA' in s.report(), f"Codex's report says BANANA ({s.report()!r})")


@case
def message_auto_denied(c: Case):
    c.plain()
    codex = [[use('message_parent', message='MUST-NOT-DELIVER')],
             lambda body: answer('DELIVERY-DENIED' if any('Not sent' in one for one in outputs(body)) else 'DELIVERED')]
    s = claude(c, [codex_task('Send a message, and say whether it was delivered.')], codex, mode='auto', extra=('--disallowedTools', 'SendMessage'))
    c.check('DELIVERY-DENIED' in s.report(), 'the native deny is returned to Codex, which can finish normally')
    c.check(not [call for call in s.calls('SendMessage') if call['error'] is False], 'no denied message was delivered')
    no_claude_spend(c, s)


@case
def message_async(c: Case):
    c.plain()
    told, asked = 'Heads up: the API is down, I am working around it.', 'Should I also cover the CLI?'
    # A message and a question Codex sends with its own tools while it works, then its final answer.
    codex = [[use('send_message_to_user_async', namespace='functions', message=told)],
             [use('request_user_input_async', namespace='functions', questions=[{'title': asked, 'options': ['Yes', 'No']}])],
             answer('All done.')]
    s = claude(c, [codex_task('Do the work.', head='@codex model=gpt-6.3-astra')], codex)
    sends = [str(call['input'].get('message')) for call in s.calls('SendMessage') if not call['error']]
    c.check(len(sends) == 2 and told in sends[0] and asked in sends[1], f'both went to the caller, in order, as messages ({sends})')
    heard = json.dumps([r['body'].get('messages', []) for r in s.mocks.asked('anthropic')])
    c.check(told in heard and asked in heard, 'the main session received both')
    c.check(s.report() == 'All done.', f"the agent's result is Codex's final answer alone ({s.report()!r})")


@case
def message_question(c: Case):
    c.plain()
    # A question Codex waits on, with its tool turned on in the person's Codex config.
    asks = use('request_user_input', questions=[{'id': 'db', 'header': 'Database', 'question': 'Which database?',
                                                 'options': [{'label': 'Postgres', 'description': 'p'}, {'label': 'SQLite', 'description': 's'}]}])
    s = claude(c, [codex_task('Pick a database.')], [[asks], lambda body: answer(f'Told: {outputs(body)[-1]}')],
               config='[features]\ndefault_mode_request_user_input = true\n')
    sends = [str(call['input'].get('message')) for call in s.calls('SendMessage') if not call['error']]
    c.check(sends == ['Which database?\n- Postgres\n- SQLite'], f'the question went to the caller, with its options, as a message ({sends})')
    c.check('Passed on to the agent' in s.report(), f'Codex was told so at once, and went on ({s.report()!r})')


@case
def steer_ending_default(c: Case):
    c.plain()
    asked = []
    # The message comes while Codex's model writes its closing words: the engine wakes the agent with it once it has ended.
    ending = lambda body: asked.append(1) or [pause(4), answer('APPLE')]
    main = [codex_task('Name a fruit.'), lambda body: _until(asked) or call('SendMessage', to=agent_id(body), message='Another one, please.', summary='More'), say('Waiting.')]
    s = claude(c, main, [[run('echo first')], ending, *[answer('BANANA')] * 2])
    given = told(s)
    c.check(len(given) == 2 and given[0] == 'Name a fruit.' and 'Another one, please.' in given[1], f'Codex is given the message, not its task again ({given})')
    c.check(s.notified() == ['APPLE', 'BANANA'], f'the agent ends twice, each time with what Codex said to it ({s.notified()})')


@case
def steer_sub(c: Case):
    c.plain()
    seconds, later = f'{random.randrange(6, 9)}.{random.randrange(10, 99)}', f'5.{random.randrange(10, 99)}'
    # Codex alone may give its sub-agents input: a message to one goes to Codex, at work or over. One that comes
    # while its model answers has Codex ask again.
    heard = lambda body: answer(' and '.join(word for word in ('BANANA', 'CHERRY', 'PLUM') if word in json.dumps(body.get('input', []))) or 'Nothing')
    parent = [[use('spawn_agent', namespace='collaboration', message='Wait, then name a fruit.', task_name='picker', fork_turns='none')],
              [use('wait_agent', namespace='collaboration', timeout_ms=30000)], [run(f'sleep {later}')], [run('echo over')], *[heard] * 5]
    sub = [[run(f'sleep {seconds}')], answer('APPLE')]
    write = lambda text: lambda body: call('SendMessage', to=sub_id(c, 'picker'), message=text, summary='A word')
    s = claude(c, [codex_task('Have a sub-agent pick.'), Watch(f'sleep {seconds}').then(write('Say BANANA.')), Watch(f'sleep {later}').then(write('Or CHERRY.')),
                   call('Bash', command='sleep 8', timeout=60000), write('Or PLUM.'), say('Waiting.')],
               {'Have a sub-agent pick.': parent, 'Wait, then name a fruit.': sub})
    c.check(s.notified() == ['BANANA and CHERRY', 'BANANA and CHERRY and PLUM'],
            f'Codex had the message to its sub-agent at work, the one to it once it was done, and, in a turn of its own, the one that came once Codex was over ({s.notified()})')
    asked = [text for r in s.mocks.asked('openai') for text in re.findall(r'A message for your sub-agent (\w+), which only you can pass on to it', json.dumps(r['body'].get('input', [])))]
    c.check(asked and set(asked) == {'picker'}, f'each names the sub-agent it is for ({asked[:2]})')
    sent = [one for one in s.main if one['name'] == 'SendMessage']
    c.check(len(sent) == 3 and all('"success":true' in one['text'] for one in sent), 'the sender is told that each went')
    c.check(s.said(s.page('picker')) == 'APPLE', f"the sub-agent's page holds its own work alone ({s.said(s.page('picker'))!r})")
    c.check(len(codex_threads(c)) == 2, f'and nothing else is started ({len(codex_threads(c))} threads)')
