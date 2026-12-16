import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import type { Block, EmailThread, HeldReply, HoldDecision, Members, Meta, Participant, Proposal, ProposalEvent, ReplyDecision, Session, SessionUsage, SiteSummary } from '../types'
import type { Attachment } from '../uploads'

export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message)
  }
}

async function call<T>(path: string, init?: { method: string; body?: unknown }): Promise<T> {
  const res = await fetch(path, {
    method: init?.method ?? 'GET',
    credentials: 'same-origin',
    headers: init?.body === undefined ? undefined : { 'content-type': 'application/json' },
    body: init?.body === undefined ? undefined : JSON.stringify(init.body),
  })
  const data = await res.json().catch(() => null)
  if (!res.ok) throw new ApiError(res.status, (data as { error?: string } | null)?.error ?? `${res.status} ${res.statusText}`)
  return data as T
}

const errorOf = async (res: Response) =>
  new ApiError(res.status, ((await res.json().catch(() => null)) as { error?: string } | null)?.error ?? `${res.status} ${res.statusText}`)

/** Upload a file to attach to a message: the body is the file itself. */
export async function uploadFile(site: string, blob: Blob, name: string, type: string): Promise<Attachment> {
  const res = await fetch(`/api/sites/${encodeURIComponent(site)}/uploads`, {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'content-type': type, 'x-file-name': encodeURIComponent(name) },
    body: blob,
  })
  if (!res.ok) throw await errorOf(res)
  return (await res.json()) as Attachment
}

export const uploadUrl = (site: string, id: string) => `/api/sites/${encodeURIComponent(site)}/uploads/${encodeURIComponent(id)}`

export const useMeta = () => useQuery({ queryKey: ['meta'], queryFn: () => call<Meta>('/api/meta'), staleTime: Infinity })

export const useSites = () => useQuery({ queryKey: ['sites'], queryFn: () => call<SiteSummary[]>('/api/sites') })

export interface SiteDetail {
  site: SiteSummary
  sessions: Session[]
  proposals: Proposal[]
}

export const useSite = (site: string) =>
  useQuery({ queryKey: ['site', site], queryFn: () => call<SiteDetail>(`/api/sites/${encodeURIComponent(site)}`) })

export interface SessionDetail {
  site: SiteSummary
  session: Session
  proposal: Proposal
  journal: Block[]
  events: ProposalEvent[]
  usage: SessionUsage
  /** The session's email thread, if it started by email. */
  email: EmailThread | null
  /** Replies on it waiting for an admin; for admins only, empty for anyone else. */
  heldReplies: HeldReply[]
  /** Its people, the starter first, each with whether they may prompt it. */
  participants: (Participant & { canPrompt: boolean })[]
  /** Whether the viewer may prompt it: send messages, start or stop its agent, add people. */
  canPrompt: boolean
}

const sessionUrl = (site: string, id: string) => `/api/sites/${encodeURIComponent(site)}/sessions/${encodeURIComponent(id)}`

export const useSession = (site: string, id: string) =>
  useQuery({
    queryKey: ['session', site, id],
    queryFn: () => call<SessionDetail>(sessionUrl(site, id)),
    // Follow the agent while it works; a session waiting on its member changes only when they act.
    // Fast while the agent works; slower while it waits, so a turn started from elsewhere still shows up.
    refetchInterval: q => {
      const s = q.state.data?.session
      if (s?.lifecycle !== 'running') return false
      return s.attention === 'ok' ? 2_000 : 10_000
    },
  })

export function useRunSession(site: string, id: string) {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: () => call<{ status: 'started' | 'running' | 'failed' }>(`${sessionUrl(site, id)}/run`, { method: 'POST', body: {} }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['session', site, id] }),
  })
}

/** Stop the agent's work on a turn. It ends within seconds; the session's next fetches show it. */
export function useStopTurn(site: string, id: string) {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (turn: number) => call<{ status: 'stopping' }>(`${sessionUrl(site, id)}/stop`, { method: 'POST', body: { turn } }),
    // On a refusal too: the turn has ended, so the page is behind.
    onSettled: () => qc.invalidateQueries({ queryKey: ['session', site, id] }),
  })
}

/** An admin's decision on held email: run the thread, admit its sender and run it, or reject it. */
export function useDecideHold(site: string, id: string) {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (decision: HoldDecision) => call<{ thread: EmailThread }>(`${sessionUrl(site, id)}/hold`, { method: 'POST', body: { decision } }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['session', site, id] }),
  })
}

/** An admin's decision on a held reply: use it as the session's next message, or discard it. */
export function useDecideReply(site: string, id: string) {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: ({ reply, decision }: { reply: string; decision: ReplyDecision }) =>
      call<{ heldReplies: HeldReply[] }>(`${sessionUrl(site, id)}/replies/${encodeURIComponent(reply)}`, { method: 'POST', body: { decision } }),
    // On a refusal too: another admin decided first, so the page is behind.
    onSettled: () => qc.invalidateQueries({ queryKey: ['session', site, id] }),
  })
}

export function useSendMessage(site: string, id: string) {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (body: { text: string; attachments: string[] }) =>
      call<{ turn: number; seq: number }>(`${sessionUrl(site, id)}/messages`, { method: 'POST', body }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['session', site, id] }),
  })
}

export function useAddParticipant(site: string, id: string) {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (email: string) => call(`${sessionUrl(site, id)}/participants`, { method: 'POST', body: { email } }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['session', site, id] }),
  })
}

export function useRemoveParticipant(site: string, id: string) {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (email: string) => call(`${sessionUrl(site, id)}/participants/${encodeURIComponent(email)}`, { method: 'DELETE' }),
    onSettled: () => qc.invalidateQueries({ queryKey: ['session', site, id] }),
  })
}

export function useCreateSession(site: string) {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (body: { title?: string; prompt?: string; proposalId?: string; attachments?: string[] }) =>
      call<{ session: Session; proposal: Proposal }>(`/api/sites/${encodeURIComponent(site)}/sessions`, { method: 'POST', body }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['site', site] }),
  })
}

export const useMembers = () => useQuery({ queryKey: ['members'], queryFn: () => call<Members>('/api/members') })

export function usePutMember() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: ({ email, scopes, note }: { email: string; scopes: string[]; note?: string | null }) =>
      call(`/api/members/${encodeURIComponent(email)}`, { method: 'PUT', body: { scopes, note } }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['members'] }),
  })
}

export function useRemoveMember() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (email: string) => call(`/api/members/${encodeURIComponent(email)}`, { method: 'DELETE' }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['members'] }),
  })
}

export async function signOut() {
  await fetch('/api/auth/logout', { method: 'POST', credentials: 'same-origin' })
}
