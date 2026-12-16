import { describe, expect, it } from 'vitest'
import epcConfig from '../deployments/epc/make-it-so.jsonc?raw'
import hccsConfig from '../deployments/hccs/make-it-so.jsonc?raw'
import devConfig from '../dev/make-it-so.jsonc?raw'
import { ConfigError, parseConfig, validateConfig } from '../src/config'

const problems = (raw: unknown): string[] => {
  try {
    validateConfig(raw)
  } catch (e) {
    if (e instanceof ConfigError) return e.problems
    throw e
  }
  throw new Error('expected a ConfigError')
}

const site = {
  name: 'Site',
  url: 'https://example.org',
  repos: { private: 'org/site-dev' },
  editable: [{ prefix: 'pages/', ext: ['.tsx'] }],
  commands: { install: 'pnpm install', dev: 'pnpm dev' },
  preview: 'pages',
  prompt: 'Edit pages.',
}

describe('parseConfig', () => {
  it('parses the dev deployment, filling defaults', () => {
    expect(parseConfig(devConfig)).toEqual({
      org: 'Example Org',
      url: 'http://localhost:4158',
      admins: ['admin@example.org'],
      loginHost: null,
      sites: {
        www: {
          name: 'Example Org website',
          url: 'https://example.org',
          repos: { private: 'example-org/www-dev', public: 'example-org/www' },
          base: 'main',
          editable: [
            { prefix: 'pages/', ext: ['.ts', '.tsx', '.css', '.scss'] },
            { prefix: 'components/', ext: ['.ts', '.tsx', '.css', '.scss'] },
            { prefix: 'public/images/', ext: ['.jpg', '.jpeg', '.png', '.webp', '.gif', '.avif', '.pdf'] },
            { prefix: 'public/pdf/', ext: ['.pdf'] },
          ],
          commands: { install: 'pnpm install', dev: 'pnpm dev', build: 'pnpm build', test: 'pnpm test' },
          preview: 'workers-builds',
          model: 'claude-opus-5-5',
          prompt:
            "You edit Example Org's website for its board members. Change only page content, components, styles and images. Ask before restructuring a page. Hand anything else to a developer.",
          limits: { proposalsPerDay: 10, usdPerDay: 10 },
          email: { address: 'www@mis.example.org' },
        },
        events: {
          name: 'Example Org events calendar',
          url: 'https://events.example.org',
          repos: { private: 'example-org/events' },
          base: 'main',
          editable: [{ prefix: 'src/content/', ext: ['.md', '.mdx'] }],
          commands: { install: 'pnpm install', dev: 'pnpm dev' },
          preview: 'pages',
          model: 'claude-opus-5-5',
          prompt: "You edit Example Org's events calendar. Change only event pages under src/content/.",
          limits: { proposalsPerDay: 10, usdPerDay: 10 },
        },
      },
      sessions: { prompters: 'starter' },
    })
  })

  it("parses EPC's deployment", () => {
    const { sites, ...rest } = parseConfig(epcConfig)
    const { prompt, ...www } = sites.www
    expect([rest, Object.keys(sites), www, prompt.split('. ')[0]]).toEqual([
      { org: 'Embankment Preservation Coalition', url: 'https://mis.embankment.org', admins: ['ryan@embankment.org'], loginHost: null, sessions: { prompters: 'members' } },
      ['www'],
      {
        name: 'embankment.org',
        url: 'https://embankment.org',
        repos: { private: 'embankmentjc/www-dev', public: 'embankmentjc/www' },
        base: 'main',
        editable: [
          { prefix: 'pages/', ext: ['.ts', '.tsx', '.css', '.scss', '.json'] },
          { prefix: 'components/', ext: ['.ts', '.tsx', '.css', '.scss'] },
          { prefix: 'public/images/', ext: ['.jpg', '.jpeg', '.png', '.webp', '.gif', '.avif', '.pdf'] },
          { prefix: 'public/pdf/', ext: ['.pdf'] },
          { prefix: 'public/css/', ext: ['.css'] },
        ],
        commands: { install: 'pnpm install', dev: 'pnpm dev', build: 'pnpm run build:cf', test: 'pnpm test' },
        preview: 'workers-builds',
        previewHost: 'epc-www-preview.ryan-b49.workers.dev',
        model: 'claude-opus-5-5',
        limits: { proposalsPerDay: 10, usdPerDay: 10 },
        email: { address: 'www@mis.embankment.org' },
      },
      "You edit the Embankment Preservation Coalition's website, embankment.org, for its board and volunteers",
    ])
  })

  it("parses HCCS's deployment", () => {
    const { sites, ...rest } = parseConfig(hccsConfig)
    const { prompt, ...www } = sites.www
    expect([rest, Object.keys(sites), www, prompt.split('. ')[0]]).toEqual([
      { org: 'Hudson County Complete Streets', url: null, admins: ['ryanw@hudcostreets.org'], loginHost: null, sessions: { prompters: 'starter' } },
      ['www'],
      {
        name: 'Hudson County Complete Streets website',
        url: 'https://hudcostreets.org',
        repos: { private: 'hudcostreets/www-dev', public: 'hudcostreets/www' },
        base: 'main',
        editable: [
          { prefix: 'pages/', ext: ['.ts', '.tsx', '.css', '.scss'] },
          { prefix: 'components/', ext: ['.ts', '.tsx', '.css', '.scss'] },
          { prefix: 'styles/', ext: ['.scss'] },
          { prefix: 'public/images/', ext: ['.jpg', '.jpeg', '.png', '.webp', '.gif', '.avif'] },
          { prefix: 'public/docs/', ext: ['.pdf'] },
          { prefix: 'content/', ext: ['.md'] },
        ],
        commands: { install: 'pnpm install', dev: 'pnpm dev', build: 'pnpm build', test: 'pnpm test' },
        preview: 'github-actions',
        previewHost: 'hccs-www-preview.hccs-ctbk.workers.dev',
        model: 'claude-opus-5-5',
        limits: { proposalsPerDay: 10, usdPerDay: 10 },
      },
      "You edit Hudson County Complete Streets' website for its members",
    ])
  })

  it('lowercases admins and trims a login host issuer', () => {
    const config = validateConfig({
      org: 'OA',
      admins: ['Ada@Example.org'],
      loginHost: { issuer: 'https://login.example.org/', clientId: 'mis', name: 'Example' },
      sites: { www: site },
    })
    expect([config.admins, config.loginHost]).toEqual([
      ['ada@example.org'],
      { issuer: 'https://login.example.org', clientId: 'mis', name: 'Example' },
    ])
  })

  it('reports JSONC syntax errors', () => {
    expect(() => parseConfig('{ "org": }')).toThrow(new ConfigError(['offset 9: ValueExpected']))
  })

  it('reports every problem at once', () => {
    expect(
      problems({
        org: '',
        admins: ['not-an-email'],
        extra: 1,
        sessions: { prompters: 'everyone', cap: 3 },
        sites: {
          Bad_Id: site,
          www: {
            ...site,
            url: 'http://example.org',
            repos: { private: 'org/same', public: 'org/same' },
            editable: [
              { prefix: '../escape/', ext: ['tsx'] },
              { prefix: '.github/', ext: ['.svg'] },
            ],
            commands: { install: 'pnpm install' },
            preview: 'netlify',
            previewHost: 'Not A Host',
            model: 'gpt-5',
            limits: { proposalsPerDay: 0, usdPerDay: -1 },
          },
        },
      }),
    ).toEqual([
      '(root).extra: unknown key',
      '(root).org: expected a non-empty string',
      '(root).admins[0]: expected a string matching /^[^\\s@]+@[^\\s@]+\\.[^\\s@]+$/',
      'sessions.cap: unknown key',
      'sessions.prompters: expected one of starter, members',
      'sites.Bad_Id: site id must match /^[a-z][a-z0-9-]{0,31}$/',
      'sites.www.url: expected an https URL',
      'sites.www.repos.public: must differ from repos.private',
      'sites.www.editable[0].prefix: expected a relative directory ending in "/", with no hidden or ".." segments',
      'sites.www.editable[0].ext[0]: expected a string matching /^\\.[a-z0-9]+$/',
      'sites.www.editable[1].prefix: expected a relative directory ending in "/", with no hidden or ".." segments',
      "sites.www.editable[1].ext[0]: .svg is never editable: SVG and HTML can run script on the site's origin",
      'sites.www.commands.dev: expected a non-empty string',
      'sites.www.preview: expected one of workers-builds, github-actions, pages',
      'sites.www.previewHost: doesn\'t match /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\\.)+[a-z]{2,}$/',
      "sites.www.model: make-it-so has no price for gpt-5, so it can't meter it",
      'sites.www.limits.proposalsPerDay: expected a positive integer',
      'sites.www.limits.usdPerDay: expected a positive number of US dollars',
    ])
  })
  it("takes a preview host only for a preview Worker's previews", () => {
    const raw = (preview: string) => ({ org: 'O', admins: [], sites: { www: { ...site, preview, previewHost: 'site-preview.acct.workers.dev' } } })
    expect(problems(raw('pages'))).toEqual(['sites.www.previewHost: only applies to previews of a Worker ("workers-builds" or "github-actions")'])
    expect(['github-actions', 'workers-builds'].map(p => validateConfig(raw(p)).sites.www.previewHost)).toEqual([
      'site-preview.acct.workers.dev',
      'site-preview.acct.workers.dev',
    ])
  })

  it('takes an email address per site, each its own and without a plus, with the URL replies link to', () => {
    const mail = (address: string) => ({ ...site, email: { address } })
    expect(problems({ org: 'O', admins: [], sites: { www: mail('www@mis.example.org'), events: mail('WWW@mis.example.org'), docs: mail('docs+x@mis.example.org') } })).toEqual([
      'sites.docs.email.address: can\'t contain "+": replies are plus-addressed',
      'sites.events.email.address: www@mis.example.org is already site www\'s',
      "url: required when a site takes email: replies link to the session's page",
    ])
    const config = validateConfig({ org: 'O', url: 'https://mis.example.org/', admins: [], sites: { www: mail('WWW@mis.example.org') } })
    expect([config.url, config.sites.www.email]).toEqual(['https://mis.example.org', { address: 'www@mis.example.org' }])
  })
})
