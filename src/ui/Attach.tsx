/** Attaching photos and PDFs to a request: picked, pasted or dropped, shrunk if need be, and uploaded at once. */
import { useEffect, useRef, useState } from 'react'
import type { ClipboardEvent, DragEvent } from 'react'
import { isImage, MAX_ATTACHMENTS, MAX_UPLOAD_BYTES, UPLOAD_TYPES } from '../uploads'
import type { Attachment } from '../uploads'
import { uploadFile, uploadUrl } from './api'

const ACCEPT = Object.keys(UPLOAD_TYPES).join(',')
/** The longest edge a shrunk photo starts from; the site's own conventions resize further. */
const MAX_EDGE = 2560

interface Prepared {
  blob: Blob
  name: string
  type: string
}

const stem = (name: string) => name.replace(/\.[^.]+$/, '')

/**
 * The file as uploaded: as it is if it's an allowed type and small enough; otherwise, if the browser can read it as
 * an image (including HEIC, in Safari), a JPEG small enough.
 */
async function prepare(f: File): Promise<Prepared> {
  if (UPLOAD_TYPES[f.type] && f.size <= MAX_UPLOAD_BYTES) return { blob: f, name: f.name, type: f.type }
  if (!f.type.startsWith('image/')) {
    if (UPLOAD_TYPES[f.type]) throw new Error(`${f.name} is larger than ${(MAX_UPLOAD_BYTES / 1e6).toFixed(1)} MB`)
    throw new Error(`${f.name}: only photos and PDFs can be attached`)
  }
  const bitmap = await createImageBitmap(f).catch(() => {
    throw new Error(`${f.name}: this browser can't read that image; try a JPEG or PNG`)
  })
  const canvas = document.createElement('canvas')
  for (let edge = MAX_EDGE; edge >= 640; edge = Math.round(edge * 0.75)) {
    const scale = Math.min(1, edge / Math.max(bitmap.width, bitmap.height))
    canvas.width = Math.round(bitmap.width * scale)
    canvas.height = Math.round(bitmap.height * scale)
    canvas.getContext('2d')!.drawImage(bitmap, 0, 0, canvas.width, canvas.height)
    const blob = await new Promise<Blob | null>(r => canvas.toBlob(r, 'image/jpeg', 0.85))
    if (blob && blob.size <= MAX_UPLOAD_BYTES) return { blob, name: `${stem(f.name)}.jpg`, type: 'image/jpeg' }
  }
  throw new Error(`${f.name} is too large to attach`)
}

interface Item {
  key: number
  name: string
  /** A local preview, for images. */
  preview: string | null
  state: 'uploading' | 'ready' | 'failed'
  attachment?: Attachment
  error?: string
}

export interface Attachments {
  items: Item[]
  ids: string[]
  busy: boolean
  add(files: Iterable<File>): void
  remove(key: number): void
  clear(): void
  /** Handlers that take files pasted into, or dropped on, a form. */
  onPaste(e: ClipboardEvent): void
  onDrop(e: DragEvent): void
  onDragOver(e: DragEvent): void
}

export function useAttachments(site: string): Attachments {
  const [items, setItems] = useState<Item[]>([])
  const next = useRef(0)
  const update = (key: number, patch: Partial<Item>) => setItems(xs => xs.map(x => (x.key === key ? { ...x, ...patch } : x)))
  // Previews are object URLs: release them with their items.
  const previews = useRef(new Set<string>())
  useEffect(() => () => previews.current.forEach(u => URL.revokeObjectURL(u)), [])

  const add = (files: Iterable<File>) => {
    const room = MAX_ATTACHMENTS - items.length
    for (const f of [...files].slice(0, Math.max(0, room))) {
      const key = next.current++
      const preview = f.type.startsWith('image/') ? URL.createObjectURL(f) : null
      if (preview) previews.current.add(preview)
      setItems(xs => [...xs, { key, name: f.name, preview, state: 'uploading' }])
      prepare(f)
        .then(p => uploadFile(site, p.blob, p.name, p.type))
        .then(attachment => update(key, { state: 'ready', attachment, name: attachment.name }))
        .catch((e: Error) => update(key, { state: 'failed', error: e.message }))
    }
  }
  const files = (list: FileList | null | undefined) => [...(list ?? [])]
  return {
    items,
    ids: items.flatMap(x => (x.attachment ? [x.attachment.id] : [])),
    busy: items.some(x => x.state === 'uploading'),
    add,
    remove: key => setItems(xs => xs.filter(x => x.key !== key)),
    clear: () => setItems([]),
    onPaste: e => {
      const fs = files(e.clipboardData?.files)
      if (!fs.length) return
      e.preventDefault()
      add(fs)
    },
    onDrop: e => {
      const fs = files(e.dataTransfer?.files)
      if (!fs.length) return
      e.preventDefault()
      add(fs)
    },
    onDragOver: e => {
      if ([...(e.dataTransfer?.types ?? [])].includes('Files')) e.preventDefault()
    },
  }
}

/** The attach button. */
export function AttachButton({ att }: { att: Attachments }) {
  const input = useRef<HTMLInputElement>(null)
  return (
    <>
      <input
        ref={input}
        type="file"
        accept={ACCEPT}
        multiple
        hidden
        onChange={e => {
          att.add(e.target.files ?? [])
          e.target.value = ''
        }}
      />
      <button className="button" type="button" disabled={att.items.length >= MAX_ATTACHMENTS} onClick={() => input.current?.click()}>
        Attach photos or PDFs
      </button>
    </>
  )
}

/** What's attached to the message being written, with each upload's progress. */
export function PendingAttachments({ att }: { att: Attachments }) {
  if (!att.items.length) return null
  return (
    <ul className="attachments">
      {att.items.map(x => (
        <li key={x.key} className={x.state}>
          {x.preview ? <img src={x.preview} alt="" /> : <span className="doc">PDF</span>}
          <span className="name">{x.name}</span>
          {x.state === 'uploading' && <span className="muted">uploading…</span>}
          {x.error && <span className="error">{x.error}</span>}
          <button className="button link remove" type="button" aria-label={`Remove ${x.name}`} onClick={() => att.remove(x.key)}>
            ×
          </button>
        </li>
      ))}
    </ul>
  )
}

/** A message's attachments, in the chat: images as thumbnails, PDFs as links, each opening the file. */
export function AttachmentList({ site, attachments }: { site: string; attachments: Attachment[] }) {
  return (
    <ul className="attachments">
      {attachments.map(a => (
        <li key={a.id}>
          <a href={uploadUrl(site, a.id)} target="_blank" rel="noreferrer" title={a.name}>
            {isImage(a.type) ? <img src={uploadUrl(site, a.id)} alt={a.name} loading="lazy" /> : <span className="doc">PDF</span>}
            <span className="name">{a.name}</span>
          </a>
        </li>
      ))}
    </ul>
  )
}
