// A scripted sandbox, for the runner's steps (`test/runner.test.ts`) and whole sessions (`test/session.test.ts`).
import type { Outgoing } from '../src/email/outbound'
import { MIS_DIR } from '../src/runner/core'
import type { ExecResult, RunOptions, Sandbox } from '../src/runner/sandbox'

export const enc = (s: string) => new TextEncoder().encode(s)
export const dec = (b: Uint8Array) => new TextDecoder().decode(b)
export const ok = (stdout: string | Uint8Array = ''): ExecResult => ({ code: 0, stdout: typeof stdout === 'string' ? enc(stdout) : stdout, stderr: '' })
export const fail = (code: number, stderr: string): ExecResult => ({ code, stdout: new Uint8Array(), stderr })

export interface Call {
  argv: string[]
  cwd?: string
  stdin?: string
}

/**
 * A container that keeps files in memory for `cat`, `head`, `tail`, `test -f`, `rm -f` and the runner's file writes,
 * ends a run on `mis-stop`, answers other commands from `script` by their joined argv, and refuses anything unscripted. `onSpawn` plays a detached process, such as
 * an agent turn writing its output.
 */
export class FakeSandbox implements Sandbox {
  calls: Call[] = []
  spawned: string[][] = []
  files = new Map<string, Uint8Array>()
  onSpawn: (argv: string[], sb: FakeSandbox) => void = () => {}
  /** Set to play a container that stopped: the runner's next step finds it so, and it restarts with no files. */
  stopped = false
  constructor(public script: Record<string, ExecResult> = {}) {}

  async run(argv: string[], o: RunOptions = {}): Promise<ExecResult> {
    const stdin = o.stdin instanceof ReadableStream ? new Uint8Array(await new Response(o.stdin).arrayBuffer()) : o.stdin
    this.calls.push({ argv, ...(o.cwd ? { cwd: o.cwd } : {}), ...(stdin ? { stdin: dec(stdin) } : {}) })
    const [cmd, a1, a2, a3, a4] = argv
    if (cmd === 'sh' && a1 === '-c' && (a2 === 'cat > "$1"' || a2 === 'mkdir -p "$(dirname "$1")" && cat > "$1"')) {
      this.files.set(a4, stdin!)
      return ok()
    }
    if (cmd === 'cat' && argv.length === 2) return this.files.has(a1) ? ok(this.files.get(a1)!) : fail(1, `cat: ${a1}: No such file`)
    if (cmd === 'head' && a1 === '-c' && argv.length === 4) {
      const f = this.files.get(a3)
      return f ? ok(f.subarray(0, Number(a2))) : fail(1, `head: cannot open '${a3}'`)
    }
    if (cmd === 'test' && a1 === '-f' && argv.length === 3) return this.files.has(a2) ? ok() : fail(1, '')
    if (cmd === 'mis-stop' && argv.length === 2) {
      // As Claude Code exits on the script's signal; a run that had ended is left as it is.
      const exit = `${MIS_DIR}/${a1}.exit`
      if (!this.files.has(exit)) this.files.set(exit, enc('143\n'))
      return ok()
    }
    if (cmd === 'rm' && a1 === '-f' && argv.length === 3) {
      this.files.delete(a2)
      return ok()
    }
    if (cmd === 'sh' && a1 === '-c' && a2 === 'tail -c "+$1" "$2" | head -c "$3"') {
      // No pipefail: a missing file reads as empty.
      const [from, path, max] = argv.slice(4)
      const f = this.files.get(path) ?? new Uint8Array()
      return ok(f.subarray(Number(from) - 1, Number(from) - 1 + Number(max)))
    }
    if (cmd === 'tail' && a1 === '-c') {
      const f = this.files.get(a3)
      if (!f) return fail(1, `tail: cannot open '${a3}'`)
      return ok(f.subarray(Math.max(0, f.length - Number(a2))))
    }
    const r = this.script[argv.join(' ')]
    if (!r) throw new Error(`unscripted command: ${JSON.stringify(argv)}`)
    return r
  }

  async spawn(argv: string[]) {
    this.spawned.push(argv)
    this.onSpawn(argv, this)
  }
}

/** Fake sandboxes for whole-session tests, by session id; the test worker's runner uses one when it's registered. */
export const fakeSandboxes = new Map<string, FakeSandbox>()

/** Email replies the test worker's runners sent, in order. */
export const sentMail: Outgoing[] = []

/** Admin pings the test worker's runners sent, in order. */
export const sentPings: string[] = []
