// Reading a thread's requests back from its transcript, which records every response with its
// message id and the exact 5m / 1h split of its cache writes. The live tally (turn.step) is a
// provisional figure until then.
//
// A subagent is read back when its run ends (turn.complete with its agentId). The main thread is
// read back at the end of each main turn (turn.complete) and before [書き出す]. No event an
// installed mod is sure to hear carries the transcripts' paths (the classic hooks that did are not
// passed to installed mods everywhere), so they are found where Claude Code keeps them: the main
// transcript is `<sessionId>.jsonl` in a folder of `<config>/projects/` named after the session's
// first working directory (ledger.js projectFolderOf), and a subagent's is
// `<sessionId>/subagents/agent-<agentId>.jsonl` beside it (subagentTranscriptOf). `<config>` is
// CLAUDE_CONFIG_DIR, else `.claude` in the home folder. The main path found is kept in $.state
// `transcriptPath`. Where it is not found, the file is over MAX_TRANSCRIPT_BYTES or it cannot be
// read, the live values stay and $.state `mainSource` says why.

import { parseThread } from './aggregate.js'
import { MAX_TRANSCRIPT_BYTES, parseJsonl, replaceThread, mergeMain, transcriptRequests, projectFolderOf, subagentTranscriptOf, joinPath } from './ledger.js'
import { update } from 'claude-code'

// The state this file reads and writes (declared in types/index.d.ts)
const REQUESTS = { plugin: 'usage-ledger', key: 'requests' }
const THREADS = { plugin: 'usage-ledger', key: 'threads' }
const TRANSCRIPT = { plugin: 'usage-ledger', key: 'transcriptPath' }
const MAIN_SOURCE = { plugin: 'usage-ledger', key: 'mainSource' }

// A transcript's requests for `thread`, or why there are none: { requests } | { reason }
async function readTranscript($, path, thread) {
  if (typeof path !== 'string' || path === '') return { reason: 'noPath' }
  try {
    const stat = await $.fs.stat(path)
    if (typeof stat?.size === 'number' && stat.size > MAX_TRANSCRIPT_BYTES) return { reason: 'tooLarge' }
  } catch {
    return { reason: 'unreadable' }
  }
  let text
  try {
    text = await $.fs.read(path)
  } catch {
    return { reason: 'unreadable' }
  }
  return { requests: transcriptRequests(parseThread(parseJsonl(text)).requests, thread) }
}

// Session ids whose project folders were all looked through in this load, so a transcript that
// is nowhere (a session that keeps none) is not looked for in every folder at each turn's end
const scanned = new Set()

// `<config>/projects`, or null when neither CLAUDE_CONFIG_DIR nor a home folder is set
async function projectsDir($) {
  const config = await $.env.get('CLAUDE_CONFIG_DIR')
  if (config) return joinPath(config, 'projects')
  const home = (await $.env.get('USERPROFILE')) || (await $.env.get('HOME'))
  return home ? joinPath(home, '.claude', 'projects') : null
}

/**
 * The main transcript's path, kept in $.state `transcriptPath` once found: the kept one while it
 * is this session's and is there; else `<sessionId>.jsonl` in the folder named after the session
 * root or the working directory; else (with `scan`, once per session id in a load) in any project
 * folder (a long path's folder name is shortened, and the session may have moved). Not found, the
 * root's folder is kept as where it will be (a new session writes it with its first turn), so the
 * pane says the read-back waits for a turn's end. Returns the path, or null when no folder is known.
 */
export async function findMainTranscript($, { scan = false } = {}) {
  const sid = await $.session.id()
  const file = sid + '.jsonl'
  const { value: kept } = await $.state.get(TRANSCRIPT)
  const isOwn = typeof kept === 'string' && kept.split(/[\\/]/).at(-1) === file
  if (isOwn && (await $.fs.exists(kept))) return kept
  const dir = await projectsDir($)
  if (dir === null) return isOwn ? kept : null
  const folders = []
  for (const where of [await $.session.root(), await $.session.cwd()]) {
    const name = typeof where === 'string' && where !== '' ? projectFolderOf(where) : ''
    if (name !== '' && !folders.includes(name)) folders.push(name)
  }
  const keep = async (path) => {
    if (kept !== path) await $.state.set(TRANSCRIPT, path)
    return path
  }
  for (const name of folders) {
    const path = joinPath(dir, name, file)
    if (await $.fs.exists(path)) return keep(path)
  }
  if (scan && !scanned.has(sid)) {
    scanned.add(sid)
    let entries = []
    try {
      entries = await $.fs.list(dir)
    } catch {}
    for (const entry of Array.isArray(entries) ? entries : []) {
      if (entry?.kind !== 'dir' || folders.includes(entry.name)) continue
      const path = joinPath(dir, entry.name, file)
      if (await $.fs.exists(path)) return keep(path)
    }
  }
  if (isOwn) return kept
  return folders.length > 0 ? keep(joinPath(dir, folders[0], file)) : null
}

/** A subagent's transcript path, beside the main one; null while the main one is not known. */
export async function findSubagentTranscript($, agentId) {
  const main = await findMainTranscript($)
  return typeof main === 'string' ? subagentTranscriptOf(main, agentId) : null
}

/** A finished subagent: its live requests replaced by its transcript's (left when unreadable). */
export async function backfillSubagent($, agentId, path) {
  const got = await readTranscript($, path, agentId)
  if (!got.requests || got.requests.length === 0) return false
  await update($, REQUESTS, (list) => replaceThread(list, agentId, got.requests))
  await update($, THREADS, (threads) => ({ ...(threads ?? {}), [agentId]: { ...(threads ?? {})[agentId], isBackfilled: true } }))
  return true
}

/**
 * The main thread: its requests replaced by its transcript's, the live ones it does not have
 * yet kept (ledger.js mergeMain). `mainSource` records when it last worked, or why not.
 * Returns whether it was read back.
 */
export async function backfillMain($) {
  let path = null
  try {
    path = await findMainTranscript($, { scan: true })
  } catch {}
  const got = await readTranscript($, path, 'main')
  const { value: prev } = await $.state.get(MAIN_SOURCE)
  if (got.requests && got.requests.length > 0) {
    await update($, REQUESTS, (list) => mergeMain(list, got.requests))
    await $.state.set(MAIN_SOURCE, { backfilledAt: await $.clock.now(), requests: got.requests.length, reason: null })
    return true
  }
  const reason = got.reason ?? 'empty'
  // Written only when it changes, so a failed read does not redraw the pane each time; with no
  // path there is nothing to record (mainSourceOf tells that from the missing path)
  if (reason !== 'noPath' && prev?.reason !== reason) {
    await $.state.set(MAIN_SOURCE, { backfilledAt: prev?.backfilledAt ?? null, requests: prev?.requests ?? 0, reason })
  }
  return false
}
