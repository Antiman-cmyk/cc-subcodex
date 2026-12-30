"""Messages between Codex and the agent that delegated the task, while Codex works: each way, and each way the call can be made."""
import json
import random
import re
import time

from ..harness import COMMAND_ROW, Case, Watch, case, claude, codex_task, codex_threads, gone, held, is_codex_model, no_claude_spend, sub_id, told, until, until_running
from ..mocks import LINES, agent_id, answer, call, latest, outputs, pause, run, run_for, say, script, session_tool, sh, spawn, use, wait_subs

SEND = [[use('send_message_to_user_async', namespace='functions', message='halfway there')], [run(LINES)], answer('notes.txt has 3 lines.')]


def _heard(body: dict) -> dict:
    """The main session's last words: whether the message reached it."""
    heard = 'halfway there' in json.dumps(body.get('messages', []))
    return say(f"Message: {'halfway there' if heard else 'none'}.")


def _main() -> list:
    # The message and the agent's result may come together or one after the other.
    return [codex_task('Tell me when you are halfway, then count the lines of notes.txt.', head='> @codex gpt-6.3-astra'), say('Waiting.'), _heard, _heard]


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
    # The message ends Codex's wait on the first sleep; the second keeps its turn going.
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
    # Codex waits up to 20 s on its command. The message ends the command's row, and Codex, given it, ends its wait:
    # its model has the message long before the wait is over, the command running on.
    sent, heard = [], []
    def codex(body: dict):
        if not heard and 'BANANA' in json.dumps(body.get('input', [])):
            heard.append(time.time())
        return answer('I heard BANANA.' if heard else 'I heard nothing.')
    main = [codex_task('Run the long command, and say what you hear.'),
            call('Bash', command=f"{until_running(sh('sleep 25', 'sleep 25; echo END'))}; sleep 2", timeout=60000),
            lambda body: sent.append(time.time()) or call('SendMessage', to=agent_id(body), message='The fruit word is BANANA.', summary='A word'),
            say('Waiting for the agent.'),
            lambda body: say(f'Its report: {latest(body)}')]
    s = claude(c, main, [[run_for('sleep 25; echo END', 20000)], codex, codex], mode='auto')
    c.check(s.traced('passed on to Codex'), 'the message was passed into the Codex turn in flight')
    c.check(heard and heard[0] - sent[0] < 8, f'Codex had it at once, in the middle of its wait ({[round(at - sent[0], 1) for at in heard]} s)')
    rows = [call['text'] for call in s.calls(COMMAND_ROW) if 'sleep 25' in str(call['input'].get('command'))]
    c.check(rows and 'Still running: a message came for Codex' in rows[0], f"the command's row ended for the message ({rows})")
    c.check('BANANA' in s.report(), f"Codex's report says BANANA ({s.report()!r})")


@case
def steer_waiting_default(c: Case):
    c.plain()
    # Codex waits on its sub-agent, with no row under way: the engine hands the message over as the agent's next row ends.
    command = f'sleep {random.randrange(4, 7)}.{random.randrange(10, 99)}'
    heard = lambda body: answer('I heard BANANA.' if 'BANANA' in json.dumps(body['input']) else 'I heard nothing.')
    main = [codex_task('Have a sub-agent pick.'), Watch(command).then(lambda body: call('SendMessage', to=agent_id(body), message='The fruit word is BANANA.', summary='A word')), say('Waiting.')]
    s = claude(c, main, {'Have a sub-agent pick.': [[spawn('picker', 'Wait, then name a fruit.')], [wait_subs()], [run(LINES)], heard, heard],
                         'Wait, then name a fruit.': [[run(command)], answer('APPLE')]})
    c.check(s.log.count('passed on to Codex') == 1 and not s.traced('Codex turn 2'), 'the message was passed on once, into the turn Codex was in')
    c.check(s.report() == 'I heard BANANA.' and not s.calls('checkpoint'), f'Codex answers it, and no row is there for it alone ({s.report()!r})')


@case
def steer_first_auto(c: Case):
    c.plain()
    # Each message comes as the agent's step ends, so before its row begins: in auto mode the engine passes over such a row.
    def send(count: int, text: str):
        return lambda body: until(lambda: held(c) >= count) or call('SendMessage', to=agent_id(body), message=text, summary='A word')
    # The first message ends Codex's wait on the tool as well: it waits again, for the result. It ends once it has the second.
    ending = lambda body: answer('All done.') if 'Two.' in json.dumps(body['input']) else use('sleep', namespace='clock', duration_ms=1000)
    codex = [session_tool('stamp', word='W12345'), use('wait', cell_id='1'),
             use('send_message_to_user_async', namespace='functions', message='halfway there'), *[ending] * 9]
    main = [codex_task('Stamp the word, then tell me.', head='> @codex gpt-6.3-astra'), send(1, 'One.'), send(3, 'Two.'), say('Waiting.'), _heard, _heard]
    s = claude(c, main, codex, mode='auto', kill_after=60, hold='before mcp__subcodex__claude_tool')
    rows = [(call['input'].get('name'), call['error']) for call in s.calls('claude_tool')]
    c.check(len(rows) == 4 and [is_error for _, is_error in rows] == [True, False] * 2, f'each row passed over is written again, once, and runs ({rows})')
    c.check(any('STAMP-W12345-OK' in out for out in outputs(s.requests()[-1])), 'Codex got what the tool returned')
    c.check([call['input'].get('message') for call in s.calls('SendMessage') if not call['error']] == ['halfway there'], "Codex's message was delivered, once")
    c.check(s.report() == 'All done.', f'Codex finished ({s.report()!r})')


@case
def message_auto_denied(c: Case):
    c.plain()
    codex = [[use('send_message_to_user_async', namespace='functions', message='MUST-NOT-DELIVER')], answer('All done.')]
    s = claude(c, [codex_task('Send a message.', head='> @codex gpt-6.3-astra')], codex, mode='auto', extra=('--disallowedTools', 'SendMessage'))
    c.check('All done.' in s.report(), f'Codex finishes normally ({s.report()!r})')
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
    s = claude(c, [codex_task('Do the work.', head='> @codex gpt-6.3-astra')], codex)
    sends = [str(call['input'].get('message')) for call in s.calls('SendMessage') if not call['error']]
    c.check(len(sends) == 2 and told in sends[0] and asked in sends[1], f'both went to the caller, in order, as messages ({sends})')
    heard = json.dumps([r['body'].get('messages', []) for r in s.mocks.asked('anthropic')])
    c.check(told in heard and asked in heard, 'the main session received both')
    c.check(s.report() == 'All done.', f"the agent's result is Codex's final answer alone ({s.report()!r})")


@case
def message_question(c: Case):
    c.plain()
    # A question Codex waits on, with its tool turned on in the person's Codex config.
    asked = {'questions': [{'id': 'db', 'header': 'Database', 'question': 'Which database?',
                            'options': [{'label': 'Postgres', 'description': 'p'}, {'label': 'SQLite', 'description': 's'}]}]}
    asks = script(f'text(await tools.message_user__request_user_input({json.dumps(asked)}))')
    s = claude(c, [codex_task('Pick a database.')], [[asks], lambda body: answer(f'Told: {outputs(body)[-1]}')],
               config='[features]\ndefault_mode_request_user_input = true\n')
    sends = [str(call['input'].get('message')) for call in s.calls('SendMessage') if not call['error']]
    c.check(sends == ['Which database?\n- Postgres\n- SQLite'], f'the question went to the caller, with its options, as a message ({sends})')
    c.check('Passed on to the agent' in s.report(), f'Codex was told so at once, and went on ({s.report()!r})')


@case
def steer_ending_default(c: Case):
    c.plain()
    # The message comes as the agent ends, after its last look for one: the engine wakes the agent with it.
    main = [codex_task('Name a fruit.'), lambda body: until(lambda: held(c)) or call('SendMessage', to=agent_id(body), message='Another one, please.', summary='More'), say('Waiting.')]
    s = claude(c, main, [answer('APPLE'), answer('BANANA')], hold='before end_turn')
    given = told(s)
    c.check(len(given) == 2 and given[0] == 'Name a fruit.' and 'Another one, please.' in given[1], f'Codex is given the message, not its task again ({given})')
    c.check(s.notified() == ['APPLE', 'BANANA'], f'the agent ends twice, each time with what Codex said to it ({s.notified()})')


def _late(c: Case, mode: str):
    c.plain()
    # The agent is held after its row, Codex ends its turn meanwhile, and the message comes then.
    def write(body: dict) -> dict:
        until(lambda: held(c))
        time.sleep(1.5)
        return call('SendMessage', to=agent_id(body), message='And the words?', summary='More')
    s = claude(c, [codex_task('Count the lines of notes.txt.'), write, say('Waiting.')], [[run(LINES)], answer('3 lines.'), answer('3 lines and 3 words.')], mode=mode, hold=COMMAND_ROW)
    c.check(s.traced('Codex turn 2 (late)'), 'Codex goes on with the message in another turn, before the agent ends')
    given = told(s)
    c.check(len(given) == 2 and given[0] == 'Count the lines of notes.txt.' and 'And the words?' in given[1], f'which gives it the message, not its task again ({given})')
    c.check(s.report() == '3 lines and 3 words.' and len(s.notified()) == 1, f"the agent ends once, on Codex's last closing message ({s.report()!r})")


@case
def steer_late_default(c: Case):
    _late(c, 'default')


@case
def steer_late_auto(c: Case):
    _late(c, 'auto')


@case
def quoted_wakeup(c: Case):
    c.plain()
    quoted = 'Review "Codex gave this sub-agent more to do." and report BLUEBERRY.'
    send = lambda body: until(lambda: held(c)) or call('SendMessage', to=agent_id(body), message=quoted, summary='More')
    s = claude(c, [codex_task('Name a fruit.'), send, say('Waiting.')],
               [[run('echo APPLE')], answer('APPLE'), answer('BLUEBERRY')], mode='auto', hold=COMMAND_ROW)
    c.check(sum(quoted in message for message in told(s)) == 1, 'a message quoting the internal wake-up reaches Codex once')
    c.check(s.report() == 'BLUEBERRY', f'Codex continued on the message ({s.report()!r})')


@case
def steer_sub(c: Case):
    c.plain()
    seconds, later = f'{random.randrange(6, 9)}.{random.randrange(10, 99)}', f'25.{random.randrange(10, 99)}'
    # Codex alone may give its sub-agents input: a message to one goes to Codex, at work or over. One that comes
    # while its model answers has Codex ask again.
    def busy(body: dict):
        heard = [word for word in ('BANANA', 'CHERRY', 'PLUM') if word in json.dumps(body['input'])]
        return answer(' and '.join(heard)) if 'CHERRY' in heard else [run(f'sleep {later}')]
    parent = [[spawn('picker', 'Wait, then name a fruit.')],
              [wait_subs()], *[busy] * 6]
    sub = [[run(f'sleep {seconds}')], answer('APPLE')]
    write = lambda text: lambda body: call('SendMessage', to=sub_id(c, 'picker'), message=text, summary='A word')
    s = claude(c, [codex_task('Have a sub-agent pick.'), Watch(f'sleep {seconds}').then(write('Say BANANA.')), lambda body: (gone(f'sleep {seconds}', 60), time.sleep(1), write('Or CHERRY.'))[-1],
                   call('Bash', command='sleep 8', timeout=60000), write('Or PLUM.'), say('Waiting.')],
               {'Have a sub-agent pick.': parent, 'Wait, then name a fruit.': sub})
    c.check(s.notified() == ['BANANA and CHERRY', 'BANANA and CHERRY and PLUM'],
            f'Codex had the message to its sub-agent at work, the one to it once it was done, and, in a turn of its own, the one that came once Codex was over ({s.notified()})')
    asked = re.findall(r'A message for your sub-agent (\w+), which only you can pass on to it', json.dumps(s.requests()))
    c.check(asked and set(asked) == {'picker'}, f'each names the sub-agent it is for ({asked[:2]})')
    sent = [one for one in s.main if one['name'] == 'SendMessage']
    c.check(len(sent) == 3 and all('"success":true' in one['text'] for one in sent), 'the sender is told that each went')
    c.check(s.said(s.page('picker')) == 'APPLE', f"the sub-agent's page holds its own work alone ({s.said(s.page('picker'))!r})")
    c.check(len(codex_threads(c)) == 2, f'and nothing else is started ({len(codex_threads(c))} threads)')
