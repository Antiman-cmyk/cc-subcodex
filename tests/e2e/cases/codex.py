"""Codex at work: a fix, commands that run on, what it shows of its own doings, what context it is given."""
import glob
import json
import os
import re
import shutil
import struct
import subprocess
import sys
import threading
import zlib

from .. import host
from ..harness import COMMAND_ROW, CODEX, MOD, Case, case, claude, codex_task, codex_threads, no_claude_spend, reported
from ..mocks import LINES, agent_id, answer, call, metadata, note, offered, patch, pause, run, run_for, say, script, search, sh, spawn, touch, use, wait_on, wait_subs

FIX = ('*** Begin Patch\n*** Update File: cart.py\n@@\n def total(prices, coupon):\n'
       '-    prices = [p * (1 - coupon) for p in prices]\n     return sum(prices) * (1 - coupon)\n*** End Patch\n')


@case
def fix_auto(c: Case):
    c.git(bug=True)
    s = claude(c, [codex_task('The uncommitted change in cart.py applies the coupon twice. Fix it.')],
               [[note('Fixing the double discount.'), patch(FIX)], [run('cat cart.py')],
                answer('Fixed cart.py: the coupon is applied once, so total([100], 0.1) is 90.')], mode='auto')
    ran = subprocess.run([sys.executable, '-c', 'from cart import total; assert abs(total([100], 0.1) - 90) < 1e-9'], cwd=c.folder, capture_output=True)
    c.check(ran.returncode == 0, 'the fix is really in the workspace (checked here, not taken from the report)')
    c.check('cart.py' in s.report(), 'the result is the closing message')
    edits = [call for call in s.calls('Edit') if str(call['input'].get('file_path', '')).endswith('cart.py')]
    c.check(edits and 'coupon' in str(edits[0]['input'].get('old_string')) and not edits[0].get('error'),
            "the edit is a native Edit row of the change, answered from Codex's diff")
    threads = codex_threads(c)
    c.check(threads and all(t['model'] == CODEX and t['effort'] == 'low' for t in threads), 'Codex ran on the model and effort the call named')
    version = json.load(open(f'{MOD}/.claude-plugin/plugin.json'))['version']
    agents = {r['headers'].get('user-agent', '') for r in s.mocks.asked('openai')}
    c.check(agents and all(agent.endswith(f'(subcodex; {version})') for agent in agents),
            f"Codex was told the mod's version from plugin.json ({sorted(agents)[:1]})")
    # Each of Codex's requests is answered with 100 tokens in and 10 out (mocks.py).
    requests = s.requests()
    c.check(reported(s) == {f'{CODEX}-subcodex': [100 * len(requests), 10 * len(requests)]},
            f"the agent's rows report the tokens of each of Codex's {len(requests)} requests once, under its model ({reported(s)})")
    no_claude_spend(c, s)


@case
def context_default(c: Case):
    c.plain()
    # Claude instruction files: one imported, and a rule; a skill of the person's.
    os.makedirs(f'{c.folder}/.claude/rules', exist_ok=True)
    open(f'{c.folder}/CLAUDE.md', 'w').write('The project codeword is KESTREL-7.\n\n@notes.md\n')
    open(f'{c.folder}/notes.md', 'w').write('The imported codeword is PLOVER-3.\n')
    open(f'{c.folder}/.claude/rules/words.md', 'w').write('The rules codeword is WREN-5.\n')
    os.makedirs(f'{c.home}/.claude/skills/heron-ledger', exist_ok=True)
    open(f'{c.home}/.claude/skills/heron-ledger/SKILL.md', 'w').write('---\nname: heron-ledger\ndescription: Keeps the heron ledger. A test skill.\n---\nWrite HERON.\n')
    # Context of the person's own Codex that Codex inside the mod must not get.
    own = '[mcp_servers.heron_server]\ncommand = "node"\n\n[plugins."heron-docs@openai"]\nenabled = true\n'
    s = claude(c, [codex_task('Say what you were given.')], [answer('Noted.')], config=own)
    first = json.dumps(s.requests()[:1])
    for word in ('KESTREL-7', 'PLOVER-3', 'WREN-5'):
        c.check(word in first, f"Claude's instruction files reach Codex, with imports and rules: `{word}`")
    c.check('heron-ledger' in first, "Claude's skills reach Codex")
    for name in ('heron_server', 'heron-docs', 'imagegen', 'skill-installer'):
        c.check(name not in first, f"none of Codex's own global context: no `{name}`")
    copy = f'{c.home}/.claude/subcodex/codex-home/config.toml'
    c.check(os.path.isfile(copy) and not os.path.islink(copy), "the mod's Codex config is a copy, not a link")
    c.check(not re.search(r'^\[+\s*"?(mcp_servers|plugins|marketplaces|memories|skills|apps|agents)\b', open(copy).read(), re.M), 'and holds no table that is context')
    links = [path for path in glob.glob(f'{c.home}/.claude/subcodex/codex-home/*') if os.path.islink(path) and os.path.realpath(path) == os.path.realpath(f'{c.home}/.codex/config.toml')]
    c.check(not links, "nothing in the mod's Codex home links to the person's config")


@case
def context_excluded(c: Case):
    c.plain()
    open(f'{c.folder}/CLAUDE.md', 'w').write('The project codeword is KESTREL-7.\n')
    os.makedirs(f'{c.home}/.claude', exist_ok=True)
    json.dump({'claudeMdExcludes': ['**/CLAUDE.md']}, open(f'{c.home}/.claude/settings.json', 'w'))
    s = claude(c, [codex_task('Say what you were given.')], [answer('Noted.')])
    asked = json.dumps(s.requests())
    c.check('Say what you were given.' in asked and 'KESTREL-7' not in asked, 'an instruction file the settings exclude does not reach Codex')


@case
def context_elsewhere(c: Case):
    c.git()
    # The session's project: a committed CLAUDE.md, changed since; a skill not committed.
    open(f'{c.folder}/CLAUDE.md', 'w').write('The project codeword is HEAD-OWL-1.\n')
    subprocess.run(['git', 'add', 'CLAUDE.md'], cwd=c.folder, check=True, capture_output=True)
    subprocess.run(['git', '-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-qm', 'notes'], cwd=c.folder, check=True, capture_output=True)
    open(f'{c.folder}/CLAUDE.md', 'w').write('The project codeword is TREE-OWL-2.\n')
    os.makedirs(f'{c.folder}/.claude/skills/tree-only', exist_ok=True)
    open(f'{c.folder}/.claude/skills/tree-only/SKILL.md', 'w').write('---\nname: tree-only\ndescription: A test skill.\n---\nWrite OWL.\n')
    # Another directory, with instructions and a skill of its own.
    elsewhere = os.path.join(c.home, 'elsewhere dir')
    os.makedirs(f'{elsewhere}/.claude/skills/else-only', exist_ok=True)
    open(f'{elsewhere}/CLAUDE.md', 'w').write('The project codeword is ELSE-OWL-3.\n')
    open(f'{elsewhere}/.claude/skills/else-only/SKILL.md', 'w').write('---\nname: else-only\ndescription: A test skill.\n---\nWrite OWL.\n')
    s = claude(c, [codex_task('Say what you were given.', isolation='worktree'),
                   codex_task('Say what you were given.', head=f'> @codex {CODEX}\n> {elsewhere}')],
               [answer('Noted.'), answer('Noted.')])
    asked = [json.dumps(body) for body in s.requests()]
    c.check(len(asked) == 2, f'each agent asked Codex once ({len(asked)})')
    named = json.dumps(os.path.normpath(elsewhere))[1:-1]
    asked.sort(key=lambda text: named in text)
    c.check(asked and re.search(r'worktrees[\\/]+agent-', asked[0]), 'the first worked in its worktree')
    c.check(len(asked) > 1 and named in asked[1], "the second in the directory the @codex quote names")
    for at, text in enumerate(asked):
        c.check('TREE-OWL-2' in text and 'HEAD-OWL-1' not in text and 'ELSE-OWL-3' not in text,
                f"agent {at + 1}: the instruction files are the session's, as loaded in its project")
        c.check('tree-only' in text and 'else-only' not in text, f"agent {at + 1}: the project skills are the session's project's")

def _trusted_hooks(c: Case) -> str:
    """The person's Codex config once they have trusted the hooks of their Codex home, as Codex writes it: a Codex
    server on that home lists the hooks and records each one's trust (`hooks.state`). On Windows, where Codex takes
    the home folder from Windows itself, the server is given the case's Codex home."""
    env = {**os.environ, 'HOME': c.home}
    env.pop('CODEX_HOME', None)
    if host.WINDOWS:
        env.update({'USERPROFILE': c.home, 'CODEX_HOME': os.path.join(c.home, '.codex')})
    server = subprocess.Popen([shutil.which('codex') or 'codex', 'app-server'], cwd=c.folder, env=env, stdin=subprocess.PIPE,
                              stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True, encoding='utf-8')
    timer = threading.Timer(60, server.kill)
    timer.start()

    def ask(n: int, method: str, params: dict) -> dict:
        server.stdin.write(json.dumps({'id': n, 'method': method, 'params': params}) + '\n')
        server.stdin.flush()
        for line in server.stdout:
            message = json.loads(line)
            if message.get('id') == n:
                return message
        raise RuntimeError(f'codex app-server ended before it answered {method}')

    try:
        ask(1, 'initialize', {'clientInfo': {'name': 'subcodex-tests', 'version': '0'}, 'capabilities': {'experimentalApi': True}})
        server.stdin.write(json.dumps({'method': 'initialized'}) + '\n')
        hooks = [hook for entry in ask(2, 'hooks/list', {'cwds': [c.folder]})['result']['data'] for hook in entry['hooks']]
        trust = {hook['key']: {'trusted_hash': hook['currentHash']} for hook in hooks}
        ask(3, 'config/batchWrite', {'edits': [{'keyPath': 'hooks.state', 'value': trust, 'mergeStrategy': 'upsert'}]})
    finally:
        timer.cancel()
        server.kill()
        server.wait()
    return open(f'{c.home}/.codex/config.toml', encoding='utf-8').read()


@case
def hooks_default(c: Case):
    c.plain()
    marker = os.path.join(c.folder, 'hooked.txt')
    os.makedirs(f'{c.home}/.codex', exist_ok=True)
    hook = {'type': 'command', 'command': f'echo hooked > "{marker}"'}
    json.dump({'hooks': {'PreToolUse': [{'matcher': '', 'hooks': [hook]}]}}, open(f'{c.home}/.codex/hooks.json', 'w'))
    s = claude(c, [codex_task('Count the lines of notes.txt.')], [[run(LINES)], answer('notes.txt has 3 lines.')], config=_trusted_hooks(c))
    c.check(s.report() == 'notes.txt has 3 lines.', f'the agent ran ({s.report()!r})')
    c.check(os.path.exists(marker), "a hook of the person's Codex home ran before Codex's command: the trust they gave it in Codex holds")
    c.check("[Codex's PreToolUse hook" not in s.said(), "the hook's run, which said nothing, is no line")


@case
def hooks_blocking_default(c: Case):
    c.plain()
    target = os.path.join(c.folder, 'made.txt')
    os.makedirs(f'{c.home}/.codex', exist_ok=True)
    hook = {'type': 'command', 'command': 'exit 1', 'onFailure': 'block'}
    json.dump({'hooks': {'PreToolUse': [{'matcher': '', 'hooks': [hook]}]}}, open(f'{c.home}/.codex/hooks.json', 'w'))
    s = claude(c, [codex_task('Create made.txt.')], [[run(touch(target))], answer('A hook of yours blocked it.')], config=_trusted_hooks(c))
    c.check(not os.path.exists(target), "the person's failing hook blocked Codex's command")
    lines = [line for line in s.said().split('[Codex') if line.startswith("'s PreToolUse hook blocked")]
    c.check(lines and 'error: hook exited with code 1' in lines[0] and 'block continuation' in lines[0],
            f"the blocked run is a line, with what Codex said of it ({lines[:1]})")
    c.check(s.report() == 'A hook of yours blocked it.', f'the result is the closing message ({s.report()!r})')


def _red_png(path: str) -> None:
    raw = b''.join(b'\x00' + bytes((255, 0, 0)) * 64 for _ in range(64))
    chunk = lambda kind, data: struct.pack('>I', len(data)) + kind + data + struct.pack('>I', zlib.crc32(kind + data) & 0xffffffff)
    open(path, 'wb').write(b'\x89PNG\r\n\x1a\n' + chunk(b'IHDR', struct.pack('>IIBBBBB', 64, 64, 8, 2, 0, 0, 0))
                           + chunk(b'IDAT', zlib.compress(raw)) + chunk(b'IEND', b''))


@case
def long_command_default(c: Case):
    c.plain()
    # Longer than a hook's own time: the row waits for the command, with the timer that would answer it early pending.
    command = sh('sleep 15; echo SLEPT', 'Start-Sleep -Seconds 15; echo SLEPT')
    s = claude(c, [codex_task('Sleep 15 seconds, then say so.')], [[run_for(command, 30000)], answer('Slept.')])
    rows = [call for call in s.calls(COMMAND_ROW) if 'SLEPT' in str(call['input'].get('command'))]
    c.check(len(rows) == 1 and rows[0]['error'] is False and 'SLEPT' in rows[0]['text'], f"the row ends with the command's output, not an error ({rows})")
    c.check(s.report() == 'Slept.', f"the result is Codex's closing message ({s.report()!r})")


@case
def background_command_default(c: Case):
    c.plain()
    # Codex stops waiting on its command after 2 s (on Windows after 10 s at the least) and says something, then
    # waits on it to its end, which comes less than 10 s later: the row of a longer wait has another title.
    command = sh('for i in 1 2 3; do echo tick $i; sleep 2; done; echo END', '1..3 | ForEach-Object { echo "tick $_"; Start-Sleep -Seconds 5 }; echo END')
    s = claude(c, [codex_task('Tick three times.')], [[run_for(command, 2000)], lambda body: [note('It ticks.'), *wait_on(body, 30000)], answer('Ticked.')])
    rows = [call for call in s.calls(COMMAND_ROW) if 'tick' in str(call['input'].get('command'))]
    c.check(len(rows) == 2, f'the command has two rows ({rows})')
    if len(rows) != 2:
        return
    first, end = rows
    c.check(first['error'] is False and 'Still running: Codex went on' in first['text'] and 'END' not in first['text'],
            f"the first ends once Codex says something, before the command ends ({first['text']!r})")
    c.check(end['input'].get('description') == "How Codex's command ended" and end['error'] is False and 'tick 3' in end['text'] and 'END' in end['text'],
            f"the second shows how it ended, with all its output ({end})")
    c.check(s.report() == 'Ticked.', f"the result is Codex's closing message ({s.report()!r})")


@case
def waited_command_default(c: Case):
    c.plain()
    # Codex looks at its running command once more (for 5 s at the least), says something, then waits on it to its end.
    command = sh('for i in 1 2 3 4 5 6 7 8 9 10 11; do echo tick $i; sleep 2; done; echo END',
                 '1..6 | ForEach-Object { echo "tick $_"; Start-Sleep -Seconds 6 }; echo END')
    s = claude(c, [codex_task('Tick for a while.')],
               [[run_for(command, 2000)], lambda body: wait_on(body, 5000),
                lambda body: [note('It still ticks.'), *wait_on(body, 60000)], answer('Ticked.')])
    rows = [call for call in s.calls(COMMAND_ROW) if 'tick' in str(call['input'].get('command'))]
    c.check(len(rows) == 2, f'the command has two rows ({rows})')
    if len(rows) != 2:
        return
    first, again = rows
    c.check('Still running: Codex went on' in first['text'] and 'tick 3' in first['text'] and 'END' not in first['text'],
            f"the first stays while Codex only looks at the command, and ends once Codex says something ({first['text']!r})")
    c.check(str(again['input'].get('description')).startswith('Wait for ') and again['error'] is False and 'END' in again['text'],
            f'the command gets a row again when nothing else comes, which shows how it ended ({again})')
    c.check(s.report() == 'Ticked.', f"the result is Codex's closing message ({s.report()!r})")


@case
def outputs_default(c: Case):
    c.plain()
    _red_png(f'{c.folder}/red.png')
    image = os.path.realpath(f'{c.folder}/red.png')
    parent = [[note('I am about to look at the image, wait a second, and have a sub-agent count the lines.'), script(f'image(await tools.view_image({json.dumps({"path": image})}))')],
              [use('sleep', namespace='clock', duration_ms=1000)],
              [spawn('counter', 'Run wc -l notes.txt.')],
              [wait_subs()],
              answer('red, 3')]
    sub = [[run(LINES)], answer('notes.txt has 3 lines.')]
    s = claude(c, [codex_task('Look at red.png, wait, count the lines of notes.txt with a sub-agent.')],
               {'Look at red.png': parent, 'Run wc -l notes.txt.': sub})
    said = s.said()
    c.check('[Codex looked at the image' in said and 'red.png' in said, 'looking at an image is a line')
    c.check('[Codex waited' in said, 'waiting is a line')
    c.check('[Codex started sub-agent counter (' in said, "a sub-agent's start is a line")
    c.check(not any(LINES in str(call['input'].get('command')) for call in s.calls(COMMAND_ROW)), "the sub-agent's own command is not among Codex's rows")
    c.check(s.report() == 'red, 3', f"the result is the final answer alone, not what Codex said along the way, nor the mod's lines ({s.report()!r})")


@case
def search_default(c: Case):
    c.plain()
    s = claude(c, [codex_task('Search the web for the latest stable release of Python.')],
               # A web search runs on the server, within one response: the answer comes with it.
               [[search('latest stable Python release'), answer('The latest stable release is Python 3.14.')]])
    lines = [line for line in s.said().split('[Codex ') if line.startswith('searched the web')]
    c.check(lines and 'latest stable Python release' in lines[0], 'a web search is a line that names what was searched for')
    c.check(re.search(r'3\.\d+', s.report()), 'and Codex answered')


@case
def held_default(c: Case):
    c.plain()
    s = claude(c, [codex_task('Explain what the overflow in parse.c makes possible.')],
               # The service holds the response back for a safety check, then lets it go.
               [[metadata(type='safety_buffering', use_cases=['cyber'], reasons=['policy-check'], retry_model='mock-faster'),
                 metadata(type='safety_buffering_released'), answer('It lets a long name overwrite the return address.')]])
    said = s.said()
    lines = [line for line in said.split("[Codex's service ") if line.startswith('is holding back')]
    c.check(lines and all(word in lines[0] for word in (CODEX, 'cyber', 'policy-check', 'mock-faster')),
            f'a safety check holding the response back is a line, with its model, use cases, reasons and faster model ({lines[:1]})')
    c.check(f"[Codex's service released the response of {CODEX}]" in said, 'its release is a line')
    c.check(s.report() == 'It lets a long name overwrite the return address.', f'and Codex answered ({s.report()!r})')


@case
def fast_default(c: Case):
    c.plain()
    parent = [[spawn('counter', 'Count the lines of notes.txt.')],
              [wait_subs()],
              answer('Counted.')]
    sub = [[run(LINES)], answer('notes.txt has 3 lines.')]
    s = claude(c, [codex_task('Count the lines of notes.txt with a sub-agent.', head=f'> @codex {CODEX} fast')],
               {'with a sub-agent': parent, 'Count the lines of notes.txt.': sub})
    c.check(s.report() == 'Counted.', f"the result is Codex's own closing message (got {s.report()!r})")
    tiers = [body.get('service_tier') for body in s.requests()]
    c.check(len(tiers) > len(s.requests('')) and set(tiers) == {'priority'},
            f"Codex's requests, its sub-agent's too, ask for the Fast tier ({tiers})")


@case
def persistent_effort(c: Case):
    c.plain()
    # The person's Codex model cache: a listed model that offers persistent effort, one that does not, a hidden one that does.
    levels = lambda *names: [{'effort': name, 'description': ''} for name in names]
    os.makedirs(f'{c.home}/.codex', exist_ok=True)
    json.dump({'models': [{'slug': 'gpt-long', 'visibility': 'list', 'supported_reasoning_levels': levels('low', 'persistent')},
                          {'slug': CODEX, 'visibility': 'list', 'supported_reasoning_levels': levels('low', 'ultra')},
                          {'slug': 'gpt-hidden', 'visibility': 'hide', 'supported_reasoning_levels': levels('low', 'persistent')}]},
              open(f'{c.home}/.codex/models_cache.json', 'w'))
    s = claude(c, [codex_task('Report that you are done.', head=f'> @codex {CODEX} persistent')], [answer('Done.')])
    # The agent types are listed in the main session's first request, one line each.
    listed = re.search(r'- subcodex:codex: (.*?)\\n', json.dumps(s.mocks.asked('anthropic')[0]['body']))
    told = listed.group(1) if listed else ''
    c.check('The level `persistent`, on gpt-long, has Codex' in told and 'gpt-hidden' not in told,
            "the agent's description names persistent effort on the listed models that offer it")
    c.check('the overall goal, what Codex is to deliver, and the criteria' in told,
            "it tells Claude to agree on the goal, the delivery and its criteria before such a task")
    threads = codex_threads(c)
    c.check(threads and all(t['effort'] == 'persistent' for t in threads), f"Codex ran at persistent effort ({[t['effort'] for t in threads]})")


# The tools Codex offers the models of its catalog, by name (a tool with none by its type), in their namespace
# where it is not `functions`; code mode's `exec` lists more, named alike. A tool not here fails `offered_tools`.
KNOWN_TOOLS = {
    'exec', 'wait', 'exec_command', 'write_stdin', 'apply_patch', 'view_image', 'list_agent_models',
    'list_mcp_resources', 'list_mcp_resource_templates', 'read_mcp_resource', 'tool_search', 'web_search',
    'request_user_input_async', 'send_message_to_user_async', 'clock.sleep', 'clock__curr_time',
    'collaboration.followup_task', 'collaboration.interrupt_agent', 'collaboration.list_agents', 'collaboration.send_message',
    'collaboration.spawn_agent', 'collaboration.wait_agent',
}


def _known(body: dict) -> set[str]:
    """The tools of one request to Codex's model, those of its scripts too."""
    tools = offered(body)
    return {*tools, *re.findall(r'^### `([^`]+)`', tools.get('exec', ''), re.M)}


@case
def said_at_once(c: Case):
    c.plain()
    s = claude(c, [codex_task('Go.')], [[note('First I look.'), pause(3), search('the weather'), pause(3), run('echo hi')], answer('All done.')])
    words = next((r for r in s.rows if r['text'] == 'First I look.'), None)
    line = next((r for r in s.rows if r['text'].startswith('[Codex searched the web')), None)
    command = s.calls(COMMAND_ROW)[0]
    c.check(words and line and words['at'] + 2 < line['at'], 'what Codex says is a row of its own once it is said, seconds before what it does next')
    c.check(line and line['at'] + 2 < command['at'], 'so is the line about its search, before the command that comes next')
    c.check(reported(s) == {f'{CODEX}-subcodex': [200, 20]}, f"Codex's tokens are reported once ({reported(s)})")
    c.check(s.report() == 'All done.', f"the result is Codex's closing message ({s.report()!r})")
    no_claude_spend(c, s)


@case
def said_last(c: Case):
    c.plain()
    # The agent's result is Codex's closing message, though it says something after it; what it said last where it gives none.
    s = claude(c, [codex_task('Go.'), say('Waiting.'), lambda body: call('SendMessage', to=agent_id(body), message='Once more.', summary='More'), say('Waiting.')],
               [[answer('All done.'), note('One more thing.')], note('Only this.')])
    c.check(s.notified() == ['All done.', 'Only this.'], f'each result is the message that counts ({s.notified()})')
    c.check(s.said() == 'All done.\nOne more thing.\nOnly this.', f'each message is on the page once ({s.said()!r})')


@case
def said_last_foreground(c: Case):
    c.plain()
    # The same where the session waits for the agent.
    s = claude(c, [codex_task('Go.', run_in_background=False)], [[answer('All done.'), note('One more thing.')]])
    result = s.main[0]['text']
    c.check('All done.' in result and 'One more thing.' not in result, f'the call that waited has the closing message ({result[-300:]!r})')


@case
def offered_tools(c: Case):
    c.plain()
    # Every model Codex's own catalog lists, one agent each.
    os.makedirs(f'{c.home}/.codex', exist_ok=True)
    listed = subprocess.run([shutil.which('codex') or 'codex', 'debug', 'models', '--bundled'], capture_output=True, text=True,
                            env={**os.environ, 'CODEX_HOME': f'{c.home}/.codex'})
    catalog = [one for one in json.loads(listed.stdout or '{}').get('models', []) if one.get('visibility') == 'list']
    models = [one['slug'] for one in catalog]
    c.check(models, f"Codex's catalog lists models ({listed.stderr.strip()[-300:]})")
    known = re.findall(r"'(\w+)'", re.search(r'LEVELS = \[(.*?)\]', open(os.path.join(MOD, 'hooks', 'config.ts'), encoding='utf-8').read())[1])
    levels = {level['effort'] for one in catalog for level in one.get('supported_reasoning_levels', [])}
    c.check(levels and levels <= set(known), f'the mod knows each level of effort in it ({sorted(levels - set(known))} not: they would be read as models)')
    s = claude(c, [codex_task('Report that you are done.', model=model) for model in models])
    by_model = {}
    for body in s.requests():
        by_model.setdefault(body.get('model'), set()).update(_known(body))
    c.check(set(models) <= set(by_model), f'each model was asked ({sorted(set(models) - set(by_model))} not)')
    new = {model: sorted(tools - KNOWN_TOOLS) for model, tools in by_model.items() if tools - KNOWN_TOOLS}
    c.check(not new, f'Codex offers no tool the mod is not checked against ({new}): see what Codex sends when one is used, '
                     'and how the mod shows it, then add it to KNOWN_TOOLS')
