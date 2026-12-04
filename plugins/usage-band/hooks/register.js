// Shows context, 5-hour limit and weekly limit usage in the band above the prompt, and gives
// Claude the same figures through a tool of its own (mcp__usage-band__usage).
// On a narrow band the parts give way in a fixed order (fitBand): the clock first, then the
// reset countdowns, then the bars shorten, then the bars go; the labels and percentages stay.
// Every meter keeps its width (flexShrink 0), so none of them overlaps another or wraps.
//
// The context figure is this session's own. The rate-limit figures are the account's, and are
// chosen per window kind (5h, 7d, a gateway's $), each kind on its own, from three sources:
// - card: the desktop app's usage card (its ccd_session_mgmt server's get_usage), read by the
//   band or answered to the model's own call of it; what the app shows
// - measure: the rateLimits of session.measure, from an API response this session just had; they
//   lag the card by a few minutes
// - poll: the rateLimits of $.session.usage(), the session's last response however old (an idle
//   session's are stale)
// A percentage may fall within a window (the account's limit can be reset early, keeping the
// reset time or moving it), so the figures are chosen by source and time, not by which is
// higher (pick). Each kind's chosen figures are shared through $.store, so one session's 5h and
// another's 7d combine, and every session shows the same.
// With the `log` option on, each change a session makes to the shared figures is also appended
// to a daily JSON Lines file under `logDir`, so the figures can be aggregated later.

// This session's context, from $.session.usage() or session.measure; never shared
let context = null
// This session's own rate-limit figures, by source and then by kind. An entry is
// { kind, percentUsed, resetsAt?, src, measuredAt, since? }: measuredAt is $.clock.now() ms when
// the source last gave the figures (none of the sources gives a time of its own); a poll's
// unchanged figures keep the time they were first read, as they may be old. A measure's `since`
// is when it first gave these figures, which tells a response that only lags (since before a
// card's read) from one that moved (pick).
let own = { card: {}, measure: {}, poll: {} }
// When the last read of the card started, for the throttle
let cardAt = null
// The read of the card in flight, which a second caller waits on instead of reading again
let cardPending = null
// A read of the card put off by the throttle, kept so a final session.end can stop it
let cardLater = null
// The read after a /clear or /resume (session.end), kept so a later end can stop it
let switchLater = null
// The entries drawn, by kind: the chosen ones (sync)
let shown = {}
// Refreshes the countdowns; kept so a later session.start or session.end can stop it
let ticker = null
// register()'s options, defaults filled in
let config = null
// The figures last appended to the log, by kind, so figures stored again (after another
// session's older write landed last) are not logged twice
let logged = {}
// Log appends run one after another, so two in one session never read the same old file
let logQueue = Promise.resolve()
// Whether this session has shown its one toast about the log
let logWarned = false

// session.end reasons after which the session is gone; /clear, /resume and logout keep it running
const FINAL_REASONS = ['prompt_input_exit', 'other']
// session.end reasons after which the process goes on with another conversation
const SWITCH_REASONS = ['clear', 'resume']
// How long after such an end the figures are read again
const AFTER_SWITCH_MS = 1_000
const TICK_MS = 60_000
// The $.store key holding the chosen figures by kind, { v: 1, limits: { <kind>: entry } }.
// Versions up to 0.3.1 kept one whole reading under 'rateLimits'; that key is left alone, so a
// session still running an older version and a newer one do not overwrite each other.
const STORE_KEY = 'limits'
const SOURCES = ['card', 'measure', 'poll']
// Two resetsAt this close are the same window; the next window resets at least 5 hours later
const SAME_WINDOW_MS = 3_600_000
// Two resetsAt this close are the same figures: the card's carry milliseconds that may move
// between reads
const SAME_RESET_MS = 60_000
// A card entry read this recently is the app's current figure: nothing else replaces it. A
// session that reads the card reads it every TICK_MS, so this is missed only when no session
// reads the card
const CARD_FRESH_MS = 3 * TICK_MS
// A response lags the card by a few minutes: a measure that does not move past an older card
// entry is taken as that lag, until it is this much newer (the card then stopped answering, and
// the measure is the current figure, such as after an early reset the card did not see)
const MEASURE_LAG_MS = 10 * 60_000

// The desktop app's usage card, and the windows of it the band shows, by label
const CARD = { server: 'ccd_session_mgmt', tool: 'get_usage' }
// The same tool as the model calls it
const CARD_TOOL = 'mcp__ccd_session_mgmt__get_usage'
const CARD_KINDS = { '5-hour limit': 'five_hour', 'Weekly · all models': 'seven_day' }
// The card is read at most once in this many milliseconds; a read asked for sooner runs when
// they have passed
const CARD_GAP_MS = 10_000

// The tool this mod gives the model: the band's figures
const USAGE_TOOL = {
  name: 'usage',
  description: [
    'Returns the figures the usage-band plugin shows above the prompt: per rate-limit window (five_hour, seven_day, and spend_limit when present) the percent used, when it resets and how long until then, where the figures came from (src) and when they were read (measuredAt), plus this session\'s context window use in percent.',
    'The rate-limit figures are the account\'s, shared by every session on this machine; this call does not read anything new itself.',
    'src "card" means the desktop app\'s own usage card (the same as mcp__ccd_session_mgmt__get_usage); "measure" means the rate limits reported with an API response, which can lag the card by a few minutes; "poll" means the last response this session had, which may be older.',
    'A window whose reset time passed after its figures were read shows percentUsed 0 and no reset time. A window with no figures yet has percentUsed null.',
  ].join(' '),
  inputSchema: { type: 'object', properties: {} },
  isReadOnly: true,
}
const USAGE_TOOL_NAME = 'mcp__usage-band__usage'

// The kinds the band always shows, in order; any other kind follows them
const BAND_KINDS = ['five_hour', 'seven_day']
const LABELS = { five_hour: '5h', seven_day: '7d', spend_limit: '$' }

const DEFAULTS = { log: false, logDir: '~/.claude/usage-band/' }

// Usage at or above these percentages turns the meter yellow, then red
const WARNING_AT = 50
const ERROR_AT = 80

// The text bar's cells, at full length and shortened
const BAR_CELLS = { full: 10, short: 5 }
const METER_GAP = 3
// The band's last columns, which the terminal may draw over
const BAND_RESERVED_COLUMNS = 2
// The SVG bar's size in pixels, at full length and shortened
const SVG_BAR = { full: 96, short: 48, height: 10 }
// Pixels taken as one cell, to size the SVG bar in cells (an estimate: the desktop app does not
// report its font's advance)
const PX_PER_CELL = 8
const SVG_COLORS = { success: '#4caf50', warning: '#e0a526', error: '#e5534b', track: 'rgba(128,128,128,0.3)' }

// How the band may give way, widest first
const STEPS = [
  { bar: 'full', hasResets: true, hasClock: true },
  { bar: 'full', hasResets: true, hasClock: false },
  { bar: 'full', hasResets: false, hasClock: false },
  { bar: 'short', hasResets: false, hasClock: false },
  { bar: null, hasResets: false, hasClock: false },
]

export function register(on, options) {
  config = configOf(options)
  // Fires again on an enable or a worker respawn, which may keep this module's variables
  on('session.start', async ($, e, next) => {
    ticker?.cancel()
    // A refused registration must not keep the band from starting
    try {
      await $.tool.register(USAGE_TOOL)
    } catch {}
    try {
      await readUsage($)
    } catch {}
    await readCard($)
    await sync($)
    // Counts the resets down, polls this session's figures and picks up the stored ones
    ticker = $.clock.every(TICK_MS, () => void refresh($))
    $.ui.invalidate('ui.render')
    return next(e)
  })

  // The desktop app (or another client) joined the session: read the figures again
  on('session.attach', async ($, e, next) => {
    await refresh($)
    return next(e)
  })

  // A final end stops the timers. /clear and /resume end the conversation while the process goes
  // on under another: session.measure reports the new context only after the next turn, so the
  // figures are read again once the new conversation is in place (AFTER_SWITCH_MS). A compaction
  // or a fork raises no event an installed mod is sure to hear (the classic SessionStart is not
  // passed to installed mods everywhere); the ticker reads them within TICK_MS.
  on('session.end', async ($, e, next) => {
    if (FINAL_REASONS.includes(e.reason)) {
      ticker?.cancel()
      cardLater?.cancel()
      cardLater = null
      switchLater?.cancel()
      switchLater = null
    } else if (SWITCH_REASONS.includes(e.reason)) {
      switchLater?.cancel()
      switchLater = $.clock.after(AFTER_SWITCH_MS, () => {
        switchLater = null
        void refresh($)
      })
    }
    return next(e)
  })

  // Fires after each turn, and when a rate-limit window moves a whole point
  on('session.measure', async ($, e, next) => {
    context = e.context
    take('measure', e.rateLimits, await $.clock.now())
    // The response moved, so the account's usage did: the card has likely moved too
    if (e.changed?.includes('rateLimits')) await readCard($)
    await sync($)
    $.ui.invalidate('ui.render')
    return next(e)
  })

  // The model asked the app for its usage: the band takes the same answer. The call itself is
  // passed on and its result returned as is.
  on('tool.call', { tool: CARD_TOOL }, async ($, e, next) => {
    const answer = await next(e)
    await takeCardAnswer($, answer)
    return answer
  })

  // The model asked this mod for the band's figures: the shared ones, after a sync with the
  // store; the card is not read for it. Answered here, so nothing beneath runs.
  on('tool.call', { tool: USAGE_TOOL_NAME }, async ($) => {
    try {
      await sync($)
    } catch {}
    return { result: await usageText($) }
  })

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    const elements = $.ui.resolve(e)
    const now = await $.clock.now()
    const meters = [{ label: 'ctx', used: context?.percent, resetsAt: null }]
    for (const kind of shownKinds()) {
      const { used, resetsAt } = figureAt(shown[kind], now)
      meters.push({ label: LABELS[kind] ?? kind, used, resetsAt })
    }
    for (const m of meters) {
      m.percent = percentText(m.used)
      m.reset = m.resetsAt == null ? null : untilReset(m.resetsAt - now)
    }
    const stamp = stampOf(shown)
    const fit = fitBand(meters, stamp, e.surface, widthOf(e))

    const children = meters.map((m) => meter(elements, e.surface, fit, m))
    // When the oldest of the shown rate-limit figures was read, by whichever session
    if (stamp && fit.hasClock) {
      const time = elements.Text({ dimColor: true, wrap: 'truncate-end', children: [stamp] })
      children.push(elements.Box({ key: 'rate-time', flexDirection: 'row', flexShrink: 0, alignItems: 'center', children: [time] }))
    }
    const line = elements.Box({ flexDirection: 'row', flexWrap: 'nowrap', columnGap: METER_GAP, children })
    // Keep what later mods draw in the band
    const rest = await next(e)
    if (!rest) return line
    return elements.Box({ flexDirection: 'column', children: [line, rest] })
  })
}

async function readUsage($) {
  const usage = await $.session.usage()
  context = usage.context
  take('poll', usage.rateLimits, await $.clock.now())
}

// Polls this session's figures, syncs with the store and redraws; a failed read keeps the last
// figures
async function refresh($) {
  try {
    await readUsage($)
  } catch {}
  await readCard($)
  await sync($)
  $.ui.invalidate('ui.render')
}

// Reads the app's usage card into own.card, at most once per CARD_GAP_MS: a read asked for sooner
// is put off until then (one at a time), and a caller during a read waits on that read. Never
// throws; a card that does not answer with figures (no such server, as in the terminal, an
// error, or a status other than ok) leaves own.card as it was, to age.
function readCard($) {
  if (cardPending) return cardPending
  cardPending = (async () => {
    try {
      const now = await $.clock.now()
      if (cardAt != null && now - cardAt < CARD_GAP_MS) {
        cardLater ??= $.clock.after(cardAt + CARD_GAP_MS - now, () => {
          cardLater = null
          void refreshCard($)
        })
        return
      }
      cardAt = now
      const limits = await cardLimits($)
      if (limits) take('card', limits, await $.clock.now())
    } catch {}
  })().finally(() => {
    cardPending = null
  })
  return cardPending
}

// The read the throttle put off: reads the card, syncs and redraws
async function refreshCard($) {
  await readCard($)
  await sync($)
  $.ui.invalidate('ui.render')
}

// The model called the card's tool itself: takes what it answered as a read of the card, so the
// band shows the figures Claude reports. Silent on anything it cannot use.
async function takeCardAnswer($, answer) {
  try {
    if (!answer || answer.isError || answer.deny != null) return
    const text = typeof answer.text === 'string' ? answer.text : firstText(answer.result?.content ?? answer.result)
    const limits = cardLimitsOf(text)
    if (!limits) return
    const now = await $.clock.now()
    cardAt = now
    take('card', limits, now)
    await sync($)
    $.ui.invalidate('ui.render')
  } catch {}
}

// The card's 5h and weekly windows as rate limits, read with $.mcp.call; null when the card
// cannot be read or has neither window
async function cardLimits($) {
  let result
  try {
    result = await $.mcp.call(CARD.server, CARD.tool, {})
  } catch {
    return null
  }
  if (!result || result.isError) return null
  return cardLimitsOf(firstText(result.content))
}

// The text of the first text block among MCP content blocks; undefined when there is none
function firstText(blocks) {
  if (!Array.isArray(blocks)) return undefined
  return blocks.find((b) => b?.type === 'text' && typeof b.text === 'string')?.text
}

// The card's 5h and weekly windows from get_usage's text, percentUsed and resetsAt as given; null
// when the text is not the card's JSON, its status is not ok, or it has neither window
function cardLimitsOf(text) {
  if (typeof text !== 'string') return null
  let data
  try {
    data = JSON.parse(text)
  } catch {
    return null
  }
  const plan = data?.plan
  if (plan?.status !== 'ok' || !Array.isArray(plan.windows)) return null
  const limits = []
  for (const w of plan.windows) {
    const kind = Object.hasOwn(CARD_KINDS, w?.label) ? CARD_KINDS[w.label] : null
    if (!kind || typeof w.percentUsed !== 'number' || limits.some((l) => l.kind === kind)) continue
    const limit = { kind, percentUsed: w.percentUsed }
    if (typeof w.resetsAt === 'string') limit.resetsAt = w.resetsAt
    limits.push(limit)
  }
  return limits.length > 0 ? limits : null
}

// Takes the windows a source gave into own[src], one entry per kind, read at `now`. A kind the
// source left out keeps its last entry. A poll's unchanged figures keep their first time.
function take(src, limits, now) {
  if (!Array.isArray(limits)) return
  for (const limit of limits) {
    const entry = entryOf(limit, src, now)
    if (!entry) continue
    const prev = own[src][entry.kind]
    const same = prev != null && sameFigure(prev, entry)
    if (src === 'poll' && same) continue
    if (src === 'measure') entry.since = same ? (prev.since ?? prev.measuredAt) : now
    own[src][entry.kind] = entry
  }
}

// A window as an entry, or null when it is not one: a stored value is checked the same way
function entryOf(limit, src, measuredAt, since) {
  if (!limit || typeof limit.kind !== 'string' || limit.kind === '' || typeof limit.percentUsed !== 'number' || !Number.isFinite(limit.percentUsed)) return null
  if (limit.resetsAt != null && (typeof limit.resetsAt !== 'string' || Number.isNaN(Date.parse(limit.resetsAt)))) return null
  if (!SOURCES.includes(src) || typeof measuredAt !== 'number' || !Number.isFinite(measuredAt)) return null
  const entry = { kind: limit.kind, percentUsed: limit.percentUsed }
  if (limit.resetsAt != null) entry.resetsAt = limit.resetsAt
  entry.src = src
  entry.measuredAt = measuredAt
  if (src === 'measure' && typeof since === 'number' && Number.isFinite(since) && since <= measuredAt) entry.since = since
  return entry
}

// Whether two entries say the same: the same percentage, and resets within SAME_RESET_MS of each
// other (or neither has one)
function sameFigure(a, b) {
  if (a.percentUsed !== b.percentUsed) return false
  if (a.resetsAt == null || b.resetsAt == null) return a.resetsAt == null && b.resetsAt == null
  return Math.abs(Date.parse(a.resetsAt) - Date.parse(b.resetsAt)) < SAME_RESET_MS
}

// Whether two entries are the same in every field, the time and the source included
function sameEntry(a, b) {
  if (!a || !b) return !a && !b
  return a.percentUsed === b.percentUsed && (a.resetsAt ?? null) === (b.resetsAt ?? null) && a.src === b.src && a.measuredAt === b.measuredAt && a.since === b.since
}

// The stored entries by kind; {} for a value that is not the store's shape (unset, or written by
// something else). An entry that is not one is left out.
function storedEntries(value) {
  const entries = {}
  const limits = value?.v === 1 ? value.limits : null
  if (!limits || typeof limits !== 'object' || Array.isArray(limits)) return entries
  for (const [kind, raw] of Object.entries(limits)) {
    const entry = raw && raw.kind === kind ? entryOf(raw, raw.src, raw.measuredAt, raw.since) : null
    if (entry) entries[kind] = entry
  }
  return entries
}

// Chooses each kind's figures from the stored ones and this session's own (pick), publishes
// them when they differ from the stored ones, and shows them. Read, compare, write: two sessions
// syncing at once may both write, and the later write wins even if it is the older choice. That
// loses at most a moment's difference: the session holding the newer figures writes them again on
// its next sync (within a minute). A store that cannot be read is not written.
async function sync($) {
  const now = await $.clock.now()
  let stored = {}
  let readable = true
  try {
    stored = storedEntries(await $.store.get(STORE_KEY))
  } catch {
    readable = false
  }
  const chosen = {}
  for (const kind of kindsOf(stored, own.card, own.measure, own.poll)) {
    const candidates = [stored[kind], own.card[kind], own.measure[kind], own.poll[kind]]
    chosen[kind] = candidates.reduce((x, c) => pick(x, c, now), null)
  }
  const kinds = Object.keys(chosen)
  if (readable && kinds.some((k) => !sameEntry(chosen[k], stored[k]))) {
    try {
      await $.store.set(STORE_KEY, { v: 1, limits: chosen })
    } catch {}
    // A line when this session moved the shared figures to ones it has not logged yet
    if (config.log && moved(stored, chosen) && moved(logged, chosen)) {
      const figures = chosen
      logged = figures
      logQueue = logQueue.then(() => appendLog($, figures))
      await logQueue
    }
  }
  shown = chosen
}

// Every kind among the given entry maps, the band's own kinds first
function kindsOf(...maps) {
  const kinds = new Set()
  for (const map of maps) for (const kind of Object.keys(map)) kinds.add(kind)
  return [...kinds].sort((a, b) => rank(a) - rank(b))
}

function rank(kind) {
  const i = BAND_KINDS.indexOf(kind)
  return i < 0 ? BAND_KINDS.length : i
}

// Whether some kind's figures in `to` are not in `from` or say otherwise
function moved(from, to) {
  return Object.values(to).some((e) => !from[e.kind] || !sameFigure(from[e.kind], e))
}

// Which of two entries of a kind to show: x the one chosen so far, c the next candidate. A
// window whose reset passed loses to one that has not.
function pick(x, c, now) {
  if (!x) return c ?? null
  if (!c) return x
  const xGone = isPast(x, now)
  const cGone = isPast(c, now)
  if (xGone !== cGone) return xGone ? c : x
  if (xGone) return c.measuredAt > x.measuredAt ? c : x
  return beats(c, x, now) ? c : x
}

// Whether candidate c replaces x, both windows still running. By source, then by time; the
// percentage decides only where a source may lag (the lag guards below):
// - a card read within CARD_FRESH_MS is the app's current figure and is not replaced but by a
//   newer card; a card wins over anything older, whatever its percentage
// - a measure wins over an older measure whatever its percentage, and over any poll; over an
//   older card only when its figures moved after the card was read and are not behind it (a
//   response lags the card: one still giving what it gave before the card's read, such as the
//   old percentage just after an early reset, is that lag), or once it is MEASURE_LAG_MS newer
// - a poll may be any age however late it was read, so it is used only where there is nothing
//   else, or over an older poll it is not behind
function beats(c, x, now) {
  if (c.src === 'card' && x.src === 'card') return c.measuredAt >= x.measuredAt
  if (x.src === 'card' && now - x.measuredAt <= CARD_FRESH_MS) return false
  if (c.src === 'poll') return x.src === 'poll' && c.measuredAt > x.measuredAt && !isBehind(c, x)
  if (x.src === 'poll') return true
  if (c.src === 'card' && now - c.measuredAt <= CARD_FRESH_MS) return true
  // A tie between two of one source goes to the candidate: this session's own read is taken
  // after the stored one
  if (c.src === x.src && c.measuredAt === x.measuredAt) return true
  if (c.measuredAt <= x.measuredAt) return false
  if (c.src === 'measure' && x.src === 'card') {
    const movedSince = (c.since ?? c.measuredAt) > x.measuredAt
    return (movedSince && !isBehind(c, x)) || c.measuredAt - x.measuredAt > MEASURE_LAG_MS
  }
  return true
}

// Whether a's window resets before b's, or is the same window used less
function isBehind(a, b) {
  if (a.resetsAt == null || b.resetsAt == null) return false
  const gap = Date.parse(b.resetsAt) - Date.parse(a.resetsAt)
  if (gap > SAME_WINDOW_MS) return true
  return Math.abs(gap) <= SAME_WINDOW_MS && a.percentUsed < b.percentUsed
}

function isPast(entry, now) {
  return entry.resetsAt != null && Date.parse(entry.resetsAt) <= now
}

// The kinds the band shows: 5h and 7d always, then any other kind with figures
function shownKinds() {
  return [...BAND_KINDS, ...Object.keys(shown).filter((k) => !BAND_KINDS.includes(k))]
}

// What an entry shows at `now`: its percentage and reset time (ms), or 0 and none once the reset
// passed; nothing for no entry
function figureAt(entry, now) {
  if (!entry) return { used: undefined, resetsAt: null }
  if (isPast(entry, now)) return { used: 0, resetsAt: null, isReset: true }
  return { used: entry.percentUsed, resetsAt: entry.resetsAt == null ? null : Date.parse(entry.resetsAt) }
}

// The band's clock: when the oldest of the shown figures was read, so it tells how current all of
// them are; null with no figures
function stampOf(entries) {
  const times = Object.values(entries).map((e) => e.measuredAt)
  return times.length > 0 ? clockText(Math.min(...times)) : null
}

// The usage tool's answer: the band's figures as JSON
async function usageText($) {
  const now = await $.clock.now()
  const limits = {}
  for (const kind of shownKinds()) {
    const entry = shown[kind]
    const { used, resetsAt, isReset } = figureAt(entry, now)
    limits[kind] = {
      percentUsed: used ?? null,
      resetsAt: resetsAt == null ? null : entry.resetsAt,
      resetsIn: resetsAt == null ? null : untilReset(resetsAt - now),
      src: entry?.src ?? null,
      measuredAt: entry ? new Date(entry.measuredAt).toISOString() : null,
      ...(isReset ? { resetAfterMeasured: true } : {}),
    }
  }
  const percent = context?.percent
  return JSON.stringify({ now: new Date(now).toISOString(), limits, context: { percentUsed: typeof percent === 'number' ? percent : null } }, null, 2)
}

// register()'s options; a value of the wrong type keeps the default
function configOf(options) {
  const logDir = options?.logDir
  return {
    log: typeof options?.log === 'boolean' ? options.log : DEFAULTS.log,
    logDir: typeof logDir === 'string' && logDir.trim() !== '' ? logDir.trim() : DEFAULTS.logDir,
  }
}

// Appends one line for `figures` (entries by kind) to the day's file. $.fs has no append, so the
// day's file is read whole and written back. Never throws: a failure shows one toast per session
// at most. Two sessions appending at the same moment could lose a line; only the session moving
// the shared figures writes, so that takes two changes within one read and write.
async function appendLog($, figures) {
  try {
    const now = await $.clock.now()
    const dir = await logDirPath($)
    if (dir == null) {
      warnLog($, 'usage-band: ホームフォルダが分からないため、使用率の記録を書けません。usage-band の設定「記録の置き場」（logDir）にフォルダを指定してください')
      return
    }
    const path = dir + '/' + logFileName(now)
    let text = ''
    // A file that exists but cannot be read is left alone rather than overwritten
    if (await $.fs.exists(path)) text = await $.fs.read(path)
    if (text !== '' && !text.endsWith('\n')) text += '\n'
    await $.fs.write(path, text + logLine(figures, now) + '\n')
  } catch (error) {
    warnLog($, 'usage-band: 使用率の記録を書けませんでした（' + String(error?.message ?? error) + '）')
  }
}

function warnLog($, text) {
  if (logWarned) return
  logWarned = true
  $.ui.toast(text)
}

// logDir as an absolute path with forward slashes and no trailing slash; a leading `~` is the
// home folder (USERPROFILE on Windows, else HOME). null when `~` is used and neither is set.
async function logDirPath($) {
  let dir = config.logDir.replace(/\\/g, '/')
  if (dir === '~' || dir.startsWith('~/')) {
    const home = (await $.env.get('USERPROFILE')) || (await $.env.get('HOME'))
    if (!home) return null
    dir = home.replace(/\\/g, '/').replace(/\/+$/, '') + dir.slice(1)
  }
  return dir.length > 1 ? dir.replace(/\/+$/, '') : dir
}

// usage-YYYYMMDD.jsonl, by the local date
function logFileName(ms) {
  const d = new Date(ms)
  const pad = (n) => String(n).padStart(2, '0')
  return 'usage-' + d.getFullYear() + pad(d.getMonth() + 1) + pad(d.getDate()) + '.jsonl'
}

// One JSON object: ts (when written), src (where the figures came from: 'card', 'measure' or
// 'poll'; 'mixed' when the kinds came from different sources, each kind then carrying its own
// src) and, per window kind, the raw percentage and reset time
function logLine(figures, now) {
  const entries = Object.values(figures)
  const srcs = [...new Set(entries.map((e) => e.src))]
  const mixed = srcs.length > 1
  const line = { ts: new Date(now).toISOString(), src: mixed ? 'mixed' : srcs[0] }
  for (const e of entries) {
    line[e.kind] = { used: e.percentUsed, resets_at: e.resetsAt ?? null, ...(mixed ? { src: e.src } : {}) }
  }
  return JSON.stringify(line)
}

function statusOf(used) {
  if (used >= ERROR_AT) return 'error'
  if (used >= WARNING_AT) return 'warning'
  return 'success'
}

function percentText(used) {
  return typeof used === 'number' ? Math.round(used) + '%' : '—'
}

// The cells across the band: the site's own width, else what the surface measured; null when
// neither is known
function widthOf(e) {
  const n = e.props?.bodyColumns
  if (typeof n === 'number' && n > 0) return n
  const v = e.viewport?.columns
  return typeof v === 'number' && v > 0 ? v : null
}

// Character cells a text takes: two for a wide (CJK, full-width) character, one otherwise
function cells(text) {
  let n = 0
  for (const ch of String(text)) {
    const c = ch.codePointAt(0)
    n += c >= 0x1100 && (c <= 0x115f || (c >= 0x2e80 && c <= 0xa4cf) || (c >= 0xac00 && c <= 0xd7a3) || (c >= 0xf900 && c <= 0xfaff) || (c >= 0xfe30 && c <= 0xfe4f) || (c >= 0xff00 && c <= 0xff60) || (c >= 0xffe0 && c <= 0xffe6)) ? 2 : 1
  }
  return n
}

// The cells a bar takes at a length ('full', 'short')
function barCells(surface, length) {
  return surface === 'desktop' ? Math.ceil(SVG_BAR[length] / PX_PER_CELL) : BAR_CELLS[length]
}

// The first step of STEPS whose parts fit on one line in `columns`: everything when the width
// is unknown, the narrowest step when nothing fits
function fitBand(meters, stamp, surface, columns) {
  if (columns == null) return STEPS[0]
  const room = columns - BAND_RESERVED_COLUMNS
  for (const step of STEPS) {
    let width = METER_GAP * (meters.length - 1)
    for (const m of meters) {
      width += cells(m.label) + 1 + cells(m.percent)
      if (step.bar) width += 1 + barCells(surface, step.bar)
      if (step.hasResets && m.reset) width += 1 + cells(m.reset)
    }
    if (step.hasClock && stamp) width += METER_GAP + cells(stamp)
    if (width <= room) return step
  }
  return STEPS[STEPS.length - 1]
}

// Local time as HH:MM
function clockText(ms) {
  const d = new Date(ms)
  return String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0')
}

// One meter: the label, the bar as `fit` says, and the percentage with its countdown when `fit`
// keeps it. The Box does not shrink, so its parts never wrap or slide under the next meter.
function meter({ Box, Text, Svg }, surface, fit, { label, used, percent, reset }) {
  const known = typeof used === 'number'
  const status = known ? statusOf(used) : null
  const value = fit.hasResets && reset ? percent + ' ' + reset : percent
  const children = [Text({ wrap: 'truncate-end', children: [label] })]
  if (fit.bar && surface === 'desktop') {
    const width = SVG_BAR[fit.bar]
    children.push(
      Svg({
        source: svgBar(known ? used : 0, status, width),
        alt: label + ' ' + percent + (reset ? ' ' + reset : ''),
        width,
        height: SVG_BAR.height,
      }),
    )
  } else if (fit.bar) {
    children.push(textBar(Text, known ? used : 0, status, BAR_CELLS[fit.bar]))
  }
  children.push(Text({ wrap: 'truncate-end', ...(known ? { color: status } : { dimColor: true }), children: [value] }))
  return Box({ key: 'meter-' + label, flexDirection: 'row', flexShrink: 0, columnGap: 1, alignItems: 'center', children })
}

// Used cells in the status color, the rest dim, nested in one Text so they stay on one line
function textBar(Text, used, status, total) {
  const filled = Math.round((clamp(used) / 100) * total)
  return Text({
    wrap: 'truncate-end',
    children: [
      Text({ ...(status ? { color: status } : { dimColor: true }), children: ['█'.repeat(filled)] }),
      Text({ dimColor: true, children: ['░'.repeat(total - filled)] }),
    ],
  })
}

function svgBar(used, status, width) {
  const { height } = SVG_BAR
  const fill = Math.round((clamp(used) / 100) * width)
  return [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">`,
    `<clipPath id="c"><rect width="${width}" height="${height}" rx="${height / 2}"/></clipPath>`,
    `<g clip-path="url(#c)">`,
    `<rect width="${width}" height="${height}" fill="${SVG_COLORS.track}"/>`,
    fill > 0 ? `<rect width="${fill}" height="${height}" fill="${SVG_COLORS[status ?? 'success']}"/>` : '',
    '</g></svg>',
  ].join('')
}

function clamp(percent) {
  return Math.min(Math.max(percent, 0), 100)
}

function untilReset(ms) {
  const minutes = Math.max(0, Math.ceil(ms / 60_000))
  const days = Math.floor(minutes / 1440)
  const hours = Math.floor((minutes % 1440) / 60)
  if (days > 0) return days + 'd' + hours + 'h'
  if (hours > 0) return hours + 'h' + (minutes % 60) + 'm'
  return (minutes % 60) + 'm'
}
