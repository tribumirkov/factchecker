// Index committed speech once, in memory, for the duration of this talk.
const words = new Intl.Segmenter(undefined, { granularity: 'word' })

function terms(text) {
  const result = new Set()
  for (const word of words.segment(text.normalize('NFKC').toLowerCase())) {
    if (word.isWordLike) result.add(word.segment)
  }
  return result
}

export class Conversation {
  #turns = []
  #counts = new Map()

  add(text, background = []) {
    if (!text) return
    // At a forced cut a turn can contain three large transcription responses.
    // Keep its end available even if the whole turn exceeds the recent window.
    if (text.length > 4000) {
      const space = text.lastIndexOf(' ', 3500)
      const end = space > 2000 ? space : 3500
      this.add(text.slice(0, end), background)
      this.add(text.slice(end).trimStart(), background)
      return
    }
    const keys = terms(text)
    for (const key of keys) this.#counts.set(key, (this.#counts.get(key) ?? 0) + 1)
    this.#turns.push({ text, keys, background: background.filter(quote => text.includes(quote)) })
  }

  clear() {
    this.#turns = []
    this.#counts.clear()
  }

  before(current) {
    // Keep the immediate exchange intact, including pronouns without a keyword match.
    const turns = this.#turns
    const selected = new Map()
    let remaining = 4000
    let older = turns.length
    while (older && turns[older - 1].text.length <= remaining) {
      const { text } = turns[--older]
      selected.set(older, text)
      remaining -= text.length + 1
    }
    if (!older) return turns.map(turn => turn.text).join('\n')

    // Retrieve older turns by distinctive shared words. The preceding turn can
    // name the subject of a fragment such as "And only in winter."
    const query = terms(current)
    for (const key of turns.at(-1).keys) query.add(key)
    const ranked = []
    for (let i = 0; i < older; i++) {
      let score = 0
      for (const key of turns[i].keys) if (query.has(key)) score += 1 / this.#counts.get(key)
      if (score) ranked.push({ i, score })
    }
    remaining = 6000
    for (const { i } of ranked.sort((a, b) => b.score - a.score || b.i - a.i)) {
      const { text } = turns[i]
      if (text.length > remaining) continue
      selected.set(i, text)
      remaining -= text.length + 1
    }
    // A topic, definition or location can apply much later without any
    // shared words. Preserve exact setup phrases outside the retrieved turns.
    remaining = 3000
    for (let i = older - 1; i >= 0; i--) {
      if (selected.has(i)) continue
      const text = turns[i].background.join('\n')
      if (!text || text.length > remaining) continue
      selected.set(i, text)
      remaining -= text.length + 1
    }
    const lines = []
    let last = -1
    for (const i of [...selected.keys()].sort((a, b) => a - b)) {
      if (i !== last + 1) lines.push('[turns omitted]')
      lines.push(selected.get(i))
      last = i
    }
    if (last !== turns.length - 1) lines.push('[turns omitted]')
    return lines.join('\n')
  }
}
