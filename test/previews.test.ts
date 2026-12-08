import { describe, expect, it } from 'vitest'
import { validateConfig } from '../src/config'
import { branchAlias, previewUrl } from '../src/previews'

const site = (o: Record<string, unknown>) =>
  validateConfig({
    org: 'O',
    admins: [],
    sites: {
      www: {
        name: 'Site',
        url: 'https://example.org',
        repos: { private: 'org/site-dev' },
        editable: [{ prefix: 'pages/', ext: ['.tsx'] }],
        commands: { install: 'pnpm install', dev: 'pnpm dev' },
        preview: 'workers-builds',
        prompt: 'Edit pages.',
        ...o,
      },
    },
  }).sites.www

describe('previews', () => {
  it("alias branches as wrangler does: other characters become one dash, trimmed, lowercased", () => {
    expect(['mis/abc123', 'Feature_X', '--a//b--', 'builds-check'].map(branchAlias)).toEqual(['mis-abc123', 'feature-x', 'a-b', 'builds-check'])
  })

  it("name a branch's preview on the site's preview Worker, built by Workers Builds or GitHub Actions", () => {
    expect([
      previewUrl(site({ previewHost: 'epc-www-preview.ryan-b49.workers.dev' }), 'mis/k3x9q0zq2m'),
      previewUrl(site({ preview: 'github-actions', previewHost: 'hccs-www-preview.hccs-ctbk.workers.dev' }), 'mis/k3x9q0zq2m'),
    ]).toEqual(['https://mis-k3x9q0zq2m-epc-www-preview.ryan-b49.workers.dev/', 'https://mis-k3x9q0zq2m-hccs-www-preview.hccs-ctbk.workers.dev/'])
  })

  it("name none without a preview host, or for an alias wrangler would truncate or refuse", () => {
    const s = site({ previewHost: 'a-worker-name-of-forty-two-characters-long.acct.workers.dev' })
    expect([previewUrl(site({}), 'mis/a'), previewUrl(s, 'mis/a'), previewUrl(s, `mis/${'x'.repeat(20)}`), previewUrl(s, '9lives')]).toEqual([
      null,
      'https://mis-a-a-worker-name-of-forty-two-characters-long.acct.workers.dev/',
      null,
      null,
    ])
  })
})
