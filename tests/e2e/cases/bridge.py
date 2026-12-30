"""Codex calling a tool the Claude session has connected (the tests' fixture tools): run directly,
refused by a deny rule (one on its argument too), and pictures passed on, large ones too."""
import base64
import json
import random
import struct
import zlib

from ..harness import COMMAND_ROW, STAMP, Case, case, claude, codex_task, codex_threads
from ..mocks import answer, outputs, pause, run_for, script, session_tool, spawn, wait_subs

# The namespace Codex is given the fixture's tools in, and its picture tool.
STAMP_NAMESPACE = 'claude_subcodex-fixture'
PICTURE = 'mcp__subcodex-fixture__picture'
POSTER = 'mcp__subcodex-fixture__poster'
# The fixture's picture, as its tool returns it.
RED = 'iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAIAAABLbSncAAAAEUlEQVR4nGO4IyKCFTEMLQkAmD9BAZzFjLYAAAAASUVORK5CYII='


def _bridge(c: Case, extra: tuple = (), mode: str = 'default') -> tuple:
    c.plain()
    word = f'W{random.randrange(10000, 99999)}'
    codex = [[session_tool('stamp', word=word)],
             lambda body: answer(f'The stamp tool returned: {(outputs(body) or ["nothing"])[-1]}')]
    s = claude(c, [codex_task('Call the Claude session\'s stamp tool and report what it returned.')], codex, mode=mode, extra=extra)
    return s, f'STAMP-{word}-OK'


def _ran(s, stamp: str) -> bool:
    return any(stamp in call['text'] for call in s.calls('claude_tool') if call['input'].get('name') == STAMP)


def _offered(c: Case) -> bool:
    """Whether the thread was given the fixture's tools in their namespace, to be loaded when Codex looks for them."""
    spaces = [tool for thread in codex_threads(c) for tool in thread['tools'] if tool.get('name') == STAMP_NAMESPACE]
    return bool(spaces) and all(tool.get('deferLoading') for space in spaces for tool in space.get('tools', []))


@case
def bridge_runs(c: Case):
    s, stamp = _bridge(c)
    c.check(_offered(c), "Codex was given the session's tools, deferred, in a namespace of their connection")
    c.check(_ran(s, stamp), 'no rule speaks of the tool, and it ran at once: its result is on the row')
    c.check(any(stamp in out for out in outputs(s.requests()[-1])), 'and its result went back to Codex')
    c.check(not s.calls('approve'), 'no one was asked first')
    c.check(stamp in s.report(), 'Codex used what the tool returned')


@case
def bridge_auto(c: Case):
    s, stamp = _bridge(c, mode='auto')
    c.check(_ran(s, stamp), 'in auto mode too the tool ran at once')
    claude_rows = [r.get('name') for r in s.rows if str(r.get('by', '')).startswith('claude-')]
    c.check(claude_rows == [], f'no Claude request in the agent ({claude_rows})')
    c.check(stamp in s.report(), 'Codex used what the tool returned')


@case
def bridge_sub(c: Case):
    c.plain()
    # A sub-agent of Codex's own that starts with Codex's context has the session's tools too.
    parent = [[spawn('stamper', 'Get a stamp.', fork='all')],
              [wait_subs()], answer('My sub-agent has a stamp.')]
    sub = [[session_tool('stamp', word='W1')], lambda body: answer(f'The stamp tool returned: {outputs(body)[-1]}')]
    s = claude(c, [codex_task('Have a sub-agent get a stamp.')], {'Task name: /root/stamper': sub, 'Have a sub-agent': parent})
    page = s.page('stamper')
    c.check(['STAMP-W1-OK' in call['text'] for call in s.calls('claude_tool', page)] == [True] and not s.calls('claude_tool'), "its call is a row of its own page, not of Codex's")
    c.check('STAMP-W1-OK' in s.said(page), f'and it had the result ({s.said(page)!r})')


@case
def bridge_beside_command(c: Case):
    c.plain()
    # Codex starts a long command and, further on in the same response, calls the session's tool: it waits on both.
    codex = [[run_for('sleep 15; echo END', 2000), pause(1), session_tool('stamp', word='W1')], answer('Both are started.')]
    s = claude(c, [codex_task('Start the long command, and stamp W1.')], codex)
    rows = s.calls(COMMAND_ROW)
    c.check(_ran(s, 'STAMP-W1-OK') and rows and 'Still running' in rows[0]['text'], "the tool ran while the command still did: the command's row made way for it")


@case
def bridge_denied_by_rule(c: Case):
    s, stamp = _bridge(c, extra=('--disallowedTools', STAMP))
    c.check(not _ran(s, stamp), "a deny rule of the person's still refuses the tool: it did not run")
    c.check(stamp not in s.report(), 'and Codex has no result of it')


@case
def bridge_denied_by_argument_rule(c: Case):
    s, stamp = _bridge(c, extra=('--settings', json.dumps({'permissions': {'deny': [f'{STAMP}(word:W*)']}})))
    c.check(not _ran(s, stamp), "a deny rule of the person's on the tool's argument refuses the call it covers: it did not run")
    c.check('The Claude session did not allow this call: Permission to use' in s.report(), f'and Codex is told so, with the reason ({s.report()!r})')


@case
def bridge_picture(c: Case):
    c.plain()
    codex = [[session_tool('picture')],
             lambda body: answer('red' if RED in ''.join(outputs(body)) else 'no picture came')]
    s = claude(c, [codex_task("Call the Claude session's picture tool and say what color the picture is.")], codex)
    rows = [call for call in s.calls('claude_tool') if call['input'].get('name') == PICTURE]
    c.check(rows and 'went to Codex' in rows[0]['text'], 'the tool ran, and its row says its picture went to Codex')
    c.check(s.report() == 'red', f'the picture itself reached Codex, as an image with the result ({s.report()[:80]!r})')


def _png(side: int) -> bytes:
    """A PNG of random pixels, `side` by `side`, stored without compression."""
    rows = b''.join(b'\0' + random.randbytes(side * 3) for _ in range(side))
    chunk = lambda kind, data: struct.pack('>I', len(data)) + kind + data + struct.pack('>I', zlib.crc32(kind + data))
    return (b'\x89PNG\r\n\x1a\n' + chunk(b'IHDR', struct.pack('>IIBBBBB', side, side, 8, 2, 0, 0, 0))
            + chunk(b'IDAT', zlib.compress(rows, 0)) + chunk(b'IEND', b''))


@case
def bridge_poster(c: Case):
    c.plain()
    # Four pictures in one result, each over 4 MiB as base64 (more than the engine takes in one write to the
    # server's stdin), together over the 16 MiB it holds waiting to be written.
    paths = [f'poster-{n}.png' for n in range(4)]
    data = []
    for path in paths:
        poster = _png(1100)
        open(f'{c.folder}/{path}', 'wb').write(poster)
        data.append(base64.b64encode(poster).decode())

    # The script measures them: Codex itself shows its model only so many characters of pictures.
    look = f'for (const part of (await tools.claude_subcodex_fixture__poster({json.dumps({"paths": paths})})).split("\\n")) text(`${{part.length}} ${{part.slice(-80)}}`)'
    urls = [f'data:image/png;base64,{one}' for one in data]

    def reply(body: dict) -> dict:
        seen = outputs(body)[-1]
        return answer('whole' if all(f'{len(url)} {url[-80:]}' in seen for url in urls) else 'not all came whole')

    codex = [script(look), reply]
    s = claude(c, [codex_task("Call the Claude session's poster tool and say whether its pictures came whole.")], codex)
    rows = [call for call in s.calls('claude_tool') if call['input'].get('name') == POSTER]
    c.check(rows and '4 images went to Codex' in rows[0]['text'], 'the tool ran, and its row says its pictures went to Codex')
    size = sum(map(len, data))
    c.check(s.report() == 'whole', f'the large pictures reached Codex whole ({size:,} characters; {s.report()[:80]!r})')
