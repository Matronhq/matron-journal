// Durable spawn requests (spec: 2026-08-09 agent-spawned sessions). A row is
// the journal-brokered ask "may this agent start a session on that box" —
// parked across human latency, which the stateless RPC relay deliberately
// cannot do. State machine: awaiting_user → approved → started|failed,
// awaiting_user → denied|expired. The CHECK in db.js lists every state this
// file writes — the convo_agents lesson, where an unlisted value made an
// upsert fail silently.

import { randomUUID } from 'node:crypto'
import { upsertConversation, append, appendAndBroadcast, broadcastAppended, fanRetitled, CONVO_ID_MAX_CHARS } from './journal.js'
import { recordJoined, recordOwnerConvo, participantIds, participantConvoIds } from './participants.js'
import { sanitizePeerText, PEER_NAME_CAP } from './peer-text.js'
import { isPrivateDevice } from './db.js'
import { sessionShortFromTitle, sideTag, roomTitle } from './room-title.js'
import { closeSpawnConsentItem, reopenSpawnConsentItem, prepareReopenedSpawnItem, publishReopenedSpawnItem } from './consent-items.js'
import { getMission, joinMission, CONVOS_MAX } from './missions.js'
import { topLevelActiveCount } from './mission-links.js'
import { MISSION_EVENT_TYPE, missionMarkerPayload } from './missions-marker.js'
import { markerTitleAllowed, privateOwnedConvo } from './privacy.js'
import { predictSpawnRun, startReplyFallback } from './spawn-model.js'
import { recordSpawnStart } from './cause-hops.js'
import { storedApproval, approvalColumn, consentStepUp } from './consent-subject.js'
import { isPanicLocked } from './panic.js'
import { getCoordinatorConvoId } from './coordinator.js'
import { managedDispatchGate, markProjectContinuation } from './project-continuation.js'
import { MANAGED_LAUNCH_CLAIM, managedStartFeature, matchingLaunchGrant, notifyProjectLaunchChange } from './project-launch-approval.js'
import { pinHintBeforeAppend, sendPinsFrame } from './pins.js'
import { sendArchiveFrame } from './archive.js'
import { deviceState } from './consent.js'
import { wakeIfOffline } from './wake.js'

// `model` is the optional Claude model the child session should run — an
// alias ('opus') or a full model id, defaulted to '' like topic so a caller
// that never mentions one writes the same falsy value rows predating the
// column carry (NULL). approveSpawn's relay is a falsy test, so the two are
// interchangeable there and nowhere has to distinguish them.
//
// `link` is whether approval also opens a chat room between the parent and
// the child (spec: 2026-09-17 spawn rooms opt-in). Off by default: a spawn
// is normally a clean break, and the parent can open a room later with an
// ordinary agent_chat_start if it turns out to need one. Stored 0/1 (SQLite
// has no boolean); read back with a truthiness test like model.
//
// `agent` is 'claude' | 'codex' when the requester named one, else NULL:
// the target bridge then starts its own box default.
// `causes`: the asking turn's causes, already normalised at the ws boundary
// (src/ask-causes.js) — stored as JSON, NULL when the ask carried none.
export function createSpawnRequest(db, { id, userId, fromDeviceId, fromConvoId, targetDeviceId, workdir, task, topic = '', model = '', effort = '', agent = null, link = false, missionNum = null, missionInherited = false, causes = null, managedMissionId = null, dispatchAttempt = null, now = Date.now() }) {
  db.prepare(`
    INSERT INTO agent_spawn_requests(id, user_id, from_device_id, from_convo_id, target_device_id,
      workdir, task, topic, model, effort, agent, link, mission_num, mission_inherited, causes, managed_mission_id, dispatch_attempt, room_id, state, created_at)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,'awaiting_user',?)
  `).run(id, userId, fromDeviceId, fromConvoId, targetDeviceId, workdir, task, topic, model, effort, agent, link ? 1 : 0, missionNum, missionInherited && missionNum ? 1 : 0, causes ? JSON.stringify(causes) : null, managedMissionId, dispatchAttempt, managedMissionId && link ? randomUUID() : null, now)
  return { id }
}

// A spawn that names no mission inherits the parent conversation's CURRENT
// one, the way a sub-chat does (journal.js inheritableMission) — or null.
// The child is a top-level conversation on another box, not a sub-chat, so
// it gets no parent_convo_id; the mission rides the row as mission_num and
// joins exactly like a named one (joinSpawnMission, how 'spawned'). The
// gates are inheritance's, plus the cap a top-level conversation counts
// toward:
//
//   1. a private-owned parent never hands its mission to an ordinary box;
//   2. the mission must be visible to BOTH ends, the sieve a named
//      mission_num goes through (unfiltered only when both are private);
//   3. it must be open;
//   4. it must have room under CONVOS_MAX — joinSpawnMission would refuse
//      a full mission at start anyway, and the card must not promise it.
//
// Failing a gate is never an error: the child simply starts unattached.
export function inheritedSpawnMission(db, { userId, fromConvoId, fromDeviceId, targetDeviceId }) {
  const missionId = db.prepare('SELECT mission_id FROM conversations WHERE id=? AND owner_user_id=?')
    .get(fromConvoId, userId)?.mission_id ?? null
  if (!missionId) return null
  const targetPrivate = isPrivateDevice(db, targetDeviceId)
  if (!targetPrivate && privateOwnedConvo(db, fromConvoId)) return null
  const excludePrivateOwned = !isPrivateDevice(db, fromDeviceId) || !targetPrivate
  const mission = getMission(db, userId, missionId, { excludePrivateOwned })
  if (!mission || mission.state !== 'open') return null
  if (topLevelActiveCount(db, mission.id) >= CONVOS_MAX) return null
  return mission
}

export function getSpawn(db, id) {
  return db.prepare('SELECT * FROM agent_spawn_requests WHERE id=?').get(id)
}

export function getManagedSpawn(db, userId, missionId, attempt) {
  return db.prepare(`SELECT * FROM agent_spawn_requests
    WHERE user_id=? AND managed_mission_id=? AND dispatch_attempt=?`).get(userId, missionId, attempt)
}

// Check both when the user answers and after a sleeping target reconnects.
// The Coordinator, target visibility, task gates, and assignment may change
// while an ask is parked. Only this ask can be ignored in the assignment check.
function managedSpawnDispatch(db, row, childConvoId = null) {
  if (!row?.managed_mission_id) return { ok: true }
  const coordinator = db.prepare(`SELECT agent_device_id FROM conversations WHERE id=? AND owner_user_id=? AND parent_convo_id IS NULL`)
    .get(row.from_convo_id, row.user_id)
  if (getCoordinatorConvoId(db, row.user_id) !== row.from_convo_id || coordinator?.agent_device_id !== row.from_device_id) {
    return { error: 'coordinator_changed' }
  }
  const target = db.prepare("SELECT 1 FROM devices WHERE id=? AND user_id=? AND kind='agent'").get(row.target_device_id, row.user_id)
  const fromPrivate = isPrivateDevice(db, row.from_device_id)
  const targetPrivate = isPrivateDevice(db, row.target_device_id)
  if (!target || (targetPrivate && !fromPrivate)) return { error: 'target_unavailable' }
  const mission = getMission(db, row.user_id, row.managed_mission_id, {
    excludePrivateOwned: !fromPrivate || !targetPrivate,
  })
  if (!mission) return { error: 'no_mission' }
  if (mission.state !== 'open') return { error: 'mission_closed' }
  const gate = managedDispatchGate(db, row.user_id, mission.id, { ignoreSpawnId: row.id, ignoreWorkerConvoId: childConvoId })
  if (!gate) return { error: 'no_mission' }
  if (gate.state === 'closed') return { error: 'project_closed' }
  if (gate.state === 'assigned') return { error: 'already_assigned' }
  return gate
}

export function managedSpawnCanStart(db, row, childConvoId = null) {
  return managedSpawnDispatch(db, row, childConvoId).ok === true
}

function attachedManagedWorker(db, row, childConvoId) {
  return db.prepare(`SELECT 1 FROM mission_conversations mc JOIN conversations c ON c.id=mc.convo_id
    WHERE mc.user_id=? AND mc.mission_id=? AND mc.convo_id=? AND mc.ended_at IS NULL
    AND c.owner_user_id=mc.user_id AND c.agent_device_id=? AND c.parent_convo_id IS NULL`)
    .get(row.user_id, row.managed_mission_id, childConvoId, row.target_device_id)
}

export function prepareManagedSpawn(db, { userId, deviceId, missionId, convoId, spawnId, claimToken = null, excludePrivateOwned }) {
  return db.transaction(() => {
    const row = getSpawn(db, spawnId)
    if (!row || row.user_id !== userId || row.target_device_id !== deviceId || row.managed_mission_id !== missionId) throw new Error('no_mission')
    const child = db.prepare('SELECT 1 FROM conversations WHERE id=? AND owner_user_id=? AND agent_device_id=? AND parent_convo_id IS NULL')
      .get(convoId, userId, deviceId)
    if (!child) throw new Error('no_convo')
    if (row.state !== 'approved' || row.claim_token !== claimToken || isPanicLocked(db, userId)) throw new Error('continuation_blocked')
    if (row.child_convo_id) {
      // The first reservation fixes the worker. A retry of that reservation
      // does not acquire a second assignment or depend on a retired grant.
      if (row.child_convo_id !== convoId || !attachedManagedWorker(db, row, convoId)) throw new Error('continuation_blocked')
      const mission = getMission(db, userId, missionId, { excludePrivateOwned })
      if (!mission) throw new Error('no_mission')
      return { mission }
    }
    if (!managedSpawnCanStart(db, row, convoId) || (claimToken && !validProjectClaim(db, row))) throw new Error('continuation_blocked')
    const joined = joinMission(db, { userId, missionId, convoId, how: 'spawned', excludePrivateOwned })
    db.prepare('UPDATE agent_spawn_requests SET child_convo_id=? WHERE id=? AND claim_token IS ?').run(convoId, spawnId, claimToken)
    return joined
  }).immediate()
}

function touchManagedSpawn(db, row) {
  if (!row?.managed_mission_id) return
  const mission = db.prepare('SELECT project_id FROM missions WHERE id=? AND user_id=?').get(row.managed_mission_id, row.user_id)
  if (mission) markProjectContinuation(db, row.user_id, mission.project_id)
}

// The claim is independent of ordinary Coordinator decision accounting.
export function claimProjectSpawn(db, id) {
  return db.transaction(() => {
    const row = getSpawn(db, id)
    if (row?.state !== 'awaiting_user' || !row.managed_mission_id
      || !managedSpawnCanStart(db, row)
      || db.prepare("SELECT 1 FROM project_launch_claims WHERE spawn_id=? AND state='released'").get(id)) return null
    const match = matchingLaunchGrant(db, row)
    if (!match) return null
    const token = randomUUID()
    const now = Date.now()
    const claimed = db.prepare(`UPDATE agent_spawn_requests SET state='approved',answered_at=?,claim_token=?
      WHERE id=? AND state='awaiting_user' RETURNING *`).get(now, token, id)
    if (!claimed) return null
    db.prepare(`INSERT INTO project_launch_claims(token,grant_id,spawn_id,mission_id,mission_num,target_device_id,revision,claimed_at,state)
      VALUES(?,?,?,?,?,?,?,?,'claimed')`).run(token, match.grant.id, id, row.managed_mission_id, row.mission_num,
      row.target_device_id, match.binding.revision, now)
    touchManagedSpawn(db, claimed)
    return claimed
  }).immediate()
}

function validProjectClaim(db, row) {
  const match = matchingLaunchGrant(db, row)
  if (!match) return false
  return !!db.prepare(`SELECT 1 FROM project_launch_claims WHERE token=? AND spawn_id=? AND grant_id=?
    AND revision=? AND state='claimed'`).get(row.claim_token, row.id, match.grant.id, match.binding.revision)
}

const PROJECT_MANUAL_REASONS = new Map([
  ['project_approval_changed', 'The project grant or launch scope changed. This launch needs manual approval.'],
  ['continuation_blocked', 'The launch stopped being ready or eligible. Review it before approving manually.'],
  ['grant_runtime_mismatch', 'The box cannot run the approved model or effort. Review its current defaults before approving manually.'],
  ['agent_unreachable', 'The launch did not reach a compatible Bridge. Review the box before approving manually.'],
  ['approval_required', 'The box now requires a signed approval. Use the ordinary approval card.'],
  ['lockdown', 'The box is in lockdown. Review its lock before approving manually.'],
  ['journal_restarted', 'The Journal restarted before the worker reserved its mission. This launch needs manual approval.'],
])

function recordProjectClaimError(db, token, errorCode) {
  if (token && errorCode) db.prepare('UPDATE project_launch_claims SET error_code=? WHERE token=?').run(errorCode, token)
}

function notifyProjectClaimChange(db, hub, userId, token) {
  if (!token) return
  const project = db.prepare(`SELECT COALESCE(p.merged_into,p.id) AS id FROM project_launch_claims c
    JOIN project_launch_grants g ON g.id=c.grant_id JOIN projects p ON p.id=g.project_id AND p.user_id=g.user_id
    WHERE c.token=? AND g.user_id=?`).get(token, userId)
  if (project) notifyProjectLaunchChange(hub, userId, project.id)
}

function cardForFallback(db, row, reason, errorCode) {
  const old = db.prepare(`SELECT seq,ts,sender,payload FROM events WHERE user_id=? AND convo_id=?
    AND type='permission_request' AND json_extract(payload,'$.request_id')=? LIMIT 1`).get(row.user_id, row.from_convo_id, row.id)
  if (!old && !row.managed_card) return null
  const card = old ? { sender: old.sender, payload: JSON.parse(old.payload) } : JSON.parse(row.managed_card)
  // Rebuild the runtime preview from current box defaults. A known mismatch
  // can mean the report trailed a box change, so omit the predicted runtime
  // in that case and show the reason instead.
  const payload = { ...card.payload, manual_approval_reason: reason }
  for (const key of ['agent', 'agent_source', 'model', 'model_source', 'effort', 'effort_source',
    'dropped_model', 'dropped_effort', 'fallback_model', 'fallback_reason']) delete payload[key]
  const runtime = errorCode === 'grant_runtime_mismatch' ? {} : predictSpawnRun(db, row.user_id, row.target_device_id, row)
  Object.assign(payload, runtime)
  if (old) return { ...old, payload, alreadyPublished: true, update: { request_id: row.id, reason, runtime } }
  const hinted = pinHintBeforeAppend(db, row.user_id, row.from_convo_id, 'permission_request')
  const event = append(db, { userId: row.user_id, convoId: row.from_convo_id, sender: card.sender, type: 'permission_request', payload })
  return { ...event, sender: card.sender, payload, hinted }
}

// Revocation may only release an unreserved claim. Persist the fallback
// card, reason and reopened mirror in one transaction before notifying.
function reconsiderProjectClaim({ db, hub, pushPipeline }, row, errorCode) {
  const reason = PROJECT_MANUAL_REASONS.get(errorCode)
  if (!reason) return null
  const restored = db.transaction(() => {
    const claimed = getSpawn(db, row.id)
    if (claimed?.state !== 'approved' || claimed.claim_token !== row.claim_token || claimed.child_convo_id
      || isPanicLocked(db, row.user_id)) return null

    // A prerequisite can become ready again. A closed mission, a different
    // Coordinator or an assigned worker cannot use this approval card.
    const { error } = managedSpawnDispatch(db, claimed)
    if (error) return markFailed(db, row.id, Date.now(), null, row.claim_token, error) ? { failure: error } : null
    // A native refusal can arrive before Journal hears the device's policy.
    // Reopen for a signed tap only when Journal can actually offer one.
    if (errorCode === 'approval_required' && !consentStepUp(db, row.user_id, 'spawn', claimed)) return null
    const current = db.prepare(`UPDATE agent_spawn_requests SET state='awaiting_user',answered_at=NULL,claim_token=NULL
      WHERE id=? AND state='approved' AND child_convo_id IS NULL AND claim_token=? RETURNING *`).get(row.id, row.claim_token)
    if (!current) return null
    recordProjectClaimError(db, row.claim_token, errorCode)
    const card = cardForFallback(db, current, reason, errorCode)
    const item = reopenSpawnConsentItem(db, current, reason, card?.payload)
    const marker = prepareReopenedSpawnItem(db, current, item, card?.update)
    touchManagedSpawn(db, current)
    return { marker, card }
  }).immediate()
  if (!restored) return null
  if (restored.failure) {
    emitSpawnOutcome(db, hub, {
      userId: row.user_id, fromDeviceId: row.from_device_id, fromConvoId: row.from_convo_id,
      requestId: row.id, outcome: 'failed', errorCode: restored.failure,
    })
    return 'failed'
  }
  const { marker, card } = restored
  if (card) {
    const { seq, ts, sender, payload } = card
    if (!card.alreadyPublished) broadcastAppended(db, hub, {
      userId: row.user_id, convoId: row.from_convo_id, seq, ts, sender, type: 'permission_request', payload,
    })
    if (card.hinted) sendPinsFrame(db, hub, row.user_id)
    if (card.unarchived) sendArchiveFrame(hub, row.user_id, [card.unarchived], ts)
    try {
      pushPipeline?.onAppend(row.user_id, { kind: 'journal', seq, ts, convo_id: row.from_convo_id, sender, type: 'permission_request', payload }, row.from_device_id)
    } catch (err) { console.error('project launch fallback push failed', err) }
  }
  publishReopenedSpawnItem({ db, hub }, marker)
  notifyProjectClaimChange(db, hub, row.user_id, row.claim_token)
  return 'awaiting_user'
}

export function startProjectSpawnClaim(ctx, row) {
  const { db, hub, waker, spawnStartTimeoutMs, spawnWakeWaitMs } = ctx
  closeSpawnConsentItem({ db, hub }, row.id, { outcome: 'grant_claimed', claimToken: row.claim_token })
  notifyProjectClaimChange(db, hub, row.user_id, row.claim_token)
  approveSpawn({
    ...ctx, startTimeoutMs: spawnStartTimeoutMs, wakeWaitMs: spawnWakeWaitMs,
    wakeTarget: () => wakeIfOffline({ db, hub, waker }, row.user_id, row.target_device_id),
  }, row).catch((err) => console.error('project launch orchestration failed', err))
}

export function releaseInvalidProjectClaims(ctx, { userId = null, startup = false } = {}) {
  const { db } = ctx
  const rows = userId == null
    ? db.prepare("SELECT * FROM agent_spawn_requests WHERE state='approved' AND claim_token IS NOT NULL AND child_convo_id IS NULL").all()
    : db.prepare("SELECT * FROM agent_spawn_requests WHERE state='approved' AND claim_token IS NOT NULL AND child_convo_id IS NULL AND user_id=?").all(userId)
  for (const row of rows) {
    try {
      if (startup) reconsiderProjectClaim(ctx, row, 'journal_restarted')
      else if (!validProjectClaim(db, row)) reconsiderProjectClaim(ctx, row, 'project_approval_changed')
      else if (!managedSpawnCanStart(db, row)) reconsiderProjectClaim(ctx, row, 'continuation_blocked')
    } catch (err) { console.error('releasing project launch claim failed', err) }
  }
}

export function claimParkedProjectSpawns(ctx, userId, projectId) {
  const { db } = ctx
  for (const { id, target_device_id: target } of db.prepare(`SELECT s.id,s.target_device_id FROM agent_spawn_requests s
    JOIN missions m ON m.id=s.managed_mission_id JOIN project_launch_grants g ON g.project_id=m.project_id
    WHERE s.user_id=? AND m.user_id=s.user_id AND g.user_id=s.user_id AND m.project_id=?
      AND g.retired_at IS NULL AND s.state='awaiting_user'`).all(userId, projectId)) {
    try {
      if (deviceState(ctx, userId, target) === 'offline') continue
      const row = claimProjectSpawn(db, id)
      if (row) startProjectSpawnClaim(ctx, row)
    } catch (err) { console.error('claiming parked project launch failed', err) }
  }
}

// The user's "no", reported to the parent plainly as 'declined' (spec: no
// peer to hide behind here, unlike chat's 'refused' masking).
// `answeredBy` / `answerReason` (spec: 2026-09-29 coordinator consent):
// 'coordinator' + its reason when the Coordinator answered, null for a tap.
export function denySpawn(db, id, now = Date.now(), { answeredBy = null, answerReason = null } = {}) {
  return db.transaction(() => {
    const row = db.prepare(
      "UPDATE agent_spawn_requests SET state='denied', answered_at=?, resolved_at=?, answered_by=?, answer_reason=? WHERE id=? AND state='awaiting_user' RETURNING user_id, managed_mission_id"
    ).get(now, now, answeredBy, answerReason, id)
    touchManagedSpawn(db, row)
    return !!row
  })()
}

// The approve tap CLAIMS the row — state-scoped so exactly one caller wins
// and everything expensive (room, live agent on another box) starts at most
// once. The loser's zero row-count is the 409 the failure table promises.
// `approval` is the user's signed approval of a spawn onto a protected box
// ({statement, signature}, src/consent-subject.js), stored exactly as
// received for approveSpawn to forward in the `start` params; null for
// every other answer.
export function claimApprove(db, id, now = Date.now(), { answeredBy = null, answerReason = null, approval = null } = {}) {
  return db.transaction(() => {
    const row = db.prepare(
      "UPDATE agent_spawn_requests SET state='approved', answered_at=?, answered_by=?, answer_reason=?, approval=? WHERE id=? AND state='awaiting_user' RETURNING user_id, managed_mission_id"
    ).get(now, answeredBy, answerReason, approvalColumn(approval), id)
    touchManagedSpawn(db, row)
    return !!row
  })()
}

export function markStarted(db, id, { roomId, childConvoId, claimToken = null, now = Date.now() }) {
  const row = db.prepare(
    "UPDATE agent_spawn_requests SET state='started', room_id=?, child_convo_id=?, resolved_at=? WHERE id=? AND state='approved' AND claim_token IS ? RETURNING from_device_id, from_convo_id, created_at"
  ).get(roomId, childConvoId, now, id, claimToken)
  if (!row) return false
  // The parent's session joins the room's owner side (participant_convos)
  // once the spawn has actually started; recordOwnerConvo skips a room that
  // is gone or no longer live, so a dissolve during the start RPC sticks.
  if (roomId) recordOwnerConvo(db, { roomId, convoId: row.from_convo_id, deviceId: row.from_device_id, createdAt: row.created_at })
  return true
}

export function markFailed(db, id, now = Date.now(), childConvoId = null, claimToken = null, errorCode = null) {
  return db.transaction(() => {
    const row = db.prepare(
      "UPDATE agent_spawn_requests SET state='failed', resolved_at=?, child_convo_id=COALESCE(child_convo_id,?) WHERE id=? AND state='approved' AND claim_token IS ? RETURNING user_id, managed_mission_id"
    ).get(now, childConvoId, id, claimToken)
    if (row) recordProjectClaimError(db, claimToken, errorCode)
    touchManagedSpawn(db, row)
    return !!row
  })()
}

// Durable outcome + ephemeral frame, in that order — the settlement
// reporter every terminal transition routes through. The append is
// best-effort: from_convo_id may point at a conversation deleted since the
// ask was parked (append() throws on a missing/foreign conversation), and
// telling the parent is the one thing this tail cannot skip — so a failed
// append is logged and the frame still goes out. Exactly-once emission
// stays the CALLER's job (the state-scoped UPDATEs): by the time this
// runs, the caller has already won the transition. Agent-visible on
// purpose (not in isClientOnlyEvent): the parent owns from_convo_id, so
// replay hands it the outcome durably — the fix for the at-most-once
// delivery gap protocol.md used to document.
//
// The consent item (src/consent-items.js) is closed here too — between the
// durable event and the frame, so the tracker is settled by the time the
// parent hears — because this is the ONE funnel every terminal transition
// passes through. `answeredByDeviceId` is the client that tapped, when a
// tap is what resolved the row; it only names the closing note's device.
export function emitSpawnOutcome(db, hub, { userId, fromDeviceId, fromConvoId, requestId, outcome, roomId, childConvoId, errorCode, answeredByDeviceId = null, modelFallback = null }) {
  // decided_by / reason (spec: 2026-09-29 coordinator consent): the parent
  // hears WHO answered its ask when it was the Coordinator, on the durable
  // event and the frame alike. Omitted for a tap or a sweep.
  const stamped = db.prepare('SELECT answered_by,answer_reason,managed_mission_id,target_device_id,claim_token FROM agent_spawn_requests WHERE id=?').get(requestId)
  const hideChild = stamped?.managed_mission_id && !isPrivateDevice(db, fromDeviceId)
    && (isPrivateDevice(db, stamped.target_device_id) || (childConvoId && privateOwnedConvo(db, childConvoId)))
  const decidedBy = stamped?.answered_by === 'coordinator'
    ? { decided_by: 'coordinator', ...(stamped.answer_reason ? { reason: stamped.answer_reason } : {}) }
    : {}
  const extras = {
    ...(roomId ? { room_id: roomId } : {}),
    ...(childConvoId && !hideChild ? { child_convo_id: childConvoId } : {}),
    ...(errorCode ? { error_code: errorCode } : {}),
    // The target started the child on a fallback model (src/spawn-model.js
    // startReplyFallback): {model, model_reason}, omitted otherwise.
    ...(modelFallback ? { model: modelFallback.model, model_reason: modelFallback.model_reason } : {}),
    ...decidedBy,
  }
  try {
    appendAndBroadcast(db, hub, {
      userId, convoId: fromConvoId, sender: 'journal', type: 'spawn_outcome',
      payload: { request_id: requestId, outcome, ...extras },
    })
  } catch (err) {
    console.error('emitSpawnOutcome: durable outcome append failed', err)
  }
  closeSpawnConsentItem({ db, hub }, requestId, { outcome, errorCode, roomId, answeredByDeviceId, modelFallback })
  notifyProjectClaimChange(db, hub, userId, stamped?.claim_token)
  hub.sendToDevice(userId, fromDeviceId, { kind: 'spawn', event: 'outcome', request_id: requestId, outcome, ...extras })
}

// Sweep-driven 24h TTL, mirroring participants.expireAwaiting: flip stale
// parked rows and report them so the sweep can tell each parent its ask
// timed out. RETURNING keeps flip-and-report atomic. user_id/from_device_id/
// from_convo_id ride along so the caller needs no per-row lookups.
export function expireSpawns(db, ttlMs, now = Date.now()) {
  return expireManagedAndOtherSpawns(db,
    "UPDATE agent_spawn_requests SET state='expired', answered_at=?, resolved_at=? WHERE state='awaiting_user' AND created_at<=? RETURNING id,user_id,from_device_id,from_convo_id,managed_mission_id",
    now, now, now - ttlMs)
}

// Stranded-`approved` recovery — the sweep's backstop for the gap between
// claimApprove flipping a row to 'approved' and the in-memory broker
// settling it (started/failed). Two ways in: (a) the process restarts
// between the claim and the broker settling — nothing left in memory will
// ever resolve the row; (b) approveSpawn throws before broker.issue (e.g. the
// room-creation writes fail) and the caller's own catch only logs. Either
// way the row would sit in 'approved' forever, breaking "every request
// resolves exactly once and the parent is told exactly once". TTL is
// measured off answered_at (the claim timestamp) and set well beyond the
// 30s default start timeout so this never races a live approveSpawn still
// legitimately in flight. State-scoped like expireSpawns above: RETURNING
// keeps flip-and-report atomic, and the WHERE state='approved' guarantees a
// row a live orchestration just resolved (started/failed) is never touched.
// user_id/from_device_id/room_id/from_convo_id ride along so the caller
// needs no per-row lookups.
export function expireApproved(db, ttlMs, now = Date.now()) {
  return expireManagedAndOtherSpawns(db,
    "UPDATE agent_spawn_requests SET state='failed', resolved_at=? WHERE state='approved' AND answered_at<=? RETURNING id,user_id,from_device_id,room_id,from_convo_id,managed_mission_id,claim_token",
    now, now - ttlMs)
}

function expireManagedAndOtherSpawns(db, sql, ...bindings) {
  return db.transaction(() => db.prepare(sql).all(...bindings).map((row) => {
    touchManagedSpawn(db, row)
    const { managed_mission_id: _managedMissionId, claim_token, ...outcome } = row
    recordProjectClaimError(db, claim_token, 'orphaned')
    return outcome
  }))()
}

// The spawns whose `start` this process has handed to the box and whose
// reply it is waiting for (approveSpawn), per database: in memory, as the
// pending RPC itself is. A restart forgets both; the orphan sweep
// (expireApproved) settles such a row.
const startsSentByDb = new WeakMap()
function startsSent(db) {
  let set = startsSentByDb.get(db)
  if (!set) { set = new Set(); startsSentByDb.set(db, set) }
  return set
}
// Marked from the moment `issue` hands the start over (synchronously, in
// the same step as the state check before it) until its reply settles.
async function withStartSent(db, row, issue) {
  const sent = startsSent(db)
  const key = row.claim_token ?? row.id
  sent.add(key)
  try {
    return await issue()
  } finally {
    sent.delete(key)
  }
}

// A panic lock (src/panic-lock.js lockAccount): every spawn of the account
// approved whose `start` has not gone to its box fails, error_code `code`,
// told to its parent as any failed start is, with the epitaph a linked room
// gets. An orchestration still waiting on a wake then finds its row no
// longer approved and sends nothing (approveSpawn), so nothing approved
// before the lock starts after the clear. A start already with the box is
// left to its reply, which settles it as ever (the bridge's own lock deals
// with the session). → how many.
export function failApprovedSpawns(db, hub, userId, code) {
  const sent = startsSent(db)
  const rows = db.transaction(() => {
    const fail = db.prepare(
      "UPDATE agent_spawn_requests SET state='failed', resolved_at=? WHERE id=? AND state='approved' RETURNING id,user_id,from_device_id,room_id,from_convo_id,managed_mission_id,claim_token"
    )
    const now = Date.now()
    const affected = db.prepare("SELECT id,claim_token,child_convo_id FROM agent_spawn_requests WHERE user_id=? AND state='approved'").all(userId)
      .filter((r) => r.claim_token ? !r.child_convo_id : !sent.has(r.id)).map((r) => fail.get(now, r.id)).filter(Boolean)
    for (const row of affected) {
      recordProjectClaimError(db, row.claim_token, code)
      touchManagedSpawn(db, row)
    }
    return affected
  })()
  for (const row of rows) {
    if (row.room_id) {
      try {
        appendAndBroadcast(db, hub, {
          userId: row.user_id, convoId: row.room_id, sender: 'journal', type: 'text',
          payload: { body: `❌ spawn failed — ${code}. This room's child session never started.` },
        })
      } catch (err) {
        console.error('failApprovedSpawns: epitaph write failed', err)
      }
    }
    emitSpawnOutcome(db, hub, { userId: row.user_id, fromDeviceId: row.from_device_id, fromConvoId: row.from_convo_id, requestId: row.id, outcome: 'failed', errorCode: code })
  }
  return rows.length
}

// Undo for a spawn ask whose consent card never made it out: spawn_request
// inserts the row FIRST (the card must carry a real request_id), so a
// publish failure right after would otherwise leave a phantom
// awaiting_user row — no card for the user to answer, yet still counting
// against the shared MAX_AWAITING_PER_REQUESTER cap for the full 24h TTL.
// State-scoped DELETE: only an unanswered row is ever discarded.
export function discardSpawnRequest(db, id) {
  return db.prepare("DELETE FROM agent_spawn_requests WHERE id=? AND state='awaiting_user'").run(id).changes > 0
}

// The shared attention throttle (spec: cap on outstanding asks). Counts BOTH
// tables — pending spawn rows live here, pending chat asks in convo_agents —
// because what the user is being protected from is cards, not any one
// table's cards. An agent that exhausted its chat budget must not spawn
// freely, or vice versa. Checked against MAX_AWAITING_PER_REQUESTER on all
// three ask surfaces (agent_invite, agent_join, spawn_request).
export function countPendingAsks(db, fromDeviceId) {
  return db.prepare(`
    SELECT
      (SELECT COUNT(*) FROM convo_agents WHERE state='awaiting_user' AND initiator_device_id=?)
      + (SELECT COUNT(*) FROM agent_spawn_requests WHERE state='awaiting_user' AND from_device_id=?) AS c
  `).get(fromDeviceId, fromDeviceId).c
}

// The title of a spawn room, in the bridge's own agent-chat room form —
// `D:ab ↔️ E:cd — topic` (src/room-title.js): the parent's tag, the
// child's tag, the topic. Each tag is the box letter (derived against the
// same roster the apps colour from, tag_char override honoured) plus the
// session short the owning bridge baked into that session's title. A side
// whose title has not earned a short yet — the child before its bridge
// publishes one, always the case at creation — falls back to the device
// name, exactly as chatStart's peer side does. `childShort` is the frozen
// child_short (see refreshSpawnRoomTitle), '' at creation. The roster the
// letters are struck against is the one the PARENT can see (private boxes stay
// invisible to an ordinary agent's room title as they are to its roster),
// with the pair's own names added should either be missing from it.
function spawnRoomTitle(db, row, childShort = '') {
  const excludePrivate = !isPrivateDevice(db, row.from_device_id)
  const agents = db.prepare(
    `SELECT id, name, tag_char FROM devices WHERE user_id=? AND kind='agent'${excludePrivate ? ' AND private=0' : ''} ORDER BY id`
  ).all(row.user_id).map((a) => ({ ...a, name: sanitizePeerText(a.name, PEER_NAME_CAP) }))
  const agentFor = (deviceId) => agents.find((a) => a.id === deviceId)
    || (() => { const d = db.prepare('SELECT id, name, tag_char FROM devices WHERE id=?').get(deviceId); return d ? { ...d, name: sanitizePeerText(d.name, PEER_NAME_CAP) } : null })()
  const parent = agentFor(row.from_device_id)
  const target = agentFor(row.target_device_id)
  const names = [...new Set([...agents.map((a) => a.name), parent?.name, target?.name].filter((n) => typeof n === 'string' && n))]
  const side = (agent, deviceId, short) => sideTag({
    name: agent?.name || null,
    short,
    names,
    override: agent?.tag_char ?? null,
    label: agent?.name || `device ${deviceId}`,
  })
  const parentShort = sessionShortFromTitle(db.prepare('SELECT title FROM conversations WHERE id=?').get(row.from_convo_id)?.title)
  return roomTitle(side(parent, row.from_device_id, parentShort), side(target, row.target_device_id, childShort), row.topic || '')
}

// Bring a started spawn room's title up to date once its child's bridge has
// published a title — called from ws.js on every titled convo_upsert,
// because the child's seed title normally lands AFTER the start reply (a
// bridge publishes it with its first state-transition upsert, not at spawn).
// The short is learned ONCE and frozen on the row (child_short): bridge
// rooms freeze the peer short at creation, and a room title that followed
// every later child rename would flap — to a different short after a
// resume, or back to the bare device name after an app-side rename that
// dropped the prefix. So: cheap when the convo is nobody's child (one
// indexed point lookup), a no-op once the short is known or while the
// child's title still carries none, and exactly one retitle otherwise.
// Returns whether a retitle happened. Best-effort by contract: callers log
// and carry on.
export function refreshSpawnRoomTitle(db, hub, childConvoId) {
  const row = db.prepare(
    "SELECT * FROM agent_spawn_requests WHERE child_convo_id=? AND room_id IS NOT NULL AND state='started'"
  ).get(childConvoId)
  if (!row || row.child_short) return false
  const short = sessionShortFromTitle(db.prepare('SELECT title FROM conversations WHERE id=?').get(childConvoId)?.title)
  if (!short) return false
  const room = db.prepare('SELECT owner_user_id, title FROM conversations WHERE id=?').get(row.room_id)
  if (!room) return false
  db.prepare('UPDATE agent_spawn_requests SET child_short=? WHERE id=?').run(short, row.id)
  const title = spawnRoomTitle(db, row, short)
  if (title === room.title) return false
  upsertConversation(db, { id: row.room_id, ownerUserId: room.owner_user_id, title })
  appendAndBroadcast(db, hub, { userId: row.user_id, convoId: row.room_id, sender: 'journal', type: 'convo_meta', payload: { title, parent_convo_id: null, participants: participantIds(db, row.room_id), participant_convos: participantConvoIds(db, row.room_id) } })
  return true
}

// Spec 2026-09-23 coordinator redesign §1c: a spawn that named a mission
// puts its child on it the moment the child's conversation id is known —
// the `start` reply — and before the parent hears `started`. The target
// bridge injects the opening turn just before it answers `start`, so the
// journal cannot order the join ahead of that write. What it can guarantee:
// the join commits synchronously on the reply, ahead of any journal traffic
// the child produces, and the bridge already knows the number from `start`'s
// mission_num param. The child's row may not exist yet — its bridge
// publishes convo_upsert on its own schedule — so it is created here, owned
// by the target box. The bridge's later upsert then updates it in place
// (same owner, so no takeover gate trips). Visibility is judged from the
// CHILD's side, the rule inheritableMission (journal.js) applies: an
// ordinary box is never handed a mission it cannot read. Best-effort: the
// session is already running, so a failure (the mission closed in the last
// few milliseconds, the 200-conversation cap) is logged and the spawn still
// reports started.
function persistSpawnMission(db, row, childConvoId) {
  if (!row.mission_num) return null
  const excludePrivateOwned = !isPrivateDevice(db, row.target_device_id)
  const mission = getMission(db, row.user_id, row.mission_num, { excludePrivateOwned })
  if (!mission || mission.state !== 'open') return null
  // A reply cannot attach a conversation managed by a different device.
  const exists = db.prepare('SELECT agent_device_id FROM conversations WHERE id=? AND owner_user_id=?').get(childConvoId, row.user_id)
  if (exists && exists.agent_device_id != null && exists.agent_device_id !== row.target_device_id) return null
  if (!exists) upsertConversation(db, { id: childConvoId, ownerUserId: row.user_id, sessionState: 'running', agentDeviceId: row.target_device_id })
  return joinMission(db, { userId: row.user_id, missionId: mission.id, convoId: childConvoId, how: 'spawned', excludePrivateOwned })
}

function broadcastSpawnMission(db, hub, row, childConvoId, joined) {
  if (!joined) return
  const { mission, action, retitled } = joined
  if (action) {
    appendAndBroadcast(db, hub, {
      userId: row.user_id, convoId: childConvoId, sender: 'journal', type: MISSION_EVENT_TYPE,
      payload: missionMarkerPayload({ mission, action, by: 'agent', withTitle: markerTitleAllowed(db, mission.origin_convo_id, childConvoId) }),
    })
  }
  fanRetitled(db, hub, retitled)
}

export function joinSpawnMission(db, hub, row, childConvoId) {
  if (!row.mission_num) return null
  try {
    const joined = persistSpawnMission(db, row, childConvoId)
    broadcastSpawnMission(db, hub, row, childConvoId, joined)
    return joined?.mission ?? null
  } catch (err) {
    console.error('approveSpawn: mission join failed (session already started)', err)
    return null
  }
}

function settleManagedStart(db, row, roomId, childConvoId) {
  return db.transaction(() => {
    const current = getSpawn(db, row.id)
    if (current?.state !== 'approved' || current.claim_token !== row.claim_token) return { settled: false }
    if (current.child_convo_id !== childConvoId || !attachedManagedWorker(db, current, childConvoId)) return { settled: false, unattached: true }
    if (!markStarted(db, row.id, { roomId, childConvoId, claimToken: row.claim_token })) throw new Error('managed start could not be settled')
    recordSpawnStart(db, { row, childConvoId })
    touchManagedSpawn(db, row)
    return { settled: true }
  })()
}

// Spec step 4/5 — everything after the user's tap. Ordering is load-bearing
// for a LINKED row: room first, then spawn. Spawning first would, on a
// room-creation failure, leave a live agent on another box with no channel
// and no provenance. A detached row (row.link falsy, the default) mints no
// room at all: the child gets the task and its provenance in its opening
// turn, the parent gets the outcome frame, and that is the whole contract.
// The broker's timeout guarantees the `start` rpc itself settles; the
// try/catch below guarantees the ORCHESTRATION settles too, even if
// something throws before broker.issue is ever reached (e.g.
// upsertConversation/appendAndBroadcast hitting a DB error) — otherwise the
// row is left 'approved' forever with the caller's own `.catch(console.error)`
// the only thing that ever sees the failure. The stranded-'approved' sweep
// (expireApproved) is the remaining backstop for the case even this can't
// cover: the process dying mid-orchestration, taking this stack frame with
// it.
//
// `roomId` is a test seam (a caller-chosen id for a linked row); production
// mints one. It is ignored for a detached row — the flag on the row is the
// only thing that decides whether a room exists.
// wakeTarget / wakeWaitMs (wake-before-spawn): a target box with no live
// socket at approval time is usually asleep, not gone — the host idle-stops
// dev VMs and a wake command starts them again. When the caller supplies
// wakeTarget (which fires the wake and reports whether one is under way),
// the orchestration waits up to wakeWaitMs for the box's socket to register
// before issuing `start`, instead of failing on the spot. A box that never
// comes up still fails with agent_unreachable from the broker; the orphan
// sweep's TTL is derived to outlast wakeWaitMs + startTimeoutMs (ws.js).
export async function approveSpawn({ db, hub, broker, startTimeoutMs, roomId: roomIdOverride = null, answeredByDeviceId = null, wakeTarget = null, wakeWaitMs = 0, pushPipeline = null }, row) {
  // Linked managed requests bind the room in the user's signed consent.
  const roomId = row.link ? (row.room_id || roomIdOverride || randomUUID()) : null
  // Exactly-once guard: markFailed is state-scoped (WHERE state='approved'),
  // so its changes-count tells us whether THIS call is the one resolving the
  // row out of 'approved'. A false here means someone else already did
  // (the orphan sweep, or — impossible in practice, but cheap to guard —
  // another concurrent path) and neither the epitaph nor the outcome frame
  // may be sent a second time.
  const fail = (code, childConvoId = null) => {
    if (row.claim_token) {
      const handled = reconsiderProjectClaim({ db, hub, pushPipeline }, row, code)
      if (handled) return handled
    }
    // `code` here is the target bridge's own error_code (e.g. from a
    // failed `start` RPC reply, ws.js's RPC_NAME_MAX_CHARS=64-capped
    // msg.error.code) — peer-authored, not journal-composed — so it goes
    // through the same sanitizePeerText sieve as fromName below. Used for
    // the room epitaph, the ephemeral outcome frame, AND the durable
    // spawn_outcome payload emitSpawnOutcome journals below: the frame
    // lands on the parent bridge and, later, consent-card clients, and the
    // durable event replays to both, so a raw code with embedded newlines
    // must never cross any of those wires. Same 'unknown' fallback for a
    // missing code.
    const safeCode = sanitizePeerText(code, 64) || 'unknown'
    if (!markFailed(db, row.id, Date.now(), row.claim_token ? null : childConvoId, row.claim_token, safeCode)) return 'failed'
    // Best-effort epitaph for a linked row: normally the room already
    // exists (both users can see it, so it gets the same epitaph a dead
    // chat room gets) — but a throw from THIS call's own try block can land
    // here before upsertConversation ever ran, in which case there is no
    // room row to write into and appendAndBroadcast itself throws (append()
    // requires an existing, owned conversation). That must never swallow
    // the outcome frame below — telling the parent is the one thing this
    // tail cannot skip. A detached row has no room and gets no epitaph: the
    // outcome frame is its whole story.
    if (roomId) {
      try {
        appendAndBroadcast(db, hub, {
          userId: row.user_id, convoId: roomId, sender: 'journal', type: 'text',
          payload: { body: code === 'started_unattached'
            ? 'A worker reported starting, but its mission could not be attached. Check the worker before assigning a replacement.'
            : `❌ spawn failed — ${safeCode}. This room's child session never started.` },
        })
      } catch (err) {
        console.error('approveSpawn: epitaph write failed (room likely never created)', err)
      }
    }
    const knownChild = row.managed_mission_id ? getSpawn(db, row.id)?.child_convo_id : childConvoId
    emitSpawnOutcome(db, hub, { userId: row.user_id, fromDeviceId: row.from_device_id, fromConvoId: row.from_convo_id, requestId: row.id, outcome: 'failed', errorCode: safeCode, childConvoId: knownChild, answeredByDeviceId })
    return 'failed'
  }
  try {
    if (row.claim_token && !validProjectClaim(db, row)) return fail('project_approval_changed')
    if (!managedSpawnCanStart(db, row)) return fail('continuation_blocked')
    // The mission was open when the ask was parked; the tap can come hours
    // later. Re-checked through the ASKER's sieve (as at request time)
    // before anything is created or started: a mission closed or gone in
    // the meantime fails the spawn with a readable code instead of starting
    // an unattached session. For a linked row the room does not exist yet,
    // so fail()'s epitaph write fails and is logged, as its own comment
    // allows.
    if (row.mission_num) {
      const excludePrivateOwned = !isPrivateDevice(db, row.from_device_id) || !isPrivateDevice(db, row.target_device_id)
      const mission = getMission(db, row.user_id, row.mission_num, { excludePrivateOwned })
      if (row.mission_inherited && (!mission || mission.state !== 'open')) {
        // Inherited, not asked for: the child starts unattached instead.
        console.error(`approveSpawn: inherited mission #${row.mission_num} no longer joinable — child starts unattached`)
        db.prepare('UPDATE agent_spawn_requests SET mission_num=NULL, mission_inherited=0 WHERE id=?').run(row.id)
        row = { ...row, mission_num: null, mission_inherited: 0 }
      } else {
        if (!mission) return fail('no_mission')
        if (mission.state !== 'open') return fail('mission_closed')
      }
    }
    if (roomId) {
      // Titled the way the bridge titles its own agent-chat rooms, so a
      // spawn room reads like every other room in the chat list. The child
      // side is the bare device name for now — its short arrives with the
      // child's first published title (refreshSpawnRoomTitle, via ws.js).
      const title = spawnRoomTitle(db, row)
      // The parent owns the room (conversations.agent_device_id), the target is
      // its joined participant — the same shape an accepted chat invite leaves.
      upsertConversation(db, { id: roomId, ownerUserId: row.user_id, title, sessionState: 'running', agentDeviceId: row.from_device_id })
      recordJoined(db, { convoId: roomId, agentDeviceId: row.target_device_id, initiatorDeviceId: row.from_device_id, spawnId: row.id })
      // Live clients learn the room exists now, not at their next /snapshot —
      // the same two frames convo_upsert fans for a fresh conversation.
      appendAndBroadcast(db, hub, { userId: row.user_id, convoId: roomId, sender: 'journal', type: 'session_status', payload: { state: 'running' } })
      // participants rides the same meta so the spawn room chips both boxes
      // (parent owner + spawned target) the moment it appears (spec:
      // multi-agent room tags). Best-effort: the row's title and membership
      // are already committed (upsertConversation/recordJoined above) and
      // /snapshot serves both, so a failed live fan must log and let the
      // spawn proceed — not trip the outer catch into reporting a failed
      // outcome for a room that exists with joined membership.
      try {
        appendAndBroadcast(db, hub, { userId: row.user_id, convoId: roomId, sender: 'journal', type: 'convo_meta', payload: { title, parent_convo_id: null, participants: participantIds(db, roomId), participant_convos: participantConvoIds(db, roomId) } })
      } catch (err) {
        console.error('approveSpawn: room meta fan failed (title and membership already committed)', err)
      }
      // Persist the room linkage NOW, before the `start` RPC — the row is
      // still 'approved', so a restart in the RPC gap leaves the sweep
      // (expireApproved) a room_id to report and write the epitaph into.
      // Without this, markStarted was the first writer of room_id and a
      // restart-orphaned row pointed at nothing: the user was left with an
      // unexplained dead room and the parent with an unlocatable failure.
      // State-scoped like every other write; markStarted re-setting the same
      // value later is harmless.
      db.prepare("UPDATE agent_spawn_requests SET room_id=? WHERE id=? AND state='approved'").run(roomId, row.id)
    }
    // The parent device's name may be gone by approval time (deleted between
    // the ask and the tap) — omitted rather than forced, same as every other
    // optional wire field.
    const fromName = sanitizePeerText(
      db.prepare('SELECT name FROM devices WHERE id=?').get(row.from_device_id)?.name,
      PEER_NAME_CAP,
    )
    // `model` rides the same omit-when-absent rule as from_name: '' (nobody
    // asked) and NULL (a row predating the column) are both falsy, so a
    // target bridge only ever sees the key when the requester named a model.
    // Already sanitised and capped at the ws boundary before it was stored.
    // `room_id` likewise: absent means detached, and the target's opening
    // turn says so instead of naming a channel back.
    // Wake-and-wait before the start RPC. Only when a wake is actually under
    // way: a target that is offline with no wake possible fails fast below,
    // exactly as before, rather than holding the row for the whole window.
    // A panic-locked account (src/panic.js): no box of it is woken or sent
    // a start.
    if (isPanicLocked(db, row.user_id)) return fail('account_locked')
    if (wakeTarget && wakeWaitMs > 0) {
      let waking = false
      try { waking = wakeTarget() === true } catch (err) { console.error('approveSpawn: wake threw', err) }
      if (waking) await hub.waitForDevice(row.user_id, row.target_device_id, wakeWaitMs)
    }
    // Checked again after the wait: locked meanwhile. A lock that came and
    // went meanwhile failed the row (failApprovedSpawns), so a row no
    // longer approved is never started either.
    if (isPanicLocked(db, row.user_id)) return fail('account_locked')
    const current = getSpawn(db, row.id)
    if (current?.state !== 'approved' || current.claim_token !== row.claim_token) return 'failed'
    if (row.claim_token && !validProjectClaim(db, row)) return fail('project_approval_changed')
    if (!managedSpawnCanStart(db, row)) return fail('continuation_blocked')
    const requiredFeature = row.claim_token ? MANAGED_LAUNCH_CLAIM
      : row.managed_mission_id ? managedStartFeature(hub.rpcTarget(row.user_id, row.target_device_id)?.features) : null
    if (row.managed_mission_id && !requiredFeature) return fail('agent_unreachable')
    const r = await withStartSent(db, row, () => broker.issue(hub, row.user_id, row.target_device_id, row.managed_mission_id ? 'start_managed' : 'start',
      {
        // spawn_id: the child's bridge names it on the opening turn's cause,
        // so the journal can follow the child's asks back to this spawn
        // (cause-hops.js). A bridge predating it ignores the key.
        workdir: row.workdir, prompt: row.task, spawn_id: row.id, ...(roomId ? { room_id: roomId } : {}), ...(fromName ? { from_name: fromName } : {}), ...(row.model ? { model: row.model } : {}),
        // Omit-when-absent like model: a bridge predating the field never
        // sees the key; one that knows it names the mission in the opening turn.
        ...(row.mission_num ? { mission_num: row.mission_num } : {}),
        // Same for effort: the target passes it to the child as --effort.
        ...(row.effort ? { effort: row.effort } : {}),
        // And agent: only when the requester named one; otherwise the
        // target's own box default decides (docs/specs/box-defaults.md).
        ...(row.agent ? { agent: row.agent } : {}),
        // The user's signed approval of a spawn onto a protected box, as
        // the app sent it, for the box to check itself; absent otherwise.
        ...storedApproval(row.approval),
        ...(row.claim_token ? { claim_token: row.claim_token } : {}),
      },
      { timeoutMs: startTimeoutMs, ...(requiredFeature && { requiredFeature }) }))
    // Bridge-returned convo_id, capped the same as every other externally-
    // supplied convo id (CONVO_ID_MAX_CHARS) — an oversized or non-string
    // reply is a bad reply, same 'bad_start_reply' the missing-field case
    // already gets below. Sanitisation is a REJECT, not a rewrite: this id
    // now persists into the durable spawn_outcome payload and replays to
    // card-rendering clients, so control characters make it a bad reply —
    // but an id must never be silently mutated into a different id.
    if (r.ok && (!row.claim_token || r.result?.claim_token === row.claim_token) && typeof r.result?.convo_id === 'string' && r.result.convo_id && r.result.convo_id.length <= CONVO_ID_MAX_CHARS
      && sanitizePeerText(r.result.convo_id, CONVO_ID_MAX_CHARS) === r.result.convo_id) {
      const childConvoId = r.result.convo_id
      if (row.managed_mission_id) {
        const reportedChild = db.prepare('SELECT id FROM conversations WHERE id=? AND owner_user_id=? AND agent_device_id=? AND parent_convo_id IS NULL')
          .get(childConvoId, row.user_id, row.target_device_id)?.id ?? null
        let start
        try { start = settleManagedStart(db, row, roomId, childConvoId) }
        catch (err) {
          console.error('approveSpawn: managed start could not be attached', err)
          return fail('started_unattached', reportedChild)
        }
        if (start.unattached) return fail('started_unattached', reportedChild)
        if (!start.settled) return 'failed'
      } else {
        if (!markStarted(db, row.id, { roomId, childConvoId })) {
          console.error('approveSpawn: start reply arrived after the row was already resolved — outcome frame suppressed')
          return 'failed'
        }
        recordSpawnStart(db, { row, childConvoId })
        joinSpawnMission(db, hub, row, childConvoId)
      }
      // The child's bridge may already have published its title (it does
      // when it flushes the seed before answering); if so the room can
      // carry the child's tag from the start. Best-effort like every fan.
      // The room's participant_convos only become complete here: the child's
      // id is first known at markStarted. A retitle carries them on its own
      // meta; without one, a membership-only meta does, so live clients can
      // place the room under the child's mission without a /snapshot.
      if (roomId) {
        try {
          if (!refreshSpawnRoomTitle(db, hub, r.result.convo_id)) {
            appendAndBroadcast(db, hub, { userId: row.user_id, convoId: roomId, sender: 'journal', type: 'convo_meta', payload: { participants: participantIds(db, roomId), participant_convos: participantConvoIds(db, roomId) } })
          }
        } catch (err) { console.error('approveSpawn: room retitle / membership fan failed', err) }
      }
      emitSpawnOutcome(db, hub, { userId: row.user_id, fromDeviceId: row.from_device_id, fromConvoId: row.from_convo_id, requestId: row.id, outcome: 'started', roomId, childConvoId: r.result.convo_id, answeredByDeviceId, modelFallback: row.model ? null : startReplyFallback(r.result) })
      return 'started'
    }
    return fail(r.ok ? 'bad_start_reply' : (r.error?.code ?? 'unknown'))
  } catch (err) {
    console.error('approveSpawn orchestration threw before settling', err)
    return fail('internal')
  }
}

// Shape-validation for the capacity blocks a bridge may attach to its
// recent_folders reply (spec: 2026-08-10 bridge capacity design). All-or-
// nothing per block: one malformed entry drops the whole optional block —
// but never the box — because a half-validated capacity report is worse
// than none. Strings are flattened through sanitizePeerText: they originate
// from another box's `claude` output and filesystem, and render in an
// agent-facing reply.
const ACTIVITY_MAX_ENTRIES = 20
const LIMITS_MAX_LINES = 12
const LIMIT_STR_CAP = 100
const SESSIONS_SANE_MAX = 10000

export function sanitizeSpawnActivity(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  if (!Number.isInteger(raw.live_sessions) || raw.live_sessions < 0 || raw.live_sessions > SESSIONS_SANE_MAX) return null
  if (!Array.isArray(raw.last_hour)) return null
  const last_hour = []
  for (const e of raw.last_hour.slice(0, ACTIVITY_MAX_ENTRIES)) {
    if (!e || typeof e !== 'object') return null
    if (typeof e.path !== 'string' || !e.path || e.path.length > 1024) return null
    if (!Number.isInteger(e.sessions) || e.sessions < 1 || e.sessions > SESSIONS_SANE_MAX) return null
    const path = sanitizePeerText(e.path, 1024)
    if (!path) return null
    last_hour.push({ path, sessions: e.sessions })
  }
  return { live_sessions: raw.live_sessions, last_hour }
}

// JS's own ceiling on a representable time value (Number.MAX_SAFE_INTEGER-ish
// but tighter — the ECMA-262 spec's actual bound, ±8,640,000,000,000,000ms
// either side of the epoch). Below the lower check, an as_of that clears
// Number.isInteger and > 0 but exceeds THIS throws a RangeError out of
// `new Date(as_of).toISOString()` in every downstream renderer (e.g.
// matron-bridge lib/agent-boxes-format.js's formatBox) — reject it here
// instead of letting every reader guard against it separately.
const AS_OF_MAX_MS = 8640000000000000

// Disk block: two byte counts, no peer strings. isSafeInteger, not
// isInteger — 2^60 passes isInteger (it is a representable float with no
// fraction) and would then survive into arithmetic downstream renderers do
// on it. free may equal total (fresh empty volume) but never exceed it, and
// a zero-total filesystem is nonsense, not data.
export function sanitizeSpawnDisk(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  if (!Number.isSafeInteger(raw.free_bytes) || raw.free_bytes < 0) return null
  if (!Number.isSafeInteger(raw.total_bytes) || raw.total_bytes <= 0) return null
  if (raw.free_bytes > raw.total_bytes) return null
  return { free_bytes: raw.free_bytes, total_bytes: raw.total_bytes }
}

// Vitals block: the box's host CPU and RAM use as percentages, with the time
// of the sample so a client can grey a reading that has gone quiet. The three
// core keys are all-or-nothing like the other blocks. Two optional groups
// ride along, each kept whole or dropped on its own (an older bridge sends
// neither, and a bad group must not cost the percentages beside it):
//   - load: `load_1` and `load_5` (the 1- and 5-minute load averages, finite
//     and not negative) with `cores` (the box's CPU count, integer 1..4096),
//     so a reader can judge "busier than it has cores for". A Windows box has
//     no load average, so its bridge leaves the group out.
//   - memory: `mem_free_bytes` and `mem_total_bytes`, byte counts like the
//     disk block (memory available to new work, not just unused pages).
// Only these keys are copied.
function isPct(v) { return typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 100 }
const LOAD_MAX = 100000
const CORES_MAX = 4096
function isLoad(v) { return typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= LOAD_MAX }

export function sanitizeBoxVitals(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  if (!isPct(raw.cpu_pct) || !isPct(raw.ram_pct)) return null
  if (!Number.isInteger(raw.sampled_at_ms) || raw.sampled_at_ms <= 0 || raw.sampled_at_ms > AS_OF_MAX_MS) return null
  const out = { cpu_pct: raw.cpu_pct, ram_pct: raw.ram_pct, sampled_at_ms: raw.sampled_at_ms }
  if (isLoad(raw.load_1) && isLoad(raw.load_5) && Number.isInteger(raw.cores) && raw.cores >= 1 && raw.cores <= CORES_MAX) {
    out.load_1 = raw.load_1
    out.load_5 = raw.load_5
    out.cores = raw.cores
  }
  const mem = sanitizeSpawnDisk({ free_bytes: raw.mem_free_bytes, total_bytes: raw.mem_total_bytes })
  if (mem) {
    out.mem_free_bytes = mem.free_bytes
    out.mem_total_bytes = mem.total_bytes
  }
  return out
}

// A bridge's own box-status report (`box_status` op): the same optional
// capacity blocks a recent_folders reply may carry, plus the account it
// burns quota against. Each block is all-or-nothing on its own; a report
// with no valid block at all is rejected (nothing to store).
const ACCOUNT_EMAIL_CAP = 254

// `plugins`: the bridge plugins the box has loaded, as the bridge reports
// them: `[{ name, methods }]`. `name` follows the bridge's plugin-name rule
// (lowercase letters and digits, at most 32); `methods` is up to 64 strings,
// each `x_<name>_...` and at most 64 characters. The older bare-string form
// is still accepted and becomes `{ name, methods: [] }`. All-or-nothing like
// the other blocks; entries are de-duplicated by name (first one wins).
const PLUGINS_MAX = 32
const PLUGIN_NAME_CAP = 32
const PLUGIN_NAME_RE = /^[a-z0-9]+$/
const PLUGIN_METHODS_MAX = 64
const PLUGIN_METHOD_CAP = 64

export function sanitizeBoxPlugins(raw) {
  if (!Array.isArray(raw) || raw.length > PLUGINS_MAX) return null
  const out = []
  for (const entry of raw) {
    let n = entry
    let rawMethods = []
    if (entry && typeof entry === 'object' && !Array.isArray(entry)) {
      n = entry.name
      rawMethods = entry.methods === undefined ? [] : entry.methods
    }
    if (typeof n !== 'string' || !n || n.length > PLUGIN_NAME_CAP || !PLUGIN_NAME_RE.test(n)) return null
    if (!Array.isArray(rawMethods) || rawMethods.length > PLUGIN_METHODS_MAX) return null
    const prefix = `x_${n}_`
    const methods = []
    for (const m of rawMethods) {
      if (typeof m !== 'string' || m.length <= prefix.length || m.length > PLUGIN_METHOD_CAP
        || !m.startsWith(prefix) || !/^[A-Za-z0-9_]+$/.test(m)) return null
      if (!methods.includes(m)) methods.push(m)
    }
    if (!out.some((p) => p.name === n)) out.push({ name: n, methods })
  }
  return out
}

const ACCOUNT_ID_CAP = 128
const ACCOUNT_PLAN_CAP = 64
function accountField(v, cap) {
  if (typeof v !== 'string' || !v || v.length > cap) return null
  return sanitizePeerText(v, cap) || null
}

// The Codex login the box's Codex lines were read under: `id` (the ChatGPT
// account the quota belongs to), `email`, `plan`, each optional; null when
// none is usable. Fields are checked one by one: a bad one is dropped alone.
export function sanitizeCodexAccount(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const id = accountField(raw.id, ACCOUNT_ID_CAP)
  const email = accountField(raw.email, ACCOUNT_EMAIL_CAP)
  const plan = accountField(raw.plan, ACCOUNT_PLAN_CAP)
  if (!id && !email) return null
  return { ...(id ? { id } : {}), ...(email ? { email } : {}), ...(plan ? { plan } : {}) }
}

// Login health is independent for each provider.
export function sanitizeBoxLogins(raw) {
  const isPlain = (v) => v != null && typeof v === 'object'
    && (Object.getPrototypeOf(v) === Object.prototype || Object.getPrototypeOf(v) === null)
  const isTime = (v) => Number.isInteger(v) && v > 0 && v <= AS_OF_MAX_MS
  if (!isPlain(raw)) return null
  const out = {}
  for (const provider of ['claude', 'codex']) {
    const login = raw[provider]
    if (!isPlain(login) || !['ok', 'expired', 'logged_out'].includes(login.state) || !isTime(login.checked_at)) continue
    if (login.since !== undefined && !isTime(login.since)) continue
    if (provider === 'claude' && login.expires_at !== undefined && !isTime(login.expires_at)) continue
    out[provider] = { state: login.state, checked_at: login.checked_at }
    if (login.state !== 'ok' && login.since !== undefined) out[provider].since = login.since
    if (provider === 'claude' && login.expires_at !== undefined) out[provider].expires_at = login.expires_at
  }
  return Object.keys(out).length ? out : null
}

export function sanitizeBoxStatus(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const activity = sanitizeSpawnActivity(raw.activity)
  const limits = sanitizeSpawnLimits(raw.limits)
  const disk = sanitizeSpawnDisk(raw.disk)
  const vitals = sanitizeBoxVitals(raw.vitals)
  const defaults = sanitizeBoxDefaults(raw.defaults)
  const plugins = sanitizeBoxPlugins(raw.plugins)
  let account = null
  if (raw.account && typeof raw.account === 'object' && !Array.isArray(raw.account)
    && typeof raw.account.email === 'string' && raw.account.email.length <= ACCOUNT_EMAIL_CAP) {
    const email = sanitizePeerText(raw.account.email, ACCOUNT_EMAIL_CAP)
    // org_id (optional): the Claude organisation the login is in. A
    // malformed one is dropped, the email kept.
    const org = accountField(raw.account.org_id, ACCOUNT_ID_CAP)
    if (email) account = { email, ...(org ? { org_id: org } : {}) }
  }
  const logins = sanitizeBoxLogins(raw.logins)
  const codexAccount = sanitizeCodexAccount(raw.codex_account)
  if (!activity && !limits && !disk && !account && !vitals && !defaults && !plugins && !codexAccount && !logins) return null
  return {
    ...(activity ? { activity } : {}),
    ...(limits ? { limits } : {}),
    ...(disk ? { disk } : {}),
    ...(account ? { account } : {}),
    ...(codexAccount ? { codex_account: codexAccount } : {}),
    ...(logins ? { logins } : {}),
    ...(vitals ? { vitals } : {}),
    ...(defaults ? { defaults } : {}),
    ...(plugins ? { plugins } : {}),
  }
}

// Defaults block (matron-bridge docs/specs/box-defaults.md): what a new
// session on the box starts with, as the bridge resolves it — the journal's
// box defaults, else its own env — and `source`, which of the two it was.
// Agent required (a bridge always knows its own); model a plain token of a
// Claude alias or a Codex id (`[1m]` allowed); effort a short lowercase word
// (Codex has levels Claude lacks, so not the /defaults list). All-or-nothing
// like the other blocks: nulls are kept so readers see one shape.
const BOX_MODEL_RE = /^[A-Za-z0-9._[\]-]{1,64}$/
const BOX_EFFORT_RE = /^[a-z]{1,16}$/
const BOX_SOURCE_RE = /^[a-z_]{1,32}$/

export function sanitizeBoxDefaults(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  if (raw.agent !== 'claude' && raw.agent !== 'codex') return null
  const model = raw.model ?? null
  const effort = raw.effort ?? null
  if (model !== null && (typeof model !== 'string' || !BOX_MODEL_RE.test(model))) return null
  if (effort !== null && (typeof effort !== 'string' || !BOX_EFFORT_RE.test(effort))) return null
  if (raw.source != null && (typeof raw.source !== 'string' || !BOX_SOURCE_RE.test(raw.source))) return null
  return { agent: raw.agent, model, effort, ...(raw.source != null ? { source: raw.source } : {}) }
}

export function sanitizeSpawnLimits(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  if (!Number.isInteger(raw.as_of) || raw.as_of <= 0 || raw.as_of > AS_OF_MAX_MS) return null
  if (!Array.isArray(raw.lines)) return null
  const lines = []
  for (const l of raw.lines.slice(0, LIMITS_MAX_LINES)) {
    if (!l || typeof l !== 'object') return null
    if (typeof l.id !== 'string' || !l.id || l.id.length > LIMIT_STR_CAP) return null
    if (typeof l.label !== 'string' || !l.label || l.label.length > LIMIT_STR_CAP) return null
    if (!Number.isInteger(l.percent) || l.percent < 0 || l.percent > 1000) return null
    const id = sanitizePeerText(l.id, LIMIT_STR_CAP)
    const label = sanitizePeerText(l.label, LIMIT_STR_CAP)
    if (!id || !label) return null
    const out = { id, label, percent: l.percent }
    if (l.resets !== undefined) {
      if (typeof l.resets !== 'string' || l.resets.length > LIMIT_STR_CAP) return null
      const resets = sanitizePeerText(l.resets, LIMIT_STR_CAP)
      if (!resets) return null
      out.resets = resets
    }
    if (l.resets_at !== undefined) {
      if (typeof l.resets_at !== 'string' || l.resets_at.length > 40) return null
      const resets_at = sanitizePeerText(l.resets_at, 40)
      if (!resets_at) return null
      out.resets_at = resets_at
    }
    lines.push(out)
  }
  // Per-provider sample times (optional, newer bridges): `claude.as_of` and
  // `codex.as_of` say when THAT provider's lines were read. `as_of` above is
  // the oldest of them, kept for older readers. A malformed one is dropped
  // on its own — readers fall back to `as_of` — never the whole block.
  const out = { as_of: raw.as_of, lines }
  for (const provider of LIMIT_PROVIDERS) {
    const p = raw[provider]
    if (p && typeof p === 'object' && !Array.isArray(p) && Number.isInteger(p.as_of) && p.as_of > 0 && p.as_of <= AS_OF_MAX_MS) {
      out[provider] = { as_of: p.as_of }
    }
  }
  return out
}

const LIMIT_PROVIDERS = ['claude', 'codex']

// The time a limits block's lines from `provider` ('claude' | 'codex') were
// read: the provider's own as_of when the bridge reported one, else the
// block's combined (deprecated) as_of. NaN when neither is a number.
export function limitsAsOf(limits, provider) {
  const own = limits?.[provider]?.as_of
  if (Number.isFinite(own)) return own
  return Number.isFinite(limits?.as_of) ? limits.as_of : NaN
}

// Which provider a limits line belongs to: Codex's ids start with "codex:".
export const limitLineProvider = (l) => (typeof l?.id === 'string' && l.id.startsWith('codex:') ? 'codex' : 'claude')
