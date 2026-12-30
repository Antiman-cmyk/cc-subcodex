"""The mod's own housekeeping: `/subcodex` and its cleaning, the usage limits, the pid files of servers no longer
running, the agent records; what is said where Codex or PowerShell 7 is not found."""
import glob
import json
import os
import re
import shutil
import subprocess
import sys

from .. import host
from ..harness import Case, case, claude, codex_task
from ..mocks import LINES, answer, limits, run, say


def _pid_file(c: Case, name: str, pid: int) -> str:
    """A server's pid file in the case's home, as the mod lays it out; returns its path."""
    folder = f'{c.home}/.claude/subcodex/run'
    os.makedirs(folder, exist_ok=True)
    open(f'{folder}/{name}.pid', 'w').write(f'{pid}\n')
    return f'{folder}/{name}.pid'


def _ended() -> int:
    """The pid of a process that has ended."""
    done = subprocess.Popen([sys.executable, '-c', 'pass'])
    done.wait()
    return done.pid


def _path_without(program: str) -> str:
    """The PATH, less the folders that hold `program`."""
    return os.pathsep.join(d for d in os.environ.get('PATH', '').split(os.pathsep) if d and not shutil.which(program, path=d))


@case
def upkeep_without_codex(c: Case):
    if host.WINDOWS:
        return c.skip("on Windows the mod also looks on the PATH of the system's settings, which a case leaves alone")
    c.plain()
    hidden = {'PATH': _path_without('codex')}
    shown = claude(c, [], prompt='/subcodex', env=hidden).result
    c.check('Codex: not found on your ' in shown, f'`/subcodex` says that Codex is not found ({shown[:200]!r})')
    s = claude(c, [codex_task('Count the lines of notes.txt.')], env=hidden)
    c.check('Codex did not start.' in s.report() and 'check that the Codex CLI is installed' in s.report(), f"so does the agent's result ({s.report()[:200]!r})")


@case
def upkeep_limits(c: Case):
    c.plain()
    s = claude(c, [codex_task('Count the lines of notes.txt.')], [[limits(91.6, 40), run(LINES)], [limits(95, 41), answer('notes.txt has 3 lines.')]])
    lines = [line for line in s.said().split('[Codex ') if line.startswith('usage limit')]
    c.check(len(lines) == 1 and lines[0].startswith('usage limit nearly used up: 92% of the 5-hour limit used, starts over '),
            f'a usage limit nearly used up is a line, once; one that is not has none ({lines})')
    shown = claude(c, [], prompt='/subcodex').result
    c.check(re.search(r'Usage limits, as Codex last said them \(.*\): 95% of the 5-hour limit used, starts over .*; 41% of the weekly limit used, starts over ', shown),
            f'`/subcodex` shows both, as Codex last said them ({shown[:600]!r})')


@case
def upkeep_without_pwsh(c: Case):
    """On Windows the mod's own work runs in PowerShell 7: without it, `/subcodex` and an agent say so."""
    if not host.WINDOWS:
        return c.skip('PowerShell 7 is a need on Windows alone')
    c.plain()
    # No PowerShell 7: no folder on the PATH holds `pwsh.exe`, and the Microsoft Store's is not found through a
    # LOCALAPPDATA of the case's own.
    hidden = {'PATH': _path_without('pwsh'), 'LOCALAPPDATA': f'{c.folder}.local'}
    os.makedirs(hidden['LOCALAPPDATA'], exist_ok=True)
    shown = claude(c, [], prompt='/subcodex', env=hidden).result
    c.check('PowerShell 7 (`pwsh`), which was not found' in shown and 'Nothing on disk was looked at or removed' in shown,
            f'`/subcodex` says PowerShell 7 is missing, and touches nothing ({shown[:200]!r})')
    s = claude(c, [codex_task('Count the lines of notes.txt.')], env=hidden)
    c.check('Codex did not start. On Windows the subcodex mod runs its own work in PowerShell 7' in s.report(),
            f"the agent's result says PowerShell 7 is missing ({s.report()[:200]!r})")


@case
def upkeep_default(c: Case):
    c.plain()
    # Left over: a pid file whose server is gone.
    stale = _pid_file(c, 'stale', _ended())
    # A folder of the person's Codex home that the mod links into its own, with a file in it.
    packages = f'{c.home}/.codex/packages'
    os.makedirs(packages, exist_ok=True)
    open(f'{packages}/kept.txt', 'w').write('kept\n')
    claude(c, [codex_task('Count the lines of notes.txt.')], [[run(LINES)], answer('notes.txt has 3 lines.')])
    c.check(os.path.islink(f'{c.home}/.claude/subcodex/codex-home/packages'), "the person's `packages` folder is linked into the mod's Codex home")
    c.check(not os.path.exists(stale), "a server's start removed the pid file of a server no longer running")
    records = glob.glob(f'{c.home}/.claude/subcodex/agents/*.json')
    c.check(len(records) == 1 and json.load(open(records[0])).get('threadId'), f"the agent's record is a file of its own, naming its thread ({len(records)})")
    stores = glob.glob(f'{c.home}/.claude/plugins/store/*subcodex*.json')
    c.check(not any(key.startswith('agent:') for path in stores for key in json.load(open(path))), 'the plugin store holds no agent records')

    # A record whose thread has no session file: `clean <days>` removes it, and only it.
    stray = f'{c.home}/.claude/subcodex/agents/stray.json'
    open(stray, 'w').write(json.dumps({'threadId': '00000000-0000-0000-0000-000000000000'}))
    status = claude(c, [], prompt='/subcodex')
    shown = status.result
    c.check('1 Codex session files' in shown, f'the status counts the session file ({shown[-400:]!r})')
    c.check('2 agent records' in shown, 'the status counts the record files')
    c.check("Codex's own databases (" in shown, "the status names Codex's own databases, with their size")
    later = claude(c, [say('Noted.')], resume=status.id)
    sent = [json.dumps(one['body']) for one in later.mocks.asked('anthropic')]
    c.check(sent and not any("Codex's own databases" in body for body in sent), 'the status is for the person alone: the next turn sends it to no model')
    # A session file untouched since 1970, in folders of its own.
    old = f'{c.home}/.claude/subcodex/codex-home/sessions/2025/01/02'
    os.makedirs(old)
    open(f'{old}/rollout-2025-01-02T03-04-05-0.jsonl', 'w').close()
    os.utime(f'{old}/rollout-2025-01-02T03-04-05-0.jsonl', (0, 0))
    pruned = claude(c, [], prompt='/subcodex clean 3650').result
    c.check('Removed 1 session files' in pruned and '1 agent records that pointed at no session' in pruned, f'`clean <days>` removed the old session file and the stray record ({pruned[:160]!r})')
    c.check(not os.path.exists(os.path.dirname(os.path.dirname(old))), 'the folders the old file left empty are gone')
    c.check(not os.path.exists(stray) and all(os.path.exists(path) for path in records), "the stray record is gone, the agent's own stays")

    # A pid file that names a running app-server: a server at work (on Windows, a pid file held open). Then one
    # whose server is gone.
    busy = subprocess.Popen([sys.executable, '-c', 'import time; time.sleep(60)', 'app-server'])
    try:
        with open(_pid_file(c, 'busy', busy.pid)):
            refused = claude(c, [], prompt='/subcodex clean all').result
        c.check('is at work' in refused and os.path.isdir(f'{c.home}/.claude/subcodex'), f'a running server stops `clean all` ({refused[:80]!r})')
    finally:
        busy.kill()
        busy.wait()
    cleaned = claude(c, [], prompt='/subcodex clean all').result
    c.check('Removed 1 session files' in cleaned and '1 agent records' in cleaned, f'a pid file whose server is gone does not stop `clean all` ({cleaned[:160]!r})')
    c.check(not os.path.exists(f'{c.home}/.claude/subcodex'), "the mod's folder is gone")
    c.check(os.path.exists(f'{packages}/kept.txt'), "the folders linked into it were not followed: the person's own `packages` keeps its file")
    after = claude(c, [], prompt='/subcodex').result
    c.check('Nothing is kept on disk yet' in after, 'with nothing left, the status says so')
