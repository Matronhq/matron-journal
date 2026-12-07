// Marked unread conversations: the user's own view flag, synced to
// every app like archive. Pure reads and writes over convo_unread_marks;
// src/unread-marks-http.js owns auth, validation and the live frame.
// A client read marker clears the flag; a bridge read marker does not.
export const UNREAD_MARK_BATCH_MAX = 500
const changeOf = (r) => ({ convo_id: r.convo_id, marked_unread: r.marked_at != null })

// Every change at or after `since` (ms), clears included, or — with
// no `since` — every conversation marked unread now. `at` is the value
// to pass as `since` next time; the boundary millisecond comes again.
export function unreadMarkChanges(db, userId, since = null) {
  const rows = since == null
    ? db.prepare('SELECT * FROM convo_unread_marks WHERE user_id=? AND marked_at IS NOT NULL ORDER BY updated_at').all(userId)
    : db.prepare('SELECT * FROM convo_unread_marks WHERE user_id=? AND updated_at>=? ORDER BY updated_at').all(userId, since)
  const at = rows.reduce((m, r) => Math.max(m, r.updated_at), since ?? 0)
  return { changes: rows.map(changeOf), at }
}

// Mark or unmark a batch of the user's own conversations. Ids the user
// does not own and conversations already in the asked state are skipped.
export function setMarkedUnread(db, userId, convoIds, marked, { now = Date.now() } = {}) {
  return db.transaction(() => {
    const owned = db.prepare('SELECT 1 FROM conversations WHERE id=? AND owner_user_id=?')
    const current = db.prepare('SELECT marked_at FROM convo_unread_marks WHERE user_id=? AND convo_id=?')
    const mark = db.prepare(`INSERT INTO convo_unread_marks(user_id, convo_id, marked_at, updated_at)
      VALUES(?,?,?,?)
      ON CONFLICT(user_id, convo_id) DO UPDATE SET marked_at=excluded.marked_at, updated_at=excluded.updated_at`)
    const clear = db.prepare('UPDATE convo_unread_marks SET marked_at=NULL, updated_at=? WHERE user_id=? AND convo_id=?')
    const changes = []
    for (const id of new Set(convoIds)) {
      if (!owned.get(id, userId)) continue
      const isMarked = current.get(userId, id)?.marked_at != null
      if (marked === isMarked) continue
      if (marked) mark.run(userId, id, now, now)
      else clear.run(now, userId, id)
      changes.push({ convo_id: id, marked_unread: marked })
    }
    return changes
  })()
}

// Called after a client's read_marker. Returns the change, or null when
// it was not marked. One primary-key lookup for the common case.
export function clearOnRead(db, userId, convoId, now) {
  const r = db.prepare('UPDATE convo_unread_marks SET marked_at=NULL, updated_at=? WHERE user_id=? AND convo_id=? AND marked_at IS NOT NULL')
    .run(now, userId, convoId)
  return r.changes ? { convo_id: convoId, marked_unread: false } : null
}

// `at` is the change time, the app's next `since`.
export function sendUnreadMarkFrame(hub, userId, changes, at) {
  if (!changes?.length) return
  try { hub.sendToClients(userId, { kind: 'unread_marks', changes, at }) } catch (err) { console.error('unread marks: live frame failed (saved)', err) }
}
