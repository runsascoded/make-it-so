/**
 * The session container, as the runner sees it: run a command to completion, or start one detached. The
 * implementation over `ctx.container.exec` is below; tests use a scripted fake.
 */

export interface ExecResult {
  code: number
  stdout: Uint8Array
  stderr: string
}

export interface RunOptions {
  cwd?: string
  env?: Record<string, string>
  /** A stream is piped in as it's read, as an uploaded file is, rather than held in memory. */
  stdin?: Uint8Array | ReadableStream<Uint8Array>
}

export interface Sandbox {
  run(argv: string[], o?: RunOptions): Promise<ExecResult>
  /** Start `argv` in its own session (`setsid -f`), returning once it's launched; it outlives this call. */
  spawn(argv: string[], o?: RunOptions): Promise<void>
}

export const HOME = '/home/agent'

/**
 * Every command's environment: `exec` inherits only `PATH` from the container. No credentials: the placeholder key
 * only satisfies Claude Code's startup check, and the outbound proxy replaces it.
 */
export const BASE_ENV: Record<string, string> = {
  HOME,
  USER: 'agent',
  LANG: 'C.UTF-8',
  CI: '1',
  GIT_TERMINAL_PROMPT: '0',
  // The system bundle, which the entrypoint extends with Cloudflare's interception CA; Node doesn't read it by default.
  NODE_EXTRA_CA_CERTS: '/etc/ssl/certs/ca-certificates.crt',
  IS_SANDBOX: '1',
  CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
  DISABLE_AUTOUPDATER: '1',
  ANTHROPIC_API_KEY: 'provided-by-make-it-so',
}

export function containerSandbox(c: Container): Sandbox {
  const options = (o: RunOptions): ContainerExecOptions => ({
    user: 'agent',
    env: { ...BASE_ENV, ...o.env },
    ...(o.cwd ? { cwd: o.cwd } : {}),
  })
  return {
    async run(argv, o = {}) {
      const p = await c.exec(argv, { ...options(o), stdin: o.stdin ? 'pipe' : undefined, stdout: 'pipe', stderr: 'pipe' })
      if (o.stdin) {
        if (!p.stdin) throw new Error(`no stdin for ${argv[0]}`)
        if (o.stdin instanceof ReadableStream) await o.stdin.pipeTo(p.stdin)
        else {
          const w = p.stdin.getWriter()
          await w.write(o.stdin)
          await w.close()
        }
      }
      const out = await p.output()
      return { code: out.exitCode, stdout: new Uint8Array(out.stdout), stderr: new TextDecoder().decode(out.stderr) }
    },
    async spawn(argv, o = {}) {
      const p = await c.exec(['setsid', '-f', ...argv], { ...options(o), stdout: 'ignore', stderr: 'ignore' })
      const code = await p.exitCode
      if (code !== 0) throw new Error(`couldn't start ${argv.join(' ')}: exit ${code}`)
    },
  }
}
