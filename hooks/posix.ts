import { DATA_DIR } from './config'
import type { Host } from './host'

// The mod's host work on macOS and Linux: `/bin/sh` scripts, and commands run
// by their argument vectors.
//
// The server runs under the shell that prepared its Codex home, and reads its
// stdin from the engine, which holds it open (`$.process.open`). A pid file in
// the run folder (mode 700) names that shell while the server runs (`ALIVE`).

/**
 * A shell function: whether a pid file's server is running. $1: the pid
 * file's path without `.pid`; the file names a process that runs app-server.
 */
const ALIVE = `alive() { ps -p "$(cat "$1.pid" 2>/dev/null)" -o command= 2>/dev/null | grep -q app-server; }`

/**
 * Prepares the mod's Codex home, then runs the server. $0: the pid file; $1:
 * the mod's Codex home, $2: the person's, $3: the new config file; then
 * entries to link, up to `--`; the rest: Codex and its arguments. Removes the
 * pid files of servers no longer running and moves the new config into place,
 * before the server starts; removes its own pid file once the server has ended.
 */
const SERVE = `${ALIVE}
run="\${0%/*}" && home="$1" && own="$2" && new="$3" && shift 3
mkdir -p "$home" "$run" && chmod 700 "$run"
for left in "$run"/*.pid; do
  [ -e "$left" ] || continue
  alive "\${left%.pid}" || rm -f "$left"
done
while [ $# -gt 0 ]; do
  name="$1" && shift
  case "$name" in
    --) break ;;
    *) [ -e "$own/$name" ] && [ ! -e "$home/$name" ] && ln -s "$own/$name" "$home/$name" ;;
  esac
done
[ -f "$new" ] && mv -f "$new" "$home/config.toml"
echo $$ > "$0" || exit 1
"$@"
code=$?
rm -f "$0"
exit $code`

/** Prints how many servers run, by the pid files in the run folder ($0). */
const SERVERS = `${ALIVE}
servers=0
for file in "$0"/*.pid; do
  [ -f "$file" ] && alive "\${file%.pid}" && servers=$((servers + 1))
done
echo "$servers"`

/** Removes the mod's folder (only a path ending in `DATA_DIR`). */
const WIPE = `case "$0" in */${DATA_DIR}) ;; *) exit 1 ;; esac
rm -rf "$0"`

/** A script run by `/bin/sh`, its arguments `$0` onward. */
const sh = (script: string) => (args: readonly string[]) => ({ argv: ['/bin/sh', '-c', script, ...args] })

export const POSIX: Host = {
  serve: sh(SERVE),
  servers: sh(SERVERS),
  wipe: sh(WIPE),
  version: ([bin = 'codex']) => ({ argv: [bin, '--version'] }),
  // The login shell's PATH.
  find: ([shell = '/bin/sh']) => ({ argv: [shell, '-lc', 'command -v codex'] }),
}
