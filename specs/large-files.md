# Large files in edited sites: DVX + R2, embeds, links

From the `hccs.dev` session, 2026-12-06. Status: proposal, not scheduled. It builds on attachments (slice 3) and the change boundary (`src/changes.ts`).

## Context

Editors will attach files the site should serve: photos, PDFs, slide decks, video. Committing them to the site repo works for small files, but history keeps every version forever, and GitHub and Workers static assets both have hard limits.

Few files a site serves should be large (Ryan, 2026-12-06):
- **Video is streamed** from YouTube, Vimeo or Cloudflare Stream, which serve adaptive bitrates. An mp4 on R2 with `Range` support plays progressively but has no adaptive bitrate, so it suits short clips only.
- **Images are resized before serving.** A 3–8 MB phone original becomes 100–500 KB.
- **PDFs are the main exception, and most compress.** HCCS's Squarespace site hosted 22 PDFs, all now in `hudcostreets/www` under `public/docs/`. Ghostscript at 150 dpi (`-dPDFSETTINGS=/ebook`) took its two slide decks from 12.8 to 4.1 MB and 6.9 to 1.3 MB, with no visible difference at screen size. A 139-page study (6.7 MB) and a deck of full-page 144-dpi JPEGs (6.2 MB) don't shrink, and both are fine to serve.

So DVX's job is less "serve big files" than keeping Git small over years:
- originals and sources that aren't served (camera originals, print-ready flyers, source decks);
- collections whose small files add up (an event-photo archive);
- the history left behind when binaries are replaced;
- the occasional large document that doesn't compress.

Optimizing first (images and PDFs) is the first line, and make-it-so should do it by default.

Today the change boundary refuses any file over 10 MiB, or 25 MiB in all (`MAX_FILE_BYTES`, `MAX_TOTAL_BYTES`). That is a cap, not a plan.

Ryan (2026-12-06):
- make-it-so should integrate with [DVX] so large files don't bloat Git.
- Past a size threshold, files default to DVX.
- Collections of small files that exceed a threshold together get DVX-tracked as a directory.
- The agent can discuss the choice with the editor, or make it at runtime.
- Some media is better linked to, or embedded with the host's own embed code (YouTube etc.).

## Requirements

### Where each file goes

The agent picks one of five homes per attachment, following the site's policy. It asks the editor when the choice changes what visitors see, e.g. "Host this 13 MB deck on the site, or link to your Google Slides?"

1. **Git, after optimization.**
   - Images are resized to the site's maximum (default 2400 px on the long edge) and re-encoded (WebP or JPEG, ~80 quality). Metadata is stripped, which matters most for GPS location in members' phone photos. A typical 3–8 MB phone photo becomes 200–500 KB and stays in Git.
   - PDFs over ~2 MB get a 150-dpi Ghostscript pass. It is kept only if it saves a lot and a rendered comparison shows no visible loss; some PDFs grow.
   - The original is not committed by default.
2. **DVX, one file.** Anything over `git_max_file` after optimization (proposed default 5 MiB). Anything over 25 MiB must go here: that is Workers' per-file limit for static assets.
3. **DVX, one directory.** A directory (e.g. an event's photo gallery) is tracked as a unit once its Git-tracked total would pass `git_max_dir` (proposed default 25 MiB).
4. **Embed.** A provider from the site's allowlist, through a site component like `<Embed kind="youtube" id=… title=…/>`. The agent never writes iframe HTML; `.html` is floor-blocked anyway. Video defaults to this, via the org's YouTube channel and `youtube-nocookie.com`.
5. **Link out.** For content the org doesn't need to own a copy of.

Guidance for the prompt:
- **Documents of record** (letters, filings, resolutions) are self-hosted. Embeds and links depend on someone's Google account staying shared, and volunteer orgs lose those when people leave.
- **Google Photos has no official embed.** Link to the shared album, or import a chosen handful of photos as optimized images; ask the editor which.
- **Google Slides and Docs** ("Publish to the web") embeds are fine for living documents, not for records.

### Enforcement (controller, not prompt)

The agent creates `.dvc` files with `dvx add`, so honest ones are well formed, and the agent can check its own work as it goes. That check is advisory. The controller re-checks because whatever leaves the sandbox is untrusted; that is the same reason it re-checks paths today. An agent misled by an attachment or a page, or an editor fishing for it, can hand-write a `.dvc`.

What a bad one does is out of proportion to the cost of the check:
- a `cmd` runs on a developer's laptop at their next `dvx run`;
- a tracked `x.html` gets uploaded bytes served as HTML from the org's own domain.

A bad `.dvc` is visible in the proposal's PR diff, but nothing ensures someone reads it there. Publishers approve from the preview and the session, and a developer running `dvx run` after a merge doesn't re-read every `.dvc`. The controller's check means nobody has to.

The check is a strict parse of a small YAML file, beside `floorViolation`.

- **Size rules.** A Git blob over `git_max_file` is refused with a reason that names the DVX route. So is a change that takes a directory past `git_max_dir`. The prompt's job is to make refusals rare, not to enforce.
- **`.dvc` files are editable only under the site's media prefix (`media/`), and parsed strictly.** Each may hold only `outs: [{md5, size, hash: md5, path}]`. Refuse:
  - `meta.computation`, `cmd`, `deps` or URL provenance: a developer's later `dvx run`/`dvx update` would execute or fetch them;
  - any `outs[].path` that is absolute or contains `..`;
  - any path whose extension fails the site's rules or the floor. Otherwise `media/x.html.dvc` would serve HTML from the site's origin.
- **`.dir` manifests get the same check per entry.**
- **Every hash must be accounted for.** It is either this session's attachment, whose md5 and size the controller computed while storing it, or an object already in the remote. Unknown hashes are refused.
- **The sandbox holds no R2 credentials.** On accepting the change set, the controller promotes each attachment to its content-addressed key (`files/md5/ab/cdef…`). It also writes any `.dir` manifest, after validating it.
- **`.gitignore` stays a floor violation (hidden path).** DVC writes `.gitignore` entries beside each tracked file. The site instead commits one developer-owned `media/.gitignore` that ignores everything except `*.dvc`. The controller drops `.gitignore` changes from DVX's output; better, DVX gets an option not to write them.

### Serving (site Worker)

- **Layout.** DVX-tracked files live in `media/`, outside `public/`, so the asset build never copies them.
- **Routing.** The Worker owns `/media/*`: `assets.run_worker_first: ["/media/*"]`, explicit rather than relying on `not_found_handling` order.
- **Path lookup.** A build step reads `media/**/*.dvc` into a path → `{md5, size}` manifest, bundled into the Worker. Builds need no R2 credentials and download nothing. Directory entries resolve at runtime: fetch the `.dir` object from R2 (immutable, so cache it), then find the file's entry.
- **Responses.** GET and HEAD with `Range` (R2 `get` takes ranges; PDFs and video need them) and `ETag` = md5. `Content-Type` comes from an extension allowlist, plus `X-Content-Type-Options: nosniff`; anything else gets `Content-Disposition: attachment`.
- **Unmerged uploads stay private.** The Worker serves only paths in its own build's manifest, never arbitrary hashes. Preview Workers (behind sign-in) see their branch's files; production sees only merged ones.
- **Previews cost nothing to copy.** Preview and production share one content-addressed bucket, so a preview needs no copying and a merge moves nothing. The catch: the preview Worker gets a binding to the production media bucket. That is acceptable because Worker code is developer-owned (not editable).
- **Local dev.**
  - The sandbox's dev server serves `media/` from disk (the agent's `dvx add` leaves the file in the workspace).
  - Developers `dvx pull` with read credentials.
  - Without credentials, e.g. a clone of the public repo, a dev middleware proxies missing `/media/*` paths to the live site.

### Editor and approver UI

- The proposal lists each file with its size, its home (in the repo, large-file storage, embedded or linked) and a thumbnail.
- Uploads over the Worker request-body limit (100 MB on Free/Pro) go through R2 multipart in chunks. Per-site caps still apply.

### Config (per site)

```jsonc
"media": {
  "remote": { "bucket": "hccs-media" },     // R2 bucket, the DVX remote (hash layout)
  "dir": "media/",
  "gitMaxFile": "5MiB",
  "gitMaxDir": "25MiB",
  "image": { "maxPx": 2400 },
  "embeds": ["youtube", "vimeo", "google-slides", "google-maps", "actionnetwork"]
}
```

- Each embed provider has an ID pattern, checked by the site component and mirrored in the site's CSP `frame-src`.
- The site's `editable` rules gain `{ "prefix": "media/", "ext": [".dvc"] }`. Tracked paths are checked against the rules as if they were the file itself.

## Implementation Notes

- **Use DVX's hash layout.** DVX's path-addressed layout (`~/c/dvx/specs/hf-path-addressed-remote.md`) would make serving trivial. But branches would fight over the same path, and previews need per-branch versions, so this design uses the hash layout.
- **Hashing.** DVC hashes with md5, and Workers' `crypto.DigestStream` supports MD5, so the controller can hash an attachment while streaming it into R2. Verify before relying on it. Don't use R2's ETag: multipart ETags aren't md5s.
- **Keeping originals (later).** Commit the optimized image to Git. DVX-track the original under `media/originals/`, with provenance written by the controller rather than the agent. That records how the web version was made, which fits DVX's per-file provenance.
- **Garbage.** Objects from abandoned proposals are unreferenced. Run a periodic `dvx gc` over all refs of both repos, with a grace period (see `~/c/dvx/specs/gc-orphans.md`). R2 storage is ~$0.015/GB-month with no egress fees, so this is low priority.
- **HCCS needs none of this yet.** All 22 of its Squarespace PDFs fit in Git once the decks are recompressed (`public/docs/` is ~31 MB).
  - Its events collection (216 events, mostly recurring rides) serves ~19 MB of optimized images (WebP, ≤1600 px), from 125 MB of originals now kept in `originals/squarespace/`.
  - Its first DVX case will likely be originals or a photo archive. Build this when a site needs it.
- **Provenance for imports.** A developer importing files from an old site can use `dvx import-url` to record where each came from. Agent-written `.dvc` files can't carry that provenance (see Enforcement).
- **Code to reuse.** `src/changes.ts` already has the floor, `allowedBy` and the size limits; the `.dvc` and `.dir` checks belong beside them, with exact tests in the same style.

## Acceptance Criteria

- On a test site, an editor attaches a 4 MB phone photo. The agent commits an optimized image under the Git threshold, with EXIF GPS removed.
- A 13 MB slide deck of photos comes out of the PDF pass at a few MB and goes to Git; one that grows is left as it was.
- An editor attaches a 13 MB PDF that doesn't compress.
  - The change set contains `media/<name>.pdf.dvc` and no PDF bytes.
  - The controller has put the object at its md5 key.
  - The preview serves `/media/<name>.pdf` with the right `Content-Type`, `ETag` and working `Range` requests.
  - Production doesn't serve it until merge.
- An editor attaches 40 gallery photos totalling over `gitMaxDir`. The change set tracks the directory with one `.dvc`, and every entry is served.
- Change sets are refused with exact reasons when they contain:
  - a hand-written `.dvc` with `cmd`, `deps`, an unknown md5, an `.html`/`.svg` path, or a path escaping `media/`;
  - a 6 MiB Git blob.
- A YouTube link becomes `<Embed kind="youtube" …/>`, and an unlisted provider is refused.
- Tests in `test/` cover the `.dvc`/`.dir` parser and every refusal above.

[DVX]: https://github.com/runsascoded/dvx
