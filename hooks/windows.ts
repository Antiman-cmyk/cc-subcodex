import { DATA_DIR } from './config'
import type { Host } from './host'

// The mod's host work on Windows, in PowerShell 7 (`pwsh`).
//
// A helper process starts the server on its own stdin and output, which the
// engine holds open (`$.process.open`), and waits for it to end. The helper's
// script comes first on that stdin, up to a NUL character. The helper holds
// the server's pid file (`<name>.pid`) open, and the file is deleted when the
// helper ends, however it ends: a pid file held open is a server at work.
// Links are symbolic links (Developer Mode, or an administrator).

const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'

/** A script in UTF-16LE, base64-encoded: what `pwsh -EncodedCommand` takes. */
export function encoded(script: string): string {
  const bytes: number[] = []
  for (let at = 0; at < script.length; at++) {
    const unit = script.charCodeAt(at)
    bytes.push(unit & 0xff, unit >> 8)
  }
  let text = ''
  for (let at = 0; at < bytes.length; at += 3) {
    const [a = 0, b, c] = [bytes[at], bytes[at + 1], bytes[at + 2]]
    const n = (a << 16) | ((b ?? 0) << 8) | (c ?? 0)
    text += `${ALPHABET[(n >> 18) & 63]}${ALPHABET[(n >> 12) & 63]}${b === undefined ? '=' : ALPHABET[(n >> 6) & 63]}${c === undefined ? '=' : ALPHABET[n & 63]}`
  }
  return text
}

/** A PowerShell string literal of `text`. */
export const literal = (text: string): string => `'${text.replace(/['‘’‚‛]/g, quote => quote + quote)}'`

/** What a script starts with: `$a`, the array of `args`. */
const headOf = (args: readonly string[]): string =>
  [`$ProgressPreference = 'SilentlyContinue'`, `$a = @(${args.map(literal).join(', ')})`].join('\n')

/** PowerShell 7, running the script given to `-EncodedCommand`. */
const PWSH = ['pwsh.exe', '-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand']

/** The command that runs `script` in PowerShell 7, with `$a` the array of `args`. */
export function pwsh(script: string, args: readonly string[] = []): string[] {
  return [...PWSH, encoded(`${headOf(args)}\n${script}`)]
}

/** A script that reads a script from stdin, as UTF-8, and runs it. */
const READ_STDIN = encoded(
  '& ([scriptblock]::Create([IO.StreamReader]::new([Console]::OpenStandardInput(), [Text.UTF8Encoding]::new($false)).ReadToEnd()))',
)

// Functions the scripts share.
const COMMON = String.raw`
function Full($path) { [IO.Path]::GetFullPath($path) }
function IsLink($entry) { $null -ne $entry.LinkTarget }
# Writes text to stdout as UTF-8.
function Say($text) {
  $bytes = [Text.Encoding]::UTF8.GetBytes([string]$text)
  $out = [Console]::OpenStandardOutput()
  $out.Write($bytes, 0, $bytes.Length)
  $out.Flush()
}
# Every entry under a folder; linked folders are listed, not walked into.
function Walk($dir) {
  $todo = [Collections.Generic.Stack[IO.DirectoryInfo]]::new()
  if ([IO.Directory]::Exists($dir)) { $todo.Push([IO.DirectoryInfo]::new($dir)) }
  while ($todo.Count -gt 0) {
    $at = $todo.Pop()
    try { $entries = $at.GetFileSystemInfos() } catch { continue }
    foreach ($entry in $entries) {
      if (($entry -is [IO.DirectoryInfo]) -and -not (IsLink $entry)) { $todo.Push($entry) }
      $entry
    }
  }
}
# Whether a pid file is held open: its server is at work.
function IsHeld($path) {
  try { [IO.FileStream]::new($path, [IO.FileMode]::Open, [IO.FileAccess]::Read, [IO.FileShare]::None).Dispose(); $false }
  catch [IO.FileNotFoundException], [IO.DirectoryNotFoundException] { $false }
  catch [IO.IOException] { $true }
  catch { $false }
}
# The session files in the mod's Codex home.
function Sessions($modHome) {
  foreach ($dir in "$modHome\sessions", "$modHome\archived_sessions") {
    Walk $dir | Where-Object { -not (IsLink $_) -and ($_ -is [IO.FileInfo]) -and $_.Name -like 'rollout-*.jsonl*' }
  }
}
`

/**
 * Prepares the mod's Codex home, then runs the server. $a: the pid file's
 * path, the mod's Codex home, the person's, the new config file; then entries
 * to link, up to `--`; the rest: Codex and its arguments.
 *
 * Makes the run folder the person's alone, removes the pid files no helper
 * holds, and moves the new config into place. Then starts the server on the
 * helper's own stdin and output, writes and holds its pid file, and waits for
 * the server to end.
 */
const SERVE = String.raw`
$pidPath = Full $a[0]
$run = [IO.Path]::GetDirectoryName($pidPath); $modHome = Full $a[1]; $own = Full $a[2]; $new = Full $a[3]
$at = [Array]::IndexOf($a, '--', 4)
if ($at -lt 0) { exit 1 }
[void][IO.Directory]::CreateDirectory($modHome)
$runFolder = [IO.Directory]::CreateDirectory($run)
try {
  $acl = [Security.AccessControl.DirectorySecurity]::new()
  $acl.SetAccessRuleProtection($true, $false)
  $me = [Security.Principal.WindowsIdentity]::GetCurrent().User
  $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($me, 'FullControl', 'ContainerInherit, ObjectInherit', 'None', 'Allow'))
  [IO.FileSystemAclExtensions]::SetAccessControl($runFolder, $acl)
} catch {}
foreach ($file in [IO.Directory]::GetFiles($run, '*.pid')) {
  if (-not (IsHeld $file)) { try { [IO.File]::Delete($file) } catch {} }
}
foreach ($name in @($a | Select-Object -Skip 4 -First ($at - 4))) {
  $from = Join-Path $own $name; $to = Join-Path $modHome $name
  if ((Test-Path -LiteralPath $from) -and -not (Test-Path -LiteralPath $to)) {
    try {
      if ([IO.Directory]::Exists($from)) { [void][IO.Directory]::CreateSymbolicLink($to, $from) }
      else { [void][IO.File]::CreateSymbolicLink($to, $from) }
    } catch {}
  }
}
try { if ([IO.File]::Exists($new)) { [IO.File]::Move($new, (Join-Path $modHome 'config.toml'), $true) } } catch {}
try {
  $start = [Diagnostics.ProcessStartInfo]::new($a[$at + 1])
  foreach ($arg in @($a | Select-Object -Skip ($at + 2))) { $start.ArgumentList.Add($arg) }
  $start.UseShellExecute = $false
  $server = [Diagnostics.Process]::Start($start)
  $pidFile = [IO.FileStream]::new($pidPath, [IO.FileMode]::Create, [IO.FileAccess]::Write, [IO.FileShare]'ReadWrite, Delete', 4096, [IO.FileOptions]::DeleteOnClose)
  $bytes = [Text.Encoding]::ASCII.GetBytes([string]$server.Id)
  $pidFile.Write($bytes, 0, $bytes.Length)
  $pidFile.Flush()
} catch {
  exit 1
}
$server.WaitForExit()
$pidFile.Dispose()
exit $server.ExitCode
`

// `/subcodex`. $a: the mod's folder; `PRUNE` also an age in days.

/** Counts what is kept, one `name=value` per line; `servers` counts those at work. */
const LOOK = String.raw`
function Human([double]$size) {
  $units = 'B', 'K', 'M', 'G', 'T', 'P'; $at = 0
  while ($size -ge 1024 -and $at -lt 5) { $size /= 1024; $at++ }
  if ($at -eq 0) { return "$([int]$size)B" }
  if ($size -lt 10) { return ([Math]::Ceiling($size * 10) / 10).ToString('0.0', [Globalization.CultureInfo]::InvariantCulture) + $units[$at] }
  "$([Math]::Ceiling($size))$($units[$at])"
}
$data = Full $a[0]; $modHome = "$data\codex-home"
$isKept = [IO.Directory]::Exists($data)
$sessions = 0; $size = 0; $records = 0
$names = [Collections.Generic.List[string]]::new()
foreach ($entry in @(Walk $data)) {
  if (($entry -is [IO.DirectoryInfo]) -or (IsLink $entry)) { continue }
  $size += $entry.Length
  $path = $entry.FullName
  $isSession = $path.StartsWith("$modHome\sessions\", [StringComparison]::OrdinalIgnoreCase) -or $path.StartsWith("$modHome\archived_sessions\", [StringComparison]::OrdinalIgnoreCase)
  if ($isSession -and $entry.Name -like 'rollout-*.jsonl*') { $sessions++; $names.Add($entry.Name.Substring(8)) }
  elseif ($path.StartsWith("$data\agents\", [StringComparison]::OrdinalIgnoreCase) -and $entry.Name -like '*.json') { $records++ }
}
$sorted = $names.ToArray(); [Array]::Sort($sorted, [StringComparer]::Ordinal)
$lines = [Collections.Generic.List[string]]::new()
if ($isKept) { $lines.Add('kept=yes') }
$lines.Add("sessions=$sessions")
$lines.Add('oldest=' + $(if ($sorted.Count -gt 0) { $sorted[0].Substring(0, [Math]::Min(10, $sorted[0].Length)) } else { '' }))
$lines.Add('size=' + $(if ($isKept) { Human $size } else { '' }))
$state = @(Get-ChildItem -LiteralPath $modHome -Filter '*.sqlite*' -File -Force -ErrorAction SilentlyContinue)
if (@($state | Where-Object { $_.Extension -eq '.sqlite' }).Count -gt 0) {
  $lines.Add("state=$(Human (($state | Measure-Object Length -Sum).Sum))")
}
$lines.Add("records=$records")
$servers = 0
foreach ($file in @(Get-ChildItem -LiteralPath "$data\run" -Filter '*.pid' -File -ErrorAction SilentlyContinue)) {
  if (IsHeld $file.FullName) { $servers++ }
}
$lines.Add("servers=$servers")
Say (($lines -join [char]10) + [char]10)
`

/**
 * Removes session files older than the age in days; prints the count, then
 * the session files left, one per line.
 */
const PRUNE = String.raw`
$data = Full $a[0]; $modHome = "$data\codex-home"
$cut = (Get-Date).AddMinutes(-1440 * [int]$a[1])
$count = 0
foreach ($file in @(Sessions $modHome)) {
  if ($file.LastWriteTime -lt $cut) { try { $file.Delete(); $count++ } catch {} }
}
Say ("$count" + [char]10)
$dirs = @(Walk "$modHome\sessions" | Where-Object { ($_ -is [IO.DirectoryInfo]) -and -not (IsLink $_) } | Sort-Object { $_.FullName.Length } -Descending)
foreach ($dir in $dirs) { try { [IO.Directory]::Delete($dir.FullName) } catch {} }
Say (@(Sessions $modHome | ForEach-Object { $_.FullName + [char]10 }) -join '')
exit 0
`

/** Removes the mod's folder (only a path ending in `DATA_DIR`); links in it are removed, not followed. */
const WIPE = String.raw`
$data = Full $a[0]
if (-not $data.EndsWith(${literal(`\\${DATA_DIR.replace(/\//g, '\\')}`)}, [StringComparison]::OrdinalIgnoreCase)) { exit 1 }
if ([IO.Directory]::Exists($data)) { [IO.Directory]::Delete($data, $true) }
exit 0
`

/** Removes the files named on stdin, one per line. */
const REMOVE = String.raw`
$reader = [IO.StreamReader]::new([Console]::OpenStandardInput(), [Text.UTF8Encoding]::new($false))
foreach ($line in $reader.ReadToEnd().Split([char]10)) {
  $path = $line.Trim()
  if ($path -ne '') { try { [IO.File]::Delete($path) } catch {} }
}
exit 0
`

/**
 * Prints where `codex` is: on the PATH Windows gives a new process (the
 * system's, then the person's), else on this process's.
 */
const FIND = String.raw`
$env:Path = @([Environment]::GetEnvironmentVariable('Path', 'Machine'), [Environment]::GetEnvironmentVariable('Path', 'User'), $env:Path) -join ';'
$found = Get-Command codex -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
if ($found) { Say $found.Source }
exit 0
`

/** Prints Codex's version. $a: Codex. */
const VERSION = String.raw`
$version = & $a[0] --version 2>$null
Say ((@($version) -join [char]10).Trim())
`

/**
 * A script that reads a script from stdin, as UTF-8, up to a NUL character,
 * one byte at a time, and runs it: what follows the NUL stays on stdin.
 */
const READ_TO_NUL = encoded(
  [
    '$in = [Console]::OpenStandardInput(); $script = [IO.MemoryStream]::new()',
    'while (($byte = $in.ReadByte()) -gt 0) { $script.WriteByte($byte) }',
    '& ([scriptblock]::Create([Text.UTF8Encoding]::new($false).GetString($script.ToArray())))',
  ].join('\n'),
)

/** A script given on stdin, after the shared functions; the command line holds `READ_STDIN` alone. */
const piped = (script: string) => (args: readonly string[]) => ({
  argv: [...PWSH, READ_STDIN],
  stdin: `${headOf(args)}\n${COMMON}${script}`,
})

/** A short script on the command line, for an operation whose stdin is its data. */
const inline = (script: string) => (args: readonly string[]) => ({ argv: pwsh(script, args) })

export const WINDOWS: Host = {
  // On stdin up to a NUL, after the shared functions: the rest of its stdin is the server's.
  serve: args => ({ argv: [...PWSH, READ_TO_NUL], stdin: `${headOf(args)}\n${COMMON}${SERVE}\0` }),
  // A stopped server's pid file goes with its helper.
  leave: () => ({ argv: [] }),
  look: piped(LOOK),
  prune: piped(PRUNE),
  wipe: piped(WIPE),
  remove: paths => ({ argv: pwsh(REMOVE), stdin: `${paths.join('\n')}\n` }),
  sleep: inline('Start-Sleep -Seconds ([int]$a[0])'),
  noop: inline('exit 0'),
  version: piped(VERSION),
  find: piped(FIND),
}
