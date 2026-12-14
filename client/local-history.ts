import type { Check } from './card.js'
import type { ClaimText } from './events.js'

export type HistoryItem = Check & ClaimText & {
  id: number; heard: number; listening: string; position: number
  summary?: string | null; retrySummary?: boolean | number; sessionName?: string | null
}
export type HistoryPage = { items: HistoryItem[]; next: string | null }

// Only loopback development without accounts uses browser storage.
function transaction(mode: IDBTransactionMode, run: (store: IDBObjectStore) => void) {
  return new Promise<void>((resolve, reject) => {
    const request = indexedDB.open('factchecker', 2)
    request.onupgradeneeded = event => {
      const store = event.oldVersion === 0
        ? request.result.createObjectStore('checks', { autoIncrement: true })
        : request.transaction!.objectStore('checks')
      store.createIndex('bySession', 'listening')
      if (event.oldVersion === 1) {
        // Earlier checks lack session boundaries. Keep each as its own dated entry.
        const cursor = store.openCursor()
        cursor.onsuccess = () => {
          const row = cursor.result
          if (!row) return
          const listening = new Date(row.value.heard).toISOString() + '/' + row.key
          row.update({ ...row.value, listening, position: 0 })
          row.continue()
        }
      }
    }
    request.onerror = () => reject(request.error)
    request.onsuccess = () => {
      const db = request.result
      try {
        const tx = db.transaction('checks', mode)
        tx.oncomplete = () => resolve()
        tx.onabort = () => reject(tx.error)
        run(tx.objectStore('checks'))
      } catch (error) {
        reject(error)
      } finally {
        db.close()
      }
    }
  })
}

export function saveLocalCheck(check: Omit<HistoryItem, 'id' | 'summary' | 'sessionName' | 'retrySummary'>) {
  return transaction('readwrite', store => store.add(check))
}

export async function localSessionChecks(listening: string) {
  const checks: HistoryItem[] = []
  await transaction('readonly', store => {
    const cursor = store.index('bySession').openCursor(listening)
    cursor.onsuccess = () => {
      const row = cursor.result
      if (!row) return
      checks.push({ ...row.value, id: Number(row.primaryKey) })
      row.continue()
    }
  })
  return checks
}

export function saveLocalSummary(id: number, summary: string, retrySummary: boolean) {
  return transaction('readwrite', store => {
    const request = store.openCursor(id)
    // A listener can delete history while generation is in progress.
    request.onsuccess = () => {
      const row = request.result
      if (row) row.update({ ...row.value, summary, retrySummary })
    }
  })
}

export function renameLocalSession(listening: string, name: string) {
  return transaction('readwrite', store => {
    // Anchor the name to the first saved check, as in account history.
    const request = store.index('bySession').openCursor(listening)
    request.onsuccess = () => {
      const row = request.result
      if (!row) return store.transaction.abort()
      row.update({ ...row.value, sessionName: name || null })
    }
  })
}

export async function localHistoryPage(before: string | null, clear: boolean) {
  const page: HistoryPage = { items: [], next: null }
  if (clear) {
    await transaction('readwrite', store => store.clear())
    return page
  }
  await transaction('readonly', store => {
    const range = before === null ? null : IDBKeyRange.upperBound(before, true)
    const cursor = store.index('bySession').openCursor(range, 'prev')
    let last = ''
    let sessions = 0
    cursor.onsuccess = () => {
      const row = cursor.result
      if (!row) return
      if (row.key !== last) {
        if (++sessions > 25) {
          page.next = last
          return
        }
        last = String(row.key)
      }
      page.items.push({ ...row.value, id: Number(row.primaryKey) })
      row.continue()
    }
  })
  return page
}
