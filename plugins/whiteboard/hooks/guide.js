// The guide that tells a Claude in a fresh session the board exists (pure: no $ here; register.js
// hooks it up). Both texts are handed to the model with the person's prompt as prompt.submit
// `context` blocks, which the person does not see; the prompt itself is not touched.
//
// short  the fixed text below, handed over with the person's prompt whenever the model's
//        conversation does not hold it: the first prompt of a session, and the first after
//        /clear or a compaction (hasGuideIn). It never holds a card, a count, a time or anything
//        else of the session, and once handed over it stays where it is in the conversation.
// full   short, plus a few lines on which tool to use for what, on a turn whose message holds
//        one of the keywords, and at most once in GUIDE_EVERY turns.
// off    nothing added.
//
// The person sees the board as 「ホワイトボード」 (board.js BOARD_NAME); the texts say ボード, which
// that name holds, and the keyword ボード matches it too (keywords match as parts of the message).

/** The guide's text: fixed. Keep it to a sentence or two. */
export const GUIDE_SHORT =
  '作業ボード（mcp__whiteboard__*）があります。使う前に open_board で名前のボードにつなぐ。流れる手順・URL・状況はカードに残し、読むなら list_cards を titles_only か query で。使い方は ToolSearch で whiteboard を引く。'

/** The few lines of `full`: which tool for what, and how to pin. Fixed too. */
export const GUIDE_FULL =
  'ボードの使い分け: つないでいなければ先に open_board。全文を書き直すのは set_card。一部だけ変えるときは edit_card（本文中の find を replace に置き換える。一致が 1 箇所のときだけ）、末尾に足すだけなら append_card。' +
  '読むときは list_cards を titles_only か query で呼び、必要なカードだけ id で読む。' +
  '人が常に見ていたいカード（今の手順の全体像、URL の一覧）だけ pin: true にし、使いすぎない。済んだカードは remove_card で消す。'

/** The most turns `full` waits before it adds the lines again: once in this many. */
export const GUIDE_EVERY = 5

export const GUIDE_MODES = ['off', 'short', 'full']

/** The setting `guide`: one of the three; anything else is `short`. */
export const guideModeOf = (options) => (GUIDE_MODES.includes(options?.guide) ? options.guide : 'short')

/** The setting `guideKeywords`, "a,b" (a full-width comma or 、 splits too): the words, blanks dropped, lower-cased. */
export function keywordsOf(options) {
  const raw = typeof options?.guideKeywords === 'string' ? options.guideKeywords : 'ボード,whiteboard'
  return raw
    .split(/[,，、]/)
    .map((w) => w.trim().toLowerCase())
    .filter((w) => w !== '')
}

/**
 * The turns' counter of `full`. `next(prompt)` is called for each message the person sends and
 * answers the lines to hand over, or '' for none: the message must hold a keyword (any case),
 * and the lines must not have been given in the last GUIDE_EVERY - 1 turns before it.
 */
export function makeGuideTurns(keywords) {
  const lines = GUIDE_FULL
  let turn = 0
  let last = null
  return (prompt) => {
    turn++
    const text = typeof prompt === 'string' ? prompt.toLowerCase() : ''
    if (!keywords.some((w) => text.includes(w))) return ''
    if (last !== null && turn - last < GUIDE_EVERY) return ''
    last = turn
    return lines
  }
}

// ---- The model's conversation, looked at (register.js lookConversation)

/**
 * Whether the conversation (`$.session.messages({ as: 'api' })`) holds the guide's text in a
 * user message: handed over earlier and not yet compacted away or cleared.
 */
export const hasGuideIn = (messages) =>
  Array.isArray(messages) &&
  messages.some((m) => m?.role === 'user' && Array.isArray(m.content) && m.content.some((b) => b?.type === 'text' && typeof b.text === 'string' && b.text.includes(GUIDE_SHORT)))

// How much of the first answer stands for the conversation's start
const HEAD_CHARS = 200

/**
 * What stands for the start of the conversation: the first assistant message's text, its tool
 * calls' ids and its thinking's signatures, cut short; null when no answer is in it yet. The
 * engine puts a user message's reminders into user messages, never into an answer, so this stays
 * the same until the start is replaced (a compaction) or the conversation starts over.
 */
export function headOf(messages) {
  if (!Array.isArray(messages)) return null
  const first = messages.find((m) => m?.role === 'assistant')
  if (!first) return null
  const blocks = Array.isArray(first.content) ? first.content : []
  const part = (b) =>
    b?.type === 'text' ? String(b.text ?? '') : b?.type === 'tool_use' ? 'tool:' + String(b.id ?? '') : b?.type === 'thinking' ? 'th:' + String(b.signature ?? '').slice(0, 40) : ''
  return blocks.map(part).join('|').slice(0, HEAD_CHARS)
}

/**
 * The `look` state value after a look at the conversation of the session `owner`: its head now,
 * and whether a compaction waits for the board's table of contents. A compaction is a start that
 * changed while the conversation goes on (not empty); it stays waiting until the prompt that
 * takes it clears it. An empty conversation (a fresh one, after /clear) starts over.
 */
export function lookAfter(value, owner, messages) {
  const prev = value != null && typeof value === 'object' && value.owner === owner ? value : null
  if (!Array.isArray(messages) || messages.length === 0) return { owner, head: null, compacted: false }
  const head = headOf(messages)
  const replaced = prev !== null && typeof prev.head === 'string' && head !== prev.head
  return { owner, head, compacted: prev?.compacted === true || replaced }
}
