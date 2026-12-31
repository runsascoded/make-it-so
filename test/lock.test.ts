import { describe, expect, it } from 'vitest'
import { drift, installedClosure, lockedClosure, overrides, parseLock, stalePin } from '../src/cli/lock.js'

/**
 * make-it-so's lockfile, in miniature: a runtime dependency with a dependency, an optional one and a peer (which its
 * dev dependency `tester` satisfies, pulling in `assert-lib`), an alias, and `types` at two versions.
 */
const own = parseLock(`
lockfileVersion: '9.0'
importers:
  .:
    dependencies:
      bundler:
        specifier: ^2.0.0
        version: 2.1.0(tester@1.0.0)
      mail:
        specifier: ^4.2.0
        version: 4.2.1
      width-cjs:
        specifier: npm:width@^4
        version: width@4.2.3
    devDependencies:
      tester:
        specifier: ^1.0.0
        version: 1.0.0
packages:
  bundler@2.1.0:
    peerDependencies:
      tester: '*'
  native-darwin@2.1.0: {}
  mail@4.2.1: {}
  width@4.2.3: {}
  tester@1.0.0: {}
  assert-lib@3.0.0: {}
  types@1.0.0: {}
  types@2.0.0: {}
  util@1.0.0: {}
snapshots:
  bundler@2.1.0(tester@1.0.0):
    dependencies:
      tester: 1.0.0
      types: 2.0.0
      util: 1.0.0
    optionalDependencies:
      native-darwin: 2.1.0
  native-darwin@2.1.0: {}
  mail@4.2.1:
    dependencies:
      types: 1.0.0
  width@4.2.3: {}
  tester@1.0.0:
    dependencies:
      assert-lib: 3.0.0
  assert-lib@3.0.0: {}
  types@1.0.0: {}
  types@2.0.0: {}
  util@1.0.0:
    dependencies:
      types: 2.0.0
`)

/** A config repo's lockfile, with make-it-so's dependencies resolved afresh: newer `mail` and `util`, one `types`. */
const consumer = parseLock(`
lockfileVersion: '9.0'
importers:
  .:
    dependencies:
      make-it-so:
        specifier: github:runsascoded/make-it-so#0123
        version: https://codeload.github.com/runsascoded/make-it-so/tar.gz/0123
snapshots:
  make-it-so@https://codeload.github.com/runsascoded/make-it-so/tar.gz/0123:
    dependencies:
      bundler: 2.1.0
      mail: 4.3.0
      width-cjs: width@4.2.3
  bundler@2.1.0:
    dependencies:
      types: 2.0.0
      util: 1.1.0
    optionalDependencies:
      native-darwin: 2.1.0
  native-darwin@2.1.0: {}
  mail@4.3.0:
    dependencies:
      types: 2.0.0
  width@4.2.3: {}
  types@2.0.0: {}
  util@1.1.0:
    dependencies:
      types: 2.0.0
`)

describe('lockedClosure', () => {
  it('walks runtime dependencies, optional ones and aliases, skipping peers and dev dependencies', () => {
    expect(lockedClosure(own)).toEqual(new Map([
      ['bundler', ['2.1.0']],
      ['mail', ['4.2.1']],
      ['native-darwin', ['2.1.0']],
      ['types', ['1.0.0', '2.0.0']],
      ['util', ['1.0.0']],
      ['width', ['4.2.3']],
    ]))
  })

  it('refuses a lockfile missing a snapshot', () => {
    const { snapshots = {} } = own
    const { 'util@1.0.0': _, ...rest } = snapshots
    expect(() => lockedClosure({ ...own, snapshots: rest })).toThrow('lockfile has no snapshot util@1.0.0')
  })
})

describe('installedClosure', () => {
  it("walks from the consumer's make-it-so", () => {
    expect(installedClosure(consumer, 'make-it-so')).toEqual(new Map([
      ['bundler', ['2.1.0']],
      ['mail', ['4.3.0']],
      ['native-darwin', ['2.1.0']],
      ['types', ['2.0.0']],
      ['util', ['1.1.0']],
      ['width', ['4.2.3']],
    ]))
  })

  it('needs exactly one make-it-so', () => {
    expect(() => installedClosure(own, 'make-it-so')).toThrow('lockfile has 0 snapshots of make-it-so; expected 1')
  })
})

describe('drift', () => {
  it('lists each package whose versions differ, locked → installed', () => {
    expect(drift(lockedClosure(own), installedClosure(consumer, 'make-it-so'))).toEqual([
      'mail: 4.2.1 → 4.3.0',
      'types: 1.0.0, 2.0.0 → 2.0.0',
      'util: 1.0.0 → 1.1.0',
    ])
  })

  it('marks a package only one side has', () => {
    expect(drift(new Map([['a', ['1.0.0']]]), new Map([['b', ['2.0.0']]]))).toEqual(['a: 1.0.0 → none', 'b: none → 2.0.0'])
  })

  it('is empty when they match', () => {
    expect(drift(lockedClosure(own), lockedClosure(own))).toEqual([])
  })
})

describe('overrides', () => {
  it('pins a package by name, or per dependent when it is locked at several versions', () => {
    expect(overrides(own, 'make-it-so')).toEqual({
      'bundler': '2.1.0',
      'bundler@2.1.0>types': '2.0.0',
      'mail': '4.2.1',
      'mail@4.2.1>types': '1.0.0',
      'native-darwin': '2.1.0',
      'util': '1.0.0',
      'util@1.0.0>types': '2.0.0',
      'width': '4.2.3',
    })
  })

  it("keys make-it-so's own dependency on a several-version package by its name", () => {
    const lock = parseLock(`
importers:
  .:
    dependencies:
      types: { specifier: ^1.0.0, version: 1.0.0 }
      mail: { specifier: ^4.2.0, version: 4.2.1 }
snapshots:
  types@1.0.0: {}
  types@2.0.0: {}
  mail@4.2.1:
    dependencies:
      types: 2.0.0
`)
    expect(overrides(lock, 'make-it-so')).toEqual({
      'mail': '4.2.1',
      'mail@4.2.1>types': '2.0.0',
      'make-it-so>types': '1.0.0',
    })
  })
})

describe('stalePin', () => {
  const pin = '8e58bf218b73dbbe486996335afaeb7cd3baf12b'
  const at = (sha: string) => `/c/org/.make-it-so/node_modules/.pnpm/make-it-so@https+++codeload.github.com+runsascoded+make-it-so+tar.gz+${sha}/node_modules/make-it-so`
  it('finds the installed commit in pnpm\'s path, cut short or whole, and nothing in a checkout\'s', () => {
    expect([
      stalePin(pin, at('8e58bf218b73dbbe48_fea19031ae8a8d8caa35c0e78dbc8b26')),
      stalePin(pin, at(pin)),
      stalePin(pin, at('be7fde0fdcf8a83176_0d2c9d4b0f6e1a7c3b5d8e2f4a6c8e0b')),
      stalePin(pin, at('be7fde0fdcf8a83176a85cec614906232322ff55')),
      stalePin(pin, '/c/rac/make-it-so'),
    ]).toEqual([null, null, 'be7fde0fdcf8a83176', 'be7fde0fdcf8a83176a85cec614906232322ff55', null])
  })
})
