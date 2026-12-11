export type Status = 'supported' | 'contradicted' | 'unclear' | 'unavailable'
export type Source = { title: string; url: string; offset: number }
export type SessionEvent =
  | { type: 'ready' | 'stopped' | 'done' }
  | { type: 'notice'; message: string }
  | { type: 'claim'; id: string; excerpt: string; atMs: number }
  | { type: 'result'; id: string; status: Status; explanation: string; sources: Source[] }
