// The Journal owns the intake, prerequisite evidence and pending reconciliation
// together. A wake is a request to read this state and carries no authority.
import { createHash } from 'node:crypto'
import { boundedSubject, hasActiveKey } from './approval-keys.js'
import { getCoordinatorConvoId } from './coordinator.js'
import { isPrivateDevice } from './db.js'
import { createItem, updateItem, validateItemFields, getItem, closeItem, resolveStepUp } from './items.js'
import { createMission, ORIGIN_SIEVE, validateMissionFields } from './missions.js'
import { createProject, getProject } from './projects.js'
import { filteredAgent, privateOwnedConvo, privateProject } from './privacy.js'
import { verifySaid } from './said.js'
import { normalizeCauses, parseCauses } from './ask-causes.js'
import { resolveAskCause } from './ask-cause.js'
import { integrationInLineage } from './cause-hops.js'

const KEY = /^[a-z0-9][a-z0-9-]{0,39}$/
const SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/
const PR = /^https:\/\/github\.com\/([a-z0-9_.-]+)\/([a-z0-9_.-]+)\/pull\/([1-9][0-9]*)$/i
const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/
const BATCH_MAX = 24
const PLAN_MAX = 96
const CAPACITY_DELAY_MS = 5 * 60_000
const APPROVE = 'Approve merge'
const DECLINE = 'Decline'

const fail = (status, error) => { throw Object.assign(new Error(error), { continuationStatus: status }) }
const object = (v) => v != null && typeof v === 'object' && !Array.isArray(v)
const positive = (v) => Number.isSafeInteger(v) && v > 0
const present = (v) => typeof v === 'string' && v.length > 0
const sha = (v) => typeof v === 'string' && SHA.test(v)

function normalizePlan(body) {
  const { project, outcomes } = body
  const p = object(project) ? validateMissionFields({ title: project.title, body: project.body }) : null
  if (!positive(project) && !p?.ok) fail(400, 'invalid_project')
  if (!Array.isArray(outcomes) || !outcomes.length || outcomes.length > BATCH_MAX) fail(400, 'invalid_outcomes')
  const all = new Map()
  let checkCount = 0
  let edgeCount = 0
  for (const row of outcomes) {
    if (!object(row) || typeof row.key !== 'string' || !KEY.test(row.key) || all.has(row.key)) fail(400, 'invalid_outcome_key')
    const v = validateMissionFields({ title: row.title, name: row.name, body: row.body })
    if (!v.ok) fail(400, 'invalid_outcome')
    const checks = new Map()
    const checkRows = row.checks ?? []
    const edges = row.depends_on ?? []
    if (!Array.isArray(checkRows) || checkRows.length > BATCH_MAX || !Array.isArray(edges) || edges.length > BATCH_MAX) fail(400, 'invalid_outcome')
    checkCount += checkRows.length
    edgeCount += edges.length
    if (checkCount > PLAN_MAX || edgeCount > PLAN_MAX) fail(400, 'intake_too_large')
    for (const check of checkRows) {
      if (!object(check) || typeof check.key !== 'string' || !KEY.test(check.key) || checks.has(check.key)) fail(400, 'invalid_check_key')
      const valid = validateItemFields({ title: check.title, body: check.body })
      if (!valid.ok) fail(400, 'invalid_check')
      checks.set(check.key, { key: check.key, title: valid.value.title, body: valid.value.body ?? '' })
    }
    const seen = new Set()
    const depends_on = edges.map((edge) => {
      if (!object(edge) || typeof edge.outcome !== 'string' || !KEY.test(edge.outcome)) fail(400, 'invalid_dependency')
      const task = edge.gate === 'task_done'
      if (task ? typeof edge.check !== 'string' || !KEY.test(edge.check) : edge.gate !== 'pr_merged' || edge.check !== undefined) fail(400, 'invalid_dependency')
      const key = `${edge.outcome}:${edge.gate}:${edge.check ?? ''}`
      if (seen.has(key)) fail(400, 'duplicate_dependency')
      seen.add(key)
      return { outcome: edge.outcome, gate: edge.gate, ...(task ? { check: edge.check } : {}) }
    })
    all.set(row.key, { key: row.key, title: v.value.title, name: v.value.name ?? null, body: v.value.body ?? '', checks, depends_on })
  }
  const visited = new Set()
  const active = new Set()
  function visit(key) {
    if (visited.has(key)) return
    if (active.has(key)) fail(400, 'dependency_cycle')
    active.add(key)
    for (const edge of all.get(key).depends_on) {
      const target = all.get(edge.outcome)
      if (!target || (edge.gate === 'task_done' && !target.checks.has(edge.check))) fail(400, 'invalid_dependency_reference')
      visit(edge.outcome)
    }
    active.delete(key)
    visited.add(key)
  }
  for (const key of all.keys()) visit(key)
  return {
    project: p ? { title: p.value.title, body: p.value.body ?? '' } : project,
    outcomes: [...all.values()].map(({ checks, ...row }) => ({ ...row, checks: [...checks.values()] })),
  }
}

function requireConversation(db, who, convoId) {
  if (who.kind !== 'agent') fail(403, 'agent_required')
  if (!present(convoId)) fail(400, 'invalid_conversation')
  const owned = db.prepare(`SELECT 1 FROM conversations WHERE id=? AND owner_user_id=? AND agent_device_id=? AND parent_convo_id IS NULL`)
    .get(convoId, who.userId, who.deviceId)
  if (!owned) fail(404, 'not_found')
}

function requireCoordinator(db, who, convoId) {
  requireConversation(db, who, convoId)
  if (getCoordinatorConvoId(db, who.userId) !== convoId) fail(403, 'not_coordinator')
}

function samePrivacy(db, left, right) {
  return privateOwnedConvo(db, left) === privateOwnedConvo(db, right)
}

function createMissionItem(db, who, convoId, missionId, fields) {
  const { item } = createItem(db, {
    userId: who.userId, originConvoId: convoId, originDeviceId: who.deviceId, createdBy: 'agent', ...fields,
  })
  return updateItem(db, { userId: who.userId, itemId: item.id, missionId, fields: {} })
}

function registerProject(db, userId, projectId) {
  db.prepare('INSERT OR IGNORE INTO project_continuation(project_id,user_id) VALUES(?,?)').run(projectId, userId)
  markProjectContinuation(db, userId, projectId)
}

export function markProjectContinuation(db, userId, projectId) {
  db.prepare(`UPDATE project_continuation SET generation=generation+1, next_attempt_at=0, waiting_capacity=0
    WHERE user_id=? AND project_id=?`).run(userId, projectId)
}

export function markMissionContinuation(db, userId, missionId) {
  const projectId = db.prepare(`SELECT m.project_id FROM missions m JOIN mission_continuation mc ON mc.mission_id=m.id AND mc.user_id=m.user_id
    WHERE m.user_id=? AND m.id=?`).get(userId, missionId)?.project_id
  if (projectId) markProjectContinuation(db, userId, projectId)
}

export function moveProjectContinuation(db, userId, sourceId, targetId) {
  if (!db.prepare('SELECT 1 FROM project_continuation WHERE user_id=? AND project_id=?').get(userId, sourceId)) return
  if (privateProject(db, getProject(db, userId, sourceId)) !== privateProject(db, getProject(db, userId, targetId))) fail(409, 'continuation_privacy')
  db.prepare('DELETE FROM project_continuation WHERE user_id=? AND project_id=?').run(userId, sourceId)
  registerProject(db, userId, targetId)
}

export function managedMission(db, userId, missionId) {
  return !!db.prepare('SELECT 1 FROM mission_continuation WHERE mission_id=? AND user_id=?').get(missionId, userId)
}

function itemGate(db, itemId) {
  return db.prepare('SELECT mission_id,active,merged_at FROM mission_merge_gates WHERE item_id=?').get(itemId)
}

function itemPrerequisite(db, itemId) {
  return db.prepare('SELECT prerequisite_mission_id AS mission_id FROM mission_prerequisites WHERE check_item_id=? LIMIT 1').get(itemId)
}

export function assertContinuationItemUpdate(db, row, fields, missionId) {
  const gate = itemGate(db, row.id)
  if (gate && ['title', 'body', 'actions', 'multi_select', 'subject', 'step_up'].some((key) => fields[key] !== undefined)) {
    throw new Error('continuation_item_locked')
  }
  if (missionId !== undefined && missionId !== row.mission_id && (gate || itemPrerequisite(db, row.id))) throw new Error('continuation_item_locked')
}

export function assertContinuationItemTap(db, row, action, asked) {
  if (action == null || asked) return
  const gate = itemGate(db, row.id)
  if (!gate) return
  if (!gate.active || gate.merged_at || (row.state === 'closed' && row.resolution !== 'answered')) throw new Error('continuation_item_locked')
  if (!row.step_up && hasActiveKey(db, row.user_id)) throw new Error('continuation_step_up_required')
}

export function markContinuationItem(db, userId, itemId, { action, wasReopened = false } = {}) {
  const gate = itemGate(db, itemId)
  if (action !== undefined) {
    if (gate?.active && [APPROVE, DECLINE].includes(action)) markMissionContinuation(db, userId, gate.mission_id)
    if (!wasReopened) return
  }
  const check = itemPrerequisite(db, itemId)
  if (check || (action === undefined && gate?.active)) markMissionContinuation(db, userId, (check ?? gate).mission_id)
}

export function markContinuationQuestion(db, userId, question) {
  if (question.kind === 'question' && question.mission_id && question.consent == null) markMissionContinuation(db, userId, question.mission_id)
}

// Only a single, matching user input qualifies. The general resolver can
// accept one of several inputs, which is too broad for a deferred launch.
function verifiedSource(db, who, convoId, seq, causes, now) {
  if (causes?.length !== 1 || causes[0].kind !== 'user_message') return null
  const { userId } = who
  if (integrationInLineage(db, { userId, causes, createdAt: now, convoId })) return null
  const result = resolveAskCause(db, { who, userId, causes, createdAt: now, fromConvoId: convoId })
  return result.ok && result.root.kind === 'user' && result.root.ref === `${convoId}:${seq}` ? result.root : null
}

// The Projects alert schedules a read. Only the original intake can supply
// a root, and only for a mission created in that same transaction. The
// approval itself can advance the generation, so check pending work only
// at admission. Use Journal time again when reserving the worker.
export function projectAutoRoot(db, row, { admission = true, now = Date.now() } = {}) {
  const { user_id: userId, from_device_id: deviceId, from_convo_id: convoId } = row
  if (getCoordinatorConvoId(db, userId) !== convoId) return null
  const source = db.prepare(`SELECT s.source_seq, pc.generation, pc.ack_generation
    FROM missions m JOIN mission_continuation mc ON mc.mission_id=m.id AND mc.user_id=m.user_id
    JOIN projects p ON p.id=m.project_id AND p.user_id=m.user_id
    JOIN project_sources s ON s.project_id=p.id AND s.user_id=p.user_id
    JOIN project_continuation pc ON pc.project_id=p.id AND pc.user_id=p.user_id
    JOIN conversations c ON c.id=s.source_convo_id AND c.owner_user_id=s.user_id
    JOIN devices d ON d.id=c.agent_device_id AND d.user_id=c.owner_user_id
    WHERE m.id=? AND m.user_id=? AND c.id=? AND d.id=? AND d.kind='agent' AND c.parent_convo_id IS NULL
      AND p.origin_convo_id=c.id AND m.origin_convo_id=c.id AND p.origin_device_id=d.id AND m.origin_device_id=d.id
      AND p.state='open' AND m.state='open'`).get(row.managed_mission_id, userId, convoId, deviceId)
  if (!source) return null
  const who = { kind: 'agent', userId, deviceId }
  const causes = parseCauses(row.causes)
  if (admission) {
    if (causes?.length !== 1) return null
    if (causes[0].kind !== 'alert') return verifiedSource(db, who, convoId, source.source_seq, causes, now)
    if (causes[0].ref !== 'project_continuation' || source.generation <= source.ack_generation) return null
  }
  const original = [{ kind: 'user_message', ref: `${convoId}:${source.source_seq}` }]
  return verifiedSource(db, who, convoId, source.source_seq, original, now)
}

export function createProjectIntake(db, who, body, { excludePrivateOwned = false } = {}) {
  if (!object(body) || !positive(body.source_seq)) fail(400, 'invalid_source')
  const plan = normalizePlan(body)
  const hash = createHash('sha256').update(JSON.stringify(plan)).digest('hex')
  const convoId = body.convo_id
  const { userId, deviceId } = who
  return db.transaction(() => {
    requireCoordinator(db, who, convoId)
    const said = verifySaid(db, who, { convoId, seq: body.source_seq })
    if (said.status === 404) fail(404, 'not_found')
    if (!said.body.verified) fail(403, 'unverified_source')
    const seq = said.body.seq
    const old = db.prepare('SELECT plan_hash,result FROM project_intakes WHERE user_id=? AND source_convo_id=? AND source_seq=?').get(userId, convoId, seq)
    if (old) {
      if (old.plan_hash !== hash) fail(409, 'intake_conflict')
      const result = JSON.parse(old.result)
      if (!getProject(db, userId, result.project.id, { excludePrivateOwned })) fail(404, 'not_found')
      return { ...result, duplicate: true }
    }
    const origin = { userId, deviceId, createdBy: 'agent', convoId, excludePrivateOwned }
    const project = positive(plan.project) ? getProject(db, userId, plan.project, { excludePrivateOwned })
      : createProject(db, { ...origin, ...plan.project }).project
    if (!project || privateProject(db, project) !== privateOwnedConvo(db, convoId)) fail(404, 'not_found')
    if (project.state !== 'open') fail(409, 'project_closed')
    const missions = []
    const items = []
    const outcomes = plan.outcomes.map((row) => {
      const { mission } = createMission(db, { ...origin, title: row.title, name: row.name, body: row.body, attach: false, projectId: project.id })
      db.prepare('INSERT INTO mission_continuation(mission_id,user_id) VALUES(?,?)').run(mission.id, userId)
      missions.push(mission)
      const checks = row.checks.map((check) => {
        const item = createMissionItem(db, who, convoId, mission.id, { kind: 'task', title: check.title, body: check.body })
        items.push(item)
        db.prepare('INSERT INTO mission_planned_checks(item_id,mission_id) VALUES(?,?)').run(item.id, mission.id)
        return { key: check.key, id: item.id, num: item.num }
      })
      return { key: row.key, id: mission.id, num: mission.num, checks }
    })
    const byKey = new Map(outcomes.map((row) => [row.key, row]))
    const insert = db.prepare('INSERT INTO mission_prerequisites(mission_id,prerequisite_mission_id,gate,check_item_id) VALUES(?,?,?,?)')
    for (const row of plan.outcomes) {
      for (const edge of row.depends_on) {
        const upstream = byKey.get(edge.outcome)
        const checkId = upstream.checks.find((check) => check.key === edge.check)?.id ?? null
        insert.run(byKey.get(row.key).id, upstream.id, edge.gate, checkId)
      }
    }
    const result = { project: { id: project.id, num: project.num }, outcomes }
    db.prepare('INSERT INTO project_intakes(user_id,source_convo_id,source_seq,plan_hash,result) VALUES(?,?,?,?,?)').run(userId, convoId, seq, hash, JSON.stringify(result))
    registerProject(db, userId, project.id)
    // Never infer the history of an existing project from a new citation.
    // Replays returned above cannot restore evidence invalidated by an edit.
    if (!positive(plan.project) && verifiedSource(db, who, convoId, seq, normalizeCauses(body.causes), Date.now())) {
      db.prepare('INSERT INTO project_sources(project_id,user_id,source_convo_id,source_seq) VALUES(?,?,?,?)')
        .run(project.id, userId, convoId, seq)
    }
    return { ...result, duplicate: false, missions, items }
  }).immediate()
}

function gateRow(db, userId, missionId) {
  return db.prepare(`SELECT m.id,m.num,m.state,m.project_id,m.origin_convo_id,p.state AS project_state
    FROM mission_continuation mc JOIN missions m ON m.id=mc.mission_id JOIN projects p ON p.id=m.project_id
    WHERE mc.user_id=? AND m.user_id=mc.user_id AND p.user_id=mc.user_id AND m.id=?`).get(userId, missionId)
}

function blockersFor(db, userId, mission, visibleMissionIds, excludePrivateOwned = false) {
  const edges = db.prepare(`SELECT edge.gate, m.id, m.num, m.project_id, i.num AS check_num, i.origin_convo_id AS check_owner,
      i.kind, i.state, i.resolution, i.mission_id AS check_mission_id,
      g.merged_at, g.merge_commit
    FROM mission_prerequisites edge
    LEFT JOIN missions m ON m.id=edge.prerequisite_mission_id AND m.user_id=?
    LEFT JOIN items i ON i.id=edge.check_item_id AND i.user_id=m.user_id
    LEFT JOIN mission_merge_gates g ON g.mission_id=m.id AND g.active=1
    WHERE edge.mission_id=? ORDER BY m.num,i.num`).all(userId, mission.id)
  const blocked = []
  for (const edge of edges) {
    if (edge.project_id !== mission.project_id || (visibleMissionIds && !visibleMissionIds.has(edge.id))) {
      blocked.push({ gate: edge.gate, reason: 'unavailable' })
    } else if (edge.gate === 'task_done') {
      if (edge.check_mission_id === edge.id && edge.kind === 'task' && edge.state === 'closed' && edge.resolution === 'done') continue
      const showCheck = edge.check_mission_id === edge.id && !(excludePrivateOwned && privateOwnedConvo(db, edge.check_owner))
      blocked.push({ gate: edge.gate, mission_num: edge.num, ...(showCheck ? { check_num: edge.check_num } : {}) })
    } else if (!edge.merged_at || !edge.merge_commit) {
      blocked.push({ gate: edge.gate, mission_num: edge.num })
    }
  }
  return blocked
}

export function managedPrerequisitesMet(db, userId, missionId) {
  const mission = gateRow(db, userId, missionId)
  return !mission || (mission.project_state === 'open' && blockersFor(db, userId, mission).length === 0)
}

function stateFor(db, userId, mission, { ignoreSpawnId = null, ignoreWorkerConvoId = null, visibleMissionIds, excludePrivateOwned = false } = {}) {
  const blockers = blockersFor(db, userId, mission, visibleMissionIds, excludePrivateOwned)
  const state = (name, reason, extra) => ({ state: name, blockers, ...(reason ? { reason } : {}), ...extra })
  if (mission.state !== 'open' || mission.project_state !== 'open') return state('closed', 'closed')
  const worker = db.prepare(`SELECT c.id,c.session_state FROM mission_conversations mc JOIN conversations c ON c.id=mc.convo_id
    WHERE mc.user_id=? AND mc.mission_id=? AND mc.ended_at IS NULL AND c.owner_user_id=mc.user_id
      AND c.parent_convo_id IS NULL AND c.id IS NOT ? ORDER BY mc.joined_at LIMIT 1`).get(userId, mission.id, ignoreWorkerConvoId)
  const attempt = db.prepare(`SELECT id,state,dispatch_attempt,child_convo_id,target_device_id,pre_start_bad_workdir FROM agent_spawn_requests
    WHERE user_id=? AND managed_mission_id=? AND id IS NOT ? ORDER BY dispatch_attempt DESC LIMIT 1`).get(userId, mission.id, ignoreSpawnId)
  if (worker && (!attempt || attempt.state === 'started' || attempt.child_convo_id !== worker.id)) {
    if (excludePrivateOwned && privateOwnedConvo(db, worker.id)) return state('blocked', 'unavailable')
    return state('assigned', 'already_assigned', { worker_convo_id: worker.id, worker_state: worker.session_state })
  }
  // Only an explicit pre-reservation folder failure establishes that a
  // corrected request can be considered without risking another worker.
  const correctable = attempt?.state === 'failed' && attempt.pre_start_bad_workdir === 1 && !attempt.child_convo_id
  if (attempt && !correctable) {
    const name = attempt.state === 'awaiting_user' ? 'awaiting_user' : attempt.state === 'approved' ? 'launching' : 'stopped'
    const child = attempt.child_convo_id && (!excludePrivateOwned || !isPrivateDevice(db, attempt.target_device_id))
      && !(excludePrivateOwned && privateOwnedConvo(db, attempt.child_convo_id)) ? attempt.child_convo_id : null
    const candidate = child && child === worker?.id ? { worker_convo_id: child, worker_state: worker.session_state }
      : child ? { unattached_convo_id: child } : {}
    return state(name, child ? (worker ? 'launch_unconfirmed' : 'started_unattached') : attempt.state, {
      attempt: attempt.dispatch_attempt, spawn_id: attempt.id, ...candidate,
    })
  }
  // A question blocks only the mission it was filed on. This is separate
  // from merge verification and cannot satisfy anything downstream.
  const question = db.prepare(`SELECT 1 FROM items WHERE user_id=? AND mission_id=? AND kind='question'
    AND state='open' AND awaiting='user' AND consent IS NULL
    AND NOT EXISTS (SELECT 1 FROM mission_merge_gates g WHERE g.item_id=items.id AND g.active=0) LIMIT 1`).get(userId, mission.id)
  if (question) return state('blocked', 'user_question_pending')
  if (blockers.length) return state('blocked', 'prerequisite_pending')
  return state('ready', correctable ? 'bad_workdir' : null, { attempt: correctable ? attempt.dispatch_attempt + 1 : 1 })
}

// Called again with the exact ask excluded at consent and just before a start.
export function managedDispatchGate(db, userId, missionId, opts) {
  const mission = gateRow(db, userId, missionId)
  if (!mission) return null
  const state = stateFor(db, userId, mission, opts)
  return { ok: state.state === 'ready', ...state }
}

function activeMergeGate(db, missionId) {
  return db.prepare(`SELECT g.*,i.num,i.origin_convo_id AS item_owner,i.state AS item_state,i.resolution,i.step_up FROM mission_merge_gates g JOIN items i ON i.id=g.item_id
    WHERE g.mission_id=? AND g.active=1`).get(missionId)
}

function latestMergeDecision(db, userId, itemId) {
  // Reopening, including by plain comment, clears the item's resolution.
  // A cancellation remains a barrier until a new explicit decision.
  return db.prepare(`SELECT id,kind,meta,approval,created_at,withdrawn_at FROM item_comments
    WHERE user_id=? AND item_id=? AND (
      (author='user' AND kind='comment' AND json_extract(meta,'$.reply_to') IS NULL
        AND json_extract(meta,'$.action') IN (?,?))
      OR (kind='status' AND json_extract(meta,'$.to.state')='closed'
        AND json_extract(meta,'$.to.resolution') IS NOT 'answered'))
    ORDER BY created_at DESC,rowid DESC LIMIT 1`).get(userId, itemId, APPROVE, DECLINE)
}

// A withdrawn decision is a barrier. Never fall back to an older approval,
// even when two successive decisions used the same button.
export function withdrawMergeDecision(db, userId, itemId, commentId, now) {
  const gate = itemGate(db, itemId)
  if (!gate) return null
  if (gate.active && !gate.merged_at && latestMergeDecision(db, userId, itemId)?.id === commentId) {
    const changed = db.prepare(`UPDATE items SET state='open',resolution=NULL,closed_at=NULL,awaiting='user',
      chosen_action=NULL,chosen_actions=NULL,updated_at=?
      WHERE id=? AND user_id=? AND (state='open' OR resolution='answered')`).run(now, itemId, userId)
    if (changed.changes) {
      // A parked handover must return to this fresh question on settlement.
      // Withdrawing the tap edits history, so there is no newer reply to detect.
      db.prepare(`UPDATE item_handovers SET prior_awaiting='user'
        WHERE user_id=? AND item_id=? AND state='awaiting_user'`).run(userId, itemId)
      markMissionContinuation(db, userId, gate.mission_id)
      return { restored: true }
    }
  }
  return { restored: false }
}

function approvalFor(db, userId, gate) {
  if (gate.item_state === 'closed' && gate.resolution !== 'answered') return { state: 'unavailable' }
  const tap = latestMergeDecision(db, userId, gate.item_id)
  if (tap?.kind === 'comment' && tap.withdrawn_at == null) {
    if (JSON.parse(tap.meta).action === DECLINE) return { state: 'declined' }
    if (!hasActiveKey(db, userId) || tap.approval != null) return { state: 'approved', at: tap.created_at }
  }
  return { state: gate.item_state === 'open' ? 'pending' : 'unavailable' }
}

function mergeDetail(db, userId, gate) {
  return {
    pr: gate.pr, head: gate.head, base: gate.base, merge_owner_convo_id: gate.owner_convo_id,
    approval_item: { id: gate.item_id, num: gate.num }, approval: approvalFor(db, userId, gate).state,
    ...(gate.merged_at ? { merged_at: gate.merged_at, merge_commit: gate.merge_commit } : {}),
  }
}

export function projectContinuationDetail(db, userId, projectId, missions, { excludePrivateOwned = false } = {}) {
  const row = db.prepare('SELECT generation,ack_generation FROM project_continuation WHERE user_id=? AND project_id=?').get(userId, projectId)
  if (!row) return null
  const visibleMissionIds = new Set(missions.map(({ id }) => id))
  const managed = []
  for (const { id, num } of missions) {
    const mission = gateRow(db, userId, id)
    if (!mission) continue
    const gate = activeMergeGate(db, id)
    const maySeeGate = gate && !(excludePrivateOwned && (privateOwnedConvo(db, gate.owner_convo_id) || privateOwnedConvo(db, gate.item_owner)))
    const mergeRequired = !!db.prepare("SELECT 1 FROM mission_prerequisites WHERE prerequisite_mission_id=? AND gate='pr_merged'").get(id)
    managed.push({
      id, num, ...stateFor(db, userId, mission, { visibleMissionIds, excludePrivateOwned }),
      ...(mergeRequired ? { merge_required: true } : {}),
      ...(maySeeGate ? { merge: mergeDetail(db, userId, gate) } : {}),
    })
  }
  return managed.length ? { ...row, missions: managed } : null
}

export function pendingProjectContinuations(db, who, convoId, { excludePrivateOwned = false } = {}) {
  requireCoordinator(db, who, convoId)
  const exists = `EXISTS (SELECT 1 FROM missions m JOIN mission_continuation mc ON mc.mission_id=m.id AND mc.user_id=m.user_id
    WHERE m.project_id=p.id AND m.user_id=p.user_id ${excludePrivateOwned ? `AND ${ORIGIN_SIEVE}` : ''})`
  const rows = db.prepare(`SELECT p.id,p.num,pc.generation FROM project_continuation pc JOIN projects p ON p.id=pc.project_id
    WHERE pc.user_id=? AND p.user_id=pc.user_id AND p.state='open' AND pc.generation>pc.ack_generation AND ${exists} ORDER BY p.num`).all(who.userId)
  return rows.filter(({ id }) => getProject(db, who.userId, id, { excludePrivateOwned }))
}

function ensureGateMission(db, who, projectId, num, convoId) {
  if (!positive(num)) fail(400, 'invalid_mission')
  const id = db.prepare('SELECT id FROM missions WHERE user_id=? AND project_id=? AND num=?').get(who.userId, projectId, num)?.id
  const mission = id && gateRow(db, who.userId, id)
  if (!mission || !samePrivacy(db, mission.origin_convo_id, convoId)) fail(404, 'not_found')
  if (mission.project_state !== 'open') fail(409, 'project_closed')
  return mission
}

function mergeScope(body) {
  const match = typeof body.pr === 'string' && body.pr.length <= 200 ? PR.exec(body.pr) : null
  if (!match || ['.', '..'].includes(match[1]) || ['.', '..'].includes(match[2]) || !sha(body.head)
    || typeof body.base !== 'string' || !body.base || body.base.length > 200 || /[\s\u0000-\u001f\u007f]/u.test(body.base)) fail(400, 'invalid_pr_scope')
  return { pr: match[0].toLowerCase(), head: body.head, base: body.base }
}

function sameScope(scope, gate) {
  return scope.pr === gate.pr && scope.head === gate.head && scope.base === gate.base
}

function bindMergeGate(db, who, projectId, body) {
  const convoId = body.convo_id
  requireCoordinator(db, who, convoId)
  const mission = ensureGateMission(db, who, projectId, body.mission, convoId)
  const { pr, head, base } = mergeScope(body)
  const mergeOwner = body.merge_owner_convo_id
  if (!present(mergeOwner) || mergeOwner === convoId) fail(400, 'invalid_merge_owner')
  const owned = db.prepare(`SELECT d.id FROM conversations c JOIN devices d ON d.id=c.agent_device_id AND d.user_id=c.owner_user_id
    WHERE c.id=? AND c.owner_user_id=? AND c.parent_convo_id IS NULL AND d.kind='agent'`).get(mergeOwner, who.userId)
  if (!owned || !samePrivacy(db, mission.origin_convo_id, mergeOwner)) fail(404, 'not_found')
  if (!db.prepare("SELECT 1 FROM mission_prerequisites WHERE prerequisite_mission_id=? AND gate='pr_merged'").get(mission.id)) fail(409, 'no_merge_dependency')
  const gate = activeMergeGate(db, mission.id)
  if (gate && !samePrivacy(db, gate.item_owner, convoId)) fail(404, 'not_found')
  const subject = boundedSubject({ op: 'merge', pr, head, base })
  if (gate && sameScope({ pr, head, base }, gate) && gate.owner_convo_id === mergeOwner && gate.owner_device_id === owned.id) {
    // An account can enroll a key while the question is open. Refresh its
    // existing question instead of making a second ask for the same scope.
    let updatedItem
    if (!gate.step_up && gate.item_state === 'open' && hasActiveKey(db, who.userId)) {
      db.prepare('UPDATE items SET step_up=1,subject=?,awaiting=?,updated_at=? WHERE id=?').run(JSON.stringify(subject), 'user', Date.now(), gate.item_id)
      updatedItem = getItem(db, who.userId, gate.item_id)
    }
    return { approval_item: { id: gate.item_id, num: gate.num }, duplicate: true, updatedItem }
  }
  if (gate?.merged_at) fail(409, 'already_merged')
  // Rebinding retires the old signature even if the PR subsequently goes
  // back to this head. An exact active binding is the only replayable ask.
  if (db.prepare(`SELECT 1 FROM mission_merge_gates g JOIN mission_continuation mc ON mc.mission_id=g.mission_id
    WHERE mc.user_id=? AND g.active=1 AND g.mission_id<>? AND g.pr=? AND g.head=? AND g.base=?`).get(who.userId, mission.id, pr, head, base)) fail(409, 'pr_scope_already_used')
  let cancelled
  if (gate) {
    db.prepare('UPDATE mission_merge_gates SET active=0 WHERE item_id=?').run(gate.item_id)
    cancelled = closeItem(db, { userId: who.userId, itemId: gate.item_id, resolution: 'cancelled', author: 'agent', deviceId: who.deviceId, convoId })
  }
  const item = createMissionItem(db, who, convoId, mission.id, {
    kind: 'question', title: 'Approve pull request merge?', awaiting: 'user', actions: [APPROVE, DECLINE], isPrivate: true,
    body: `Approve merging ${pr} into ${base} with head ${head}. The assigned merge owner will apply this decision after review.`,
    ...resolveStepUp(db, who.userId, { step_up: true, subject }),
  })
  db.prepare('INSERT INTO mission_merge_gates(item_id,mission_id,pr,head,base,owner_convo_id,owner_device_id,active) VALUES(?,?,?,?,?,?,?,1)')
    .run(item.id, mission.id, pr, head, base, mergeOwner, owned.id)
  markProjectContinuation(db, who.userId, projectId)
  return { approval_item: { id: item.id, num: item.num }, duplicate: false, item, cancelled }
}

function recordMerge(db, who, projectId, body) {
  const convoId = body.convo_id
  requireConversation(db, who, convoId)
  const mission = ensureGateMission(db, who, projectId, body.mission, convoId)
  const gate = activeMergeGate(db, mission.id)
  if (gate && !samePrivacy(db, gate.item_owner, convoId)) fail(404, 'not_found')
  if (!gate || gate.owner_convo_id !== convoId || gate.owner_device_id !== who.deviceId) fail(403, 'not_merge_owner')
  const scope = mergeScope(body)
  if (!sameScope(scope, gate)) fail(409, 'pr_scope_changed')
  if (body.state !== 'MERGED' || !sha(body.merge_commit) || typeof body.merged_at !== 'string' || !ISO_TIME.test(body.merged_at)) fail(400, 'merge_not_verified')
  const at = Date.parse(body.merged_at)
  if (!Number.isFinite(at) || at > Date.now() + 60_000) fail(400, 'invalid_merge_time')
  const merged_at = new Date(at).toISOString()
  const result = { ...scope, merged_at, merge_commit: body.merge_commit }
  if (gate.merged_at) {
    if (gate.merged_at !== merged_at || gate.merge_commit !== body.merge_commit) fail(409, 'merge_conflict')
    return { ...result, duplicate: true }
  }
  const approval = approvalFor(db, who.userId, gate)
  // GitHub reports whole seconds. A report that provides finer precision
  // must still follow the approval at that precision.
  const earliest = body.merged_at.includes('.') ? approval.at : Math.floor(approval.at / 1000) * 1000
  if (approval.state !== 'approved' || at < earliest) fail(409, 'merge_approval_required')
  db.prepare('UPDATE mission_merge_gates SET merged_at=?,merge_commit=? WHERE item_id=?').run(merged_at, body.merge_commit, gate.item_id)
  const closed = closeItem(db, { userId: who.userId, itemId: gate.item_id, resolution: 'answered', author: 'agent', deviceId: who.deviceId, convoId })
  markProjectContinuation(db, who.userId, projectId)
  return { ...result, duplicate: false, closed }
}

function ackContinuation(db, who, projectId, body) {
  requireCoordinator(db, who, body.convo_id)
  if (!positive(body.generation) || (body.capacity_wait !== undefined && typeof body.capacity_wait !== 'boolean')) fail(400, 'invalid_generation')
  const row = db.prepare('SELECT generation,ack_generation,waiting_capacity FROM project_continuation WHERE project_id=? AND user_id=?').get(projectId, who.userId)
  if (!row) fail(404, 'not_found')
  if (body.generation > row.generation) fail(409, 'future_generation')
  if (body.generation === row.generation && body.generation > row.ack_generation) {
    if (body.capacity_wait === true) {
      db.prepare('UPDATE project_continuation SET waiting_capacity=1,next_attempt_at=? WHERE project_id=?').run(Date.now() + CAPACITY_DELAY_MS, projectId)
      row.waiting_capacity = 1
    } else {
      const sieve = filteredAgent(db, who) ? `AND ${ORIGIN_SIEVE}` : ''
      const missions = db.prepare(`SELECT m.id FROM missions m JOIN mission_continuation mc ON mc.mission_id=m.id AND mc.user_id=m.user_id
        WHERE m.user_id=? AND m.project_id=? AND m.state='open' ${sieve}`).all(who.userId, projectId)
      if (missions.some(({ id }) => managedDispatchGate(db, who.userId, id)?.ok)) fail(409, 'dispatch_still_ready')
      db.prepare('UPDATE project_continuation SET ack_generation=?,waiting_capacity=0,next_attempt_at=0 WHERE project_id=?').run(body.generation, projectId)
      row.ack_generation = body.generation
      row.waiting_capacity = 0
    }
  }
  return { ...row, waiting_capacity: !!row.waiting_capacity }
}

export function applyProjectContinuation(db, who, projectId, body) {
  if (!object(body)) fail(400, 'invalid_operation')
  return db.transaction(() => {
    if (body.op === 'ack') return ackContinuation(db, who, projectId, body)
    if (body.op === 'bind_pr') return bindMergeGate(db, who, projectId, body)
    if (body.op === 'record_merge') return recordMerge(db, who, projectId, body)
    return fail(400, 'invalid_operation')
  }).immediate()
}
