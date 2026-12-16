/**
 * Where a proposal's preview is, for sites with a preview Worker whose versions are aliased by branch:
 * `<alias>-<worker>.<subdomain>.workers.dev`. Workers Builds names the alias with wrangler's rule (`branchAlias`); a
 * GitHub Actions deploy names it itself. HCCS's (lowercase, other characters to dashes, squeezed, at most 40
 * characters, starting with a letter) agrees with wrangler's on make-it-so's `mis/<id>` branches, the only ones
 * make-it-so names previews for.
 */
import type { SiteConfig } from './config'

/** A DNS label's limit, which the alias and the Worker's name share. */
const MAX_LABEL = 63
const ALIAS = /^[a-z](?:[a-z0-9-]*[a-z0-9])?$/

/** Wrangler's alias for a branch (`sanitizeBranchName` in its `preview-alias` helper, as of 4.171). */
export function branchAlias(branch: string): string {
  return branch
    .replace(/[^a-zA-Z0-9-]/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-+|-+$/g, '')
    .toLowerCase()
}

/** Whether make-it-so can name the site's branch previews, linking them on the session page and in email replies. */
export const namesPreviews = (site: SiteConfig): site is SiteConfig & { previewHost: string } =>
  site.preview !== 'pages' && !!site.previewHost

/**
 * The branch's preview URL, or null when the site has none to name: no `previewHost`, or a branch whose alias
 * wrangler would truncate with a hash or refuse (make-it-so's own `mis/<id>` branches never are).
 */
export function previewUrl(site: SiteConfig, branch: string): string | null {
  if (!namesPreviews(site)) return null
  const alias = branchAlias(branch)
  const worker = site.previewHost.split('.')[0]
  if (!ALIAS.test(alias) || alias.length + 1 + worker.length > MAX_LABEL) return null
  return `https://${alias}-${site.previewHost}/`
}
