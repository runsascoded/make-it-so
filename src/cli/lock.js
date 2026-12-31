// @ts-check
// A config repo installs make-it-so from GitHub, and pnpm resolves make-it-so's dependencies afresh there: a
// dependency's own lockfile doesn't apply to its consumers. So `mkit` ships make-it-so's `pnpm-lock.yaml`, compares
// it with the config repo's own lockfile, and writes the overrides that make them match.
import { parse } from 'yaml'

/** @typedef {{ dependencies?: Record<string, string>, optionalDependencies?: Record<string, string> }} Snapshot */
/**
 * @typedef {{
 *   importers?: Record<string, Record<string, Record<string, { version: string }>>>,
 *   packages?: Record<string, { peerDependencies?: Record<string, string> }>,
 *   snapshots?: Record<string, Snapshot>,
 * }} Lockfile
 */
/** Each package in a dependency closure, with its versions (usually one), sorted. @typedef {Map<string, string[]>} Closure */
/** A dependency: the dependent's `name@version` (null for make-it-so itself) and the dependency's. @typedef {[string | null, string]} Edge */

/** @param {string} text */
export const parseLock = text => /** @type {Lockfile} */ (parse(text))

/** `1.2.3(peer@4)` → `1.2.3` */
const bare = (/** @type {string} */ version) => version.replace(/\(.*$/, '')

/**
 * The snapshot key a dependency resolves to: `name@version(peers)`, or for an alias (`string-width-cjs:
 * string-width@4.2.3`) the aliased `name@version`.
 * @param {string} name
 * @param {string} version
 */
const keyOf = (name, version) => /^(@[^/]+\/)?[^@]+@/.test(bare(version)) ? version : `${name}@${version}`

/** `@scope/name@1.2.3(peers)` → [`@scope/name`, `1.2.3`] @param {string} key */
const split = key => {
  const at = key.indexOf('@', 1)
  return [key.slice(0, at), bare(key.slice(at + 1))]
}

/**
 * Every dependency reachable from `roots` (name → version, as in an importer or a snapshot), each package once. A
 * snapshot's `dependencies` include the peers it resolved to, which come from elsewhere in the graph (make-it-so's own
 * dev dependencies, for some), so the walk skips those.
 * @param {Lockfile} lock
 * @param {Record<string, string>} roots
 * @returns {Edge[]} with versions bare (no peer suffixes)
 */
const edges = (lock, roots) => {
  const { snapshots = {}, packages = {} } = lock
  /** @type {Edge[]} */
  const result = []
  /** @type {Set<string>} */
  const seen = new Set()
  /** @type {[string | null, string][]} */
  const pending = Object.entries(roots).map(([name, version]) => [null, keyOf(name, version)])
  for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
    const [parent, key] = next
    result.push([parent && bare(parent), bare(key)])
    if (seen.has(key)) continue
    const snapshot = snapshots[key]
    if (!snapshot) throw new Error(`lockfile has no snapshot ${key}`)
    seen.add(key)
    const peers = packages[bare(key)]?.peerDependencies ?? {}
    for (const deps of [snapshot.dependencies, snapshot.optionalDependencies])
      for (const [name, version] of Object.entries(deps ?? {})) if (!(name in peers)) pending.push([key, keyOf(name, version)])
  }
  return result
}

/** @param {Edge[]} list @returns {Closure} */
const byName = list => {
  /** @type {Closure} */
  const result = new Map()
  for (const [name, version] of list.map(([, child]) => split(child)))
    result.set(name, [...new Set([...(result.get(name) ?? []), version])].sort())
  return new Map([...result].sort(([a], [b]) => a < b ? -1 : 1))
}

/** @param {Record<string, { version: string }> | undefined} deps */
const versions = deps => Object.fromEntries(Object.entries(deps ?? {}).map(([name, { version }]) => [name, version]))

/** make-it-so's runtime dependencies (not its dev ones), and theirs. @param {Lockfile} lock */
const lockedEdges = lock => {
  const root = lock.importers?.['.'] ?? {}
  return edges(lock, { ...versions(root.dependencies), ...versions(root.optionalDependencies) })
}

/** What make-it-so's own lockfile pins. @param {Lockfile} lock */
export const lockedClosure = lock => byName(lockedEdges(lock))

/**
 * What a consumer's lockfile resolved below make-it-so.
 * @param {Lockfile} lock
 * @param {string} name make-it-so's package name
 */
export const installedClosure = (lock, name) => {
  const keys = Object.keys(lock.snapshots ?? {}).filter(key => split(key)[0] === name)
  if (keys.length !== 1) throw new Error(`lockfile has ${keys.length} snapshots of ${name}; expected 1`)
  const { dependencies, optionalDependencies } = /** @type {Snapshot} */ (lock.snapshots?.[keys[0]])
  return byName(edges(lock, { ...dependencies, ...optionalDependencies }))
}

/**
 * Packages whose versions differ, as `name: locked → installed` (`none` for a package only one side has).
 * @param {Closure} locked
 * @param {Closure} installed
 */
export const drift = (locked, installed) => [...new Set([...locked.keys(), ...installed.keys()])].sort()
  .map(name => [name, (locked.get(name) ?? []).join(', ') || 'none', (installed.get(name) ?? []).join(', ') || 'none'])
  .filter(([, want, have]) => want !== have)
  .map(([name, want, have]) => `${name}: ${want} → ${have}`)

/**
 * pnpm overrides pinning make-it-so's dependency closure to its lockfile. A package locked at one version is pinned
 * by name; one locked at several is pinned per dependent (`parent@1.2.3>name`), since which dependent gets which
 * version depends on what else was installed (make-it-so's dev dependencies, for one).
 * @param {Lockfile} lock make-it-so's
 * @param {string} name make-it-so's package name, for its own direct dependencies
 * @returns {Record<string, string>}
 */
export const overrides = (lock, name) => {
  const list = lockedEdges(lock)
  const closure = byName(list)
  /** @type {Record<string, string>} */
  const result = {}
  for (const [pkg, versions] of closure) if (versions.length === 1) result[pkg] = versions[0]
  for (const [parent, child] of list) {
    const [pkg, version] = split(child)
    if ((closure.get(pkg) ?? []).length > 1) result[`${parent ?? name}>${pkg}`] = version
  }
  return Object.fromEntries(Object.entries(result).sort(([a], [b]) => a < b ? -1 : 1))
}

/**
 * The commit installed in place of the one pinned, or null when they agree or the path doesn't say. pnpm installs a
 * `github:` pin at `…/.pnpm/make-it-so@https+++codeload.github.com+<owner>+make-it-so+tar.gz+<sha>…`, cutting a long
 * name short and adding a hash, so the path keeps a prefix of the commit.
 * @param {string} pinned a full commit SHA, from the config repo's `package.json`
 * @param {string} path where the running make-it-so is installed
 * @returns {string | null}
 */
export const stalePin = (pinned, path) => {
  const installed = /\+tar\.gz\+([0-9a-f]{7,40})/.exec(path)?.[1]
  return installed && !pinned.startsWith(installed) ? installed : null
}
