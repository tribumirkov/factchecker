export type Status = 'supported' | 'contradicted' | 'unclear' | 'unavailable'
export type Source = { title: string; url: string; offset: number }
export type ClaimText = { excerpt: string; followUp?: string | null; interpretation?: string | null }
export type SessionEvent =
  | { type: 'ready' | 'stopped' }
  | { type: 'done'; interrupted?: boolean }
  | { type: 'notice'; message: string }
  | ({ type: 'claim'; id: string; atMs: number } & ClaimText)
  | { type: 'result'; id: string; status: Status; explanation: string; sources: Source[] }
