/**
 * Uploads' files, in R2 (`UPLOADS`), at `<site>/<upload id>`. D1's `uploads` table (`store.ts`) records each one: who
 * sent it, its name, type and size, and the session it's attached to.
 */
import { newId } from '../ids'
import type { Attachment } from '../uploads'
import type { Env } from './env'
import { store } from './store'

export const uploadKey = (site: string, id: string) => `${site}/${id}`

/** Store a file, then record it, so that every recorded upload has its file. */
export async function saveUpload(
  env: Pick<Env, 'DB' | 'UPLOADS'>,
  u: { site: string; member: string; name: string; type: string; data: Uint8Array },
): Promise<Attachment> {
  const id = newId()
  await env.UPLOADS.put(uploadKey(u.site, id), u.data, { httpMetadata: { contentType: u.type } })
  return store(env.DB).addUpload({ id, site: u.site, member: u.member, name: u.name, type: u.type, size: u.data.byteLength })
}

/** An upload's file. Those from before R2 (migration 0007) are still in D1. */
export async function uploadBody(env: Pick<Env, 'DB' | 'UPLOADS'>, site: string, id: string): Promise<ReadableStream<Uint8Array>> {
  const o = await env.UPLOADS.get(uploadKey(site, id))
  if (o) return o.body
  const data = await store(env.DB).uploadDataInD1(id)
  if (!data) throw new Error(`no file for upload ${id}`)
  return new Blob([data]).stream()
}
