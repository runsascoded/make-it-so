import { describe, expect, it } from 'vitest'
import { validateConfig } from '../src/config'
import { can, invalidScopes, isAdmin, roleFor } from '../src/scopes'

const site = {
  name: 'Site',
  url: 'https://example.org',
  repos: { private: 'org/site' },
  editable: [{ prefix: 'pages/', ext: ['.tsx'] }],
  commands: { install: 'pnpm install', dev: 'pnpm dev' },
  preview: 'pages',
  prompt: 'Edit pages.',
}
const config = validateConfig({ org: 'Org', admins: [], sites: { www: site, events: site } })

describe('roles', () => {
  it('resolves a role per site', () => {
    const scopes = ['www:propose', 'events:approve']
    expect([roleFor(scopes, 'www'), roleFor(scopes, 'events'), roleFor(['www:approve'], 'events')]).toEqual([
      'propose',
      'approve',
      null,
    ])
  })

  it('gives admins and config admins every role', () => {
    expect([roleFor(['admin'], 'www'), roleFor(['*'], 'events'), isAdmin(['*']), isAdmin(['admin']), isAdmin(['www:approve'])]).toEqual([
      'approve',
      'approve',
      true,
      true,
      false,
    ])
  })

  it('lets a publisher propose, but not an editor approve', () => {
    expect([can(['www:approve'], 'www', 'propose'), can(['www:propose'], 'www', 'approve'), can(['www:propose'], 'www', 'propose')]).toEqual([
      true,
      false,
      true,
    ])
  })

  it('accepts only roles on configured sites, and admin', () => {
    expect(invalidScopes(['www:propose', 'events:approve', 'admin', '*', 'blog:propose', 'www:publish', 'www:approve:x', 'www'], config)).toEqual([
      '*',
      'blog:propose',
      'www:publish',
      'www:approve:x',
      'www',
    ])
  })
})
