/**
 * A deployment's `make-it-so.jsonc`: the org, its admins, how members sign in, and its sites.
 *
 * Parsed and validated at build time (`src/vite.ts`), so a bad config fails the build rather than a request.
 */
import { parse, printParseErrorCode } from 'jsonc-parser'
import type { ParseError } from 'jsonc-parser'
import { ACTIVE_EXT, floorViolation } from './changes'
import { INTERCEPTS } from './egress'
import { knownModel } from './usage'

/** Files an agent's patch may touch: a path prefix plus the extensions allowed under it (EPC's `check-paths.mjs` shape). */
export interface EditableRule {
  prefix: string
  /** Lowercase, with the dot: `[".tsx", ".css"]`. */
  ext: string[]
}

export interface SiteCommands {
  install: string
  dev: string
  build?: string
  test?: string
}

export interface SiteLimits {
  /** New proposals per member per rolling 24 hours. */
  proposalsPerDay: number
  /** Model spend per member per rolling 24 hours, in US dollars, at make-it-so's price table (`src/usage.ts`). */
  usdPerDay: number
}

export type PreviewMethod = 'workers-builds' | 'github-actions' | 'pages'

export interface SiteConfig {
  name: string
  url: string
  repos: {
    /** `owner/name`: where work happens. */
    private: string
    /** `owner/name`: mirrors `main` after each successful deploy. Absent for a site with no public repo. */
    public?: string
  }
  base: string
  editable: EditableRule[]
  commands: SiteCommands
  preview: PreviewMethod
  /**
   * The preview Worker's own host, `<worker>.<subdomain>.workers.dev`, for previews that alias its versions by branch:
   * `workers-builds`, or `github-actions` (a build/deploy split, `specs/build-isolation.md`) naming aliases as HCCS's
   * does. Branch previews are then at `<branch alias>-<worker>.<subdomain>.workers.dev` (`src/previews.ts`).
   */
  previewHost?: string
  /** The agent's model, one make-it-so can meter (`src/usage.ts`). Default `claude-opus-5-5`. */
  model: string
  /** The site's system prompt: guidance only; the hard limits are enforced outside the model. */
  prompt: string
  limits: SiteLimits
  /** Requests by email (`specs/email-sessions.md`). */
  email?: SiteEmail
}

export interface SiteEmail {
  /**
   * The address members write to, lowercase. A new thread starts a session; replies come from it, with a
   * plus-addressed `Reply-To` naming the session (`www+<session>@…`). Its domain must receive mail into this
   * Worker's `email()` handler, and send through the deployment's mailer.
   */
  address: string
}

/** Sign-in through the org's existing login host (OA: `login.oa.dev`), as an OIDC client of it. */
export interface LoginHost {
  issuer: string
  clientId: string
  /** "Sign in with <name>". */
  name: string
  /**
   * Also offer emailed codes, for members whose addresses the login host can't sign in (e.g. a Google-only broker
   * and a Yahoo mailbox). Off by default: an org with a login host may require it, and a deployment that sends
   * session email has a mailer anyway.
   */
  emailCodes: boolean
}

/**
 * Who may start an agent turn in a session (`specs/session-participants.md`). `starter`: the member who started it.
 * `members`: also any of its participants with a role on the site. Admins may in any session they can see.
 */
export type Prompters = 'starter' | 'members'
export const PROMPTERS: readonly Prompters[] = ['starter', 'members']

export interface MisConfig {
  org: string
  /** The controller's own URL, for links in the email it sends. */
  url: string | null
  /** Get every scope, ahead of the allowlist. Bootstraps the first publishers and editors. */
  admins: string[]
  /** Absent: the controller signs members in itself, with emailed codes. Present: through it, and codes only if `emailCodes`. */
  loginHost: LoginHost | null
  /**
   * The org's own websites, by exact hostname, which the sandbox may read (GET and HEAD, without cookies), so the
   * agent can look at the pages a member points it to (`specs/sandbox-reads-org-sites.md`). Everything else stays
   * out of reach: a listed host receives whatever the agent puts in a URL, so list only the org's own servers, and
   * none that fetches other URLs on request (an image proxy, say).
   */
  readable: string[]
  sites: Record<string, SiteConfig>
  sessions: { prompters: Prompters }
}

export const DEFAULT_MODEL = 'claude-opus-5-5'

export const DEFAULT_LIMITS: SiteLimits = { proposalsPerDay: 10, usdPerDay: 10 }

/** Site ids appear in scopes (`<site>:propose`), branch names and URLs. */
export const SITE_ID = /^[a-z][a-z0-9-]{0,31}$/
const REPO = /^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/
const EXT = /^\.[a-z0-9]+$/
const HOST = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,}$/
const PREVIEW_METHODS: readonly PreviewMethod[] = ['workers-builds', 'github-actions', 'pages']

export class ConfigError extends Error {
  constructor(readonly problems: string[]) {
    super(`invalid make-it-so config:\n${problems.map(p => `  - ${p}`).join('\n')}`)
  }
}

type Obj = Record<string, unknown>

const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v)

/** Collects every problem rather than stopping at the first, so one build shows them all. */
class Checker {
  problems: string[] = []

  fail(path: string, msg: string): undefined {
    this.problems.push(`${path}: ${msg}`)
    return undefined
  }

  keys(o: Obj, path: string, allowed: readonly string[]) {
    for (const k of Object.keys(o))
      if (!allowed.includes(k)) this.fail(`${path}.${k}`, 'unknown key')
  }

  str(o: Obj, key: string, path: string, re?: RegExp): string | undefined {
    const v = o[key]
    if (typeof v !== 'string' || !v.trim()) return this.fail(`${path}.${key}`, 'expected a non-empty string')
    if (re && !re.test(v)) return this.fail(`${path}.${key}`, `doesn't match ${re}`)
    return v
  }

  optStr(o: Obj, key: string, path: string, re?: RegExp): string | undefined {
    return o[key] === undefined ? undefined : this.str(o, key, path, re)
  }

  strs(o: Obj, key: string, path: string, re?: RegExp): string[] | undefined {
    const v = o[key]
    if (!Array.isArray(v)) return this.fail(`${path}.${key}`, 'expected an array of strings')
    const bad = v.findIndex(s => typeof s !== 'string' || !s.trim() || (re && !re.test(s)))
    if (bad >= 0) return this.fail(`${path}.${key}[${bad}]`, re ? `expected a string matching ${re}` : 'expected a non-empty string')
    return v as string[]
  }

  optBool(o: Obj, key: string, path: string): boolean | undefined {
    const v = o[key]
    if (v === undefined) return undefined
    return typeof v === 'boolean' ? v : this.fail(`${path}.${key}`, 'expected true or false')
  }

  obj(o: Obj, key: string, path: string): Obj | undefined {
    const v = o[key]
    return isObj(v) ? v : this.fail(`${path}.${key}`, 'expected an object')
  }

  url(o: Obj, key: string, path: string): string | undefined {
    const v = this.str(o, key, path)
    if (v === undefined) return undefined
    let u: URL
    try {
      u = new URL(v)
    } catch {
      return this.fail(`${path}.${key}`, 'expected an absolute URL')
    }
    return u.protocol === 'https:' || u.hostname === 'localhost' || u.hostname === '127.0.0.1' ? v : this.fail(`${path}.${key}`, 'expected an https URL')
  }
}

function site(c: Checker, raw: unknown, path: string): SiteConfig | undefined {
  if (!isObj(raw)) return c.fail(path, 'expected an object')
  c.keys(raw, path, ['name', 'url', 'repos', 'base', 'editable', 'commands', 'preview', 'previewHost', 'model', 'prompt', 'limits', 'email'])
  const name = c.str(raw, 'name', path)
  const url = c.url(raw, 'url', path)

  const reposRaw = c.obj(raw, 'repos', path)
  let repos: SiteConfig['repos'] | undefined
  if (reposRaw) {
    c.keys(reposRaw, `${path}.repos`, ['private', 'public'])
    const priv = c.str(reposRaw, 'private', `${path}.repos`, REPO)
    const pub = c.optStr(reposRaw, 'public', `${path}.repos`, REPO)
    if (priv && pub === priv) c.fail(`${path}.repos.public`, 'must differ from repos.private')
    if (priv) repos = pub ? { private: priv, public: pub } : { private: priv }
  }

  const base = raw.base === undefined ? 'main' : c.str(raw, 'base', path)

  let editable: EditableRule[] | undefined
  if (!Array.isArray(raw.editable) || !raw.editable.length) {
    c.fail(`${path}.editable`, 'expected a non-empty array of { prefix, ext } rules')
  } else {
    editable = []
    raw.editable.forEach((r, i) => {
      const p = `${path}.editable[${i}]`
      if (!isObj(r)) return c.fail(p, 'expected { prefix, ext }')
      c.keys(r, p, ['prefix', 'ext'])
      const prefix = c.str(r, 'prefix', p)
      if (prefix && (!prefix.endsWith('/') || floorViolation(prefix.slice(0, -1))))
        c.fail(`${p}.prefix`, 'expected a relative directory ending in "/", with no hidden or ".." segments')
      const ext = c.strs(r, 'ext', p, EXT)
      ext?.forEach((e, j) => {
        if (ACTIVE_EXT.has(e)) c.fail(`${p}.ext[${j}]`, `${e} is never editable: SVG and HTML can run script on the site's origin`)
      })
      if (prefix && ext) editable!.push({ prefix, ext })
    })
  }

  const cmdRaw = c.obj(raw, 'commands', path)
  let commands: SiteCommands | undefined
  if (cmdRaw) {
    const p = `${path}.commands`
    c.keys(cmdRaw, p, ['install', 'dev', 'build', 'test'])
    const install = c.str(cmdRaw, 'install', p)
    const dev = c.str(cmdRaw, 'dev', p)
    const build = c.optStr(cmdRaw, 'build', p)
    const test = c.optStr(cmdRaw, 'test', p)
    if (install && dev) commands = { install, dev, ...(build ? { build } : {}), ...(test ? { test } : {}) }
  }

  const preview = raw.preview
  if (!PREVIEW_METHODS.includes(preview as PreviewMethod)) c.fail(`${path}.preview`, `expected one of ${PREVIEW_METHODS.join(', ')}`)
  const previewHost = c.optStr(raw, 'previewHost', path, HOST)
  if (previewHost && preview === 'pages') c.fail(`${path}.previewHost`, 'only applies to previews of a Worker ("workers-builds" or "github-actions")')

  const model = raw.model === undefined ? DEFAULT_MODEL : c.str(raw, 'model', path)
  if (model && !knownModel(model)) c.fail(`${path}.model`, `make-it-so has no price for ${model}, so it can't meter it`)

  const prompt = c.str(raw, 'prompt', path)

  let limits: SiteLimits = DEFAULT_LIMITS
  if (raw.limits !== undefined) {
    const l = c.obj(raw, 'limits', path)
    if (l) {
      c.keys(l, `${path}.limits`, ['proposalsPerDay', 'usdPerDay'])
      const n = l.proposalsPerDay
      const usd = l.usdPerDay
      const nOk = n === undefined || (Number.isInteger(n) && (n as number) >= 1)
      const usdOk = usd === undefined || (typeof usd === 'number' && Number.isFinite(usd) && usd > 0)
      if (!nOk) c.fail(`${path}.limits.proposalsPerDay`, 'expected a positive integer')
      if (!usdOk) c.fail(`${path}.limits.usdPerDay`, 'expected a positive number of US dollars')
      if (nOk && usdOk)
        limits = {
          ...DEFAULT_LIMITS,
          ...(n === undefined ? {} : { proposalsPerDay: n as number }),
          ...(usd === undefined ? {} : { usdPerDay: usd as number }),
        }
    }
  }

  let email: SiteEmail | undefined
  if (raw.email !== undefined) {
    const e = c.obj(raw, 'email', path)
    if (e) {
      c.keys(e, `${path}.email`, ['address'])
      const address = c.str(e, 'address', `${path}.email`, EMAIL)
      if (address?.includes('+')) c.fail(`${path}.email.address`, "can't contain \"+\": replies are plus-addressed")
      else if (address) email = { address: address.toLowerCase() }
    }
  }

  if (!name || !url || !repos || !base || !editable || !commands || !prompt) return undefined
  if (!model) return undefined
  return {
    name,
    url,
    repos,
    base,
    editable,
    commands,
    preview: preview as PreviewMethod,
    ...(previewHost ? { previewHost } : {}),
    model,
    prompt,
    limits,
    ...(email ? { email } : {}),
  }
}

/** Validate an already-parsed config object. Throws `ConfigError` listing every problem. */
export function validateConfig(raw: unknown): MisConfig {
  const c = new Checker()
  if (!isObj(raw)) throw new ConfigError(['(root): expected an object'])
  c.keys(raw, '(root)', ['$schema', 'org', 'url', 'admins', 'loginHost', 'readable', 'sites', 'sessions'])
  const org = c.str(raw, 'org', '(root)')
  const url = raw.url === undefined ? null : c.url(raw, 'url', '(root)')?.replace(/\/+$/, '')
  const admins = c.strs(raw, 'admins', '(root)', EMAIL)?.map(a => a.toLowerCase())

  let loginHost: LoginHost | null = null
  if (raw.loginHost !== undefined && raw.loginHost !== null) {
    const lh = c.obj(raw, 'loginHost', '(root)')
    if (lh) {
      c.keys(lh, 'loginHost', ['issuer', 'clientId', 'name', 'emailCodes'])
      const issuer = c.url(lh, 'issuer', 'loginHost')
      const clientId = c.str(lh, 'clientId', 'loginHost')
      const name = c.str(lh, 'name', 'loginHost')
      const emailCodes = c.optBool(lh, 'emailCodes', 'loginHost') ?? false
      if (issuer && clientId && name) loginHost = { issuer: issuer.replace(/\/+$/, ''), clientId, name, emailCodes }
    }
  }

  let readable: string[] = []
  if (raw.readable !== undefined) {
    const hosts = c.strs(raw, 'readable', '(root)', HOST)
    const own = new Map<string, string>([
      ...INTERCEPTS.map(([host]): [string, string] => [host, "one of make-it-so's own"]),
      ...(url ? [[new URL(url).hostname, "the controller's own host"] as [string, string]] : []),
      ...(loginHost ? [[new URL(loginHost.issuer).hostname, "the org's login host"] as [string, string]] : []),
    ])
    hosts?.forEach((h, i) => {
      if (own.has(h)) c.fail(`(root).readable[${i}]`, `${h} is ${own.get(h)}`)
      else if (hosts.indexOf(h) < i) c.fail(`(root).readable[${i}]`, `${h} is listed twice`)
    })
    if (hosts) readable = hosts
  }

  let prompters: Prompters = 'starter'
  if (raw.sessions !== undefined) {
    const sr = c.obj(raw, 'sessions', '(root)')
    if (sr) {
      c.keys(sr, 'sessions', ['prompters'])
      if (sr.prompters !== undefined) {
        if (PROMPTERS.includes(sr.prompters as Prompters)) prompters = sr.prompters as Prompters
        else c.fail('sessions.prompters', `expected one of ${PROMPTERS.join(', ')}`)
      }
    }
  }

  const sitesRaw = c.obj(raw, 'sites', '(root)')
  const sites: Record<string, SiteConfig> = {}
  if (sitesRaw) {
    if (!Object.keys(sitesRaw).length) c.fail('sites', 'expected at least one site')
    for (const [id, s] of Object.entries(sitesRaw)) {
      if (!SITE_ID.test(id)) {
        c.fail(`sites.${id}`, `site id must match ${SITE_ID}`)
        continue
      }
      const parsed = site(c, s, `sites.${id}`)
      if (parsed) sites[id] = parsed
    }
  }

  const addresses = new Map<string, string>()
  for (const [id, s] of Object.entries(sites)) {
    if (!s.email) continue
    const other = addresses.get(s.email.address)
    if (other) c.fail(`sites.${id}.email.address`, `${s.email.address} is already site ${other}'s`)
    addresses.set(s.email.address, id)
  }
  if (addresses.size && url === null) c.fail('url', "required when a site takes email: replies link to the session's page")

  if (c.problems.length || !org || !admins || url === undefined) throw new ConfigError(c.problems)
  return { org, url, admins, loginHost, readable, sites, sessions: { prompters } }
}

/** Parse `make-it-so.jsonc` text (comments and trailing commas allowed), then validate it. */
export function parseConfig(text: string): MisConfig {
  const errors: ParseError[] = []
  const raw = parse(text, errors, { allowTrailingComma: true })
  if (errors.length)
    throw new ConfigError(errors.map(e => `offset ${e.offset}: ${printParseErrorCode(e.error)}`))
  return validateConfig(raw)
}
