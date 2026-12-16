import { createHash, randomUUID } from 'node:crypto'
import { normaliseAgent } from './box-defaults.js'
import { getCoordinatorConvoId } from './coordinator.js'
import { deviceFeatures, deviceLocked, isPrivateDevice } from './db.js'
import { isUserOnlySpawn } from './consent.js'
import { getMission } from './missions.js'
import { getProject } from './projects.js'
import { isPanicLocked } from './panic.js'
import { PEER_NAME_CAP, sanitizePeerText } from './peer-text.js'
import { privateOwnedConvo, privateProject } from './privacy.js'

const MAX_ENTRIES = 96
export const MANAGED_LAUNCH_CLAIM = 'managed_launch_claim_v2'

// Both claim versions implement start_managed and reserve before opening
// a turn. Only v2 enforces the runtime choices required for a grant.
export function managedStartFeature(db, hub, userId, deviceId) {
  const target = hub.rpcTarget(userId, deviceId)
  const features = target ? target.features : deviceFeatures(db, deviceId)
  return features?.find((name) => name === MANAGED_LAUNCH_CLAIM || name === 'managed_launch_claim')
}

export const launchError = (status, error) => { throw Object.assign(new Error(error), { continuationStatus: status }) }
const positive = (v) => Number.isSafeInteger(v) && v > 0
export const projectLaunchVersion = (db, id) => db.prepare('SELECT version FROM project_launch_versions WHERE project_id=?').get(id)?.version ?? 0
const proposalKey = (entry) => JSON.stringify([entry.mission_id, entry.target_device_id])
const activeGrant = (db, id) => db.prepare('SELECT * FROM project_launch_grants WHERE project_id=? AND retired_at IS NULL').get(id)

function bumpVersion(db, id) {
  db.prepare(`INSERT INTO project_launch_versions(project_id,version) VALUES(?,1)
    ON CONFLICT(project_id) DO UPDATE SET version=version+1`).run(id)
  return projectLaunchVersion(db, id)
}

const optionCaps = { topic: 200, model: 64, effort: 16 }

// The preview and dispatch store the same values. Preserve the literal
// worker prompt and directory, including significant spaces and newlines
// in the prompt. Descriptive options use the ordinary spawn normalization.
export function managedLaunchScope(input) {
  if (!input || !positive(input.target_device_id)
    || typeof input.workdir !== 'string' || !input.workdir.trim() || input.workdir.length > 1024 || /[\u0000-\u001f\u007f]/.test(input.workdir)
    || typeof input.task !== 'string' || !input.task.trim() || input.task.length > 2000 || input.task.includes('\0')
    || (input.link != null && typeof input.link !== 'boolean')) return null
  const agent = normaliseAgent(input.agent ?? null)
  if (agent === undefined) return null
  const scope = { workdir: input.workdir, task: input.task, agent }
  for (const [key, cap] of Object.entries(optionCaps)) {
    if (input[key] != null && (typeof input[key] !== 'string' || input[key].length > cap)) return null
    scope[key] = sanitizePeerText(input[key], cap)
  }
  return { ...scope, link: input.link === true }
}

function storedScope(row) {
  const { workdir, task, agent, topic, model, effort, link } = row
  return { workdir, task, agent: agent || null, topic: topic || '', model: model || '', effort: effort || '', link: !!link }
}

function launchPolicy(db, userId, row) {
  if (row.link) return 'linked'
  if (isPanicLocked(db, userId)) return 'account_locked'
  const ownAgent = db.prepare("SELECT 1 FROM devices WHERE id=? AND user_id=? AND kind='agent'")
  const source = row.source_device_id
  const target = row.target_device_id
  const convo = db.prepare(`SELECT 1 FROM conversations WHERE id=? AND owner_user_id=?
    AND agent_device_id=? AND parent_convo_id IS NULL`).get(row.source_convo_id, userId, source)
  if (!ownAgent.get(source, userId) || !ownAgent.get(target, userId) || !convo
    || getCoordinatorConvoId(db, userId) !== row.source_convo_id) return 'unavailable'
  const fromPrivate = isPrivateDevice(db, source)
  const targetPrivate = isPrivateDevice(db, target)
  if (targetPrivate && !fromPrivate) return 'unavailable'
  const visibility = { excludePrivateOwned: !fromPrivate || !targetPrivate }
  const project = getProject(db, userId, row.project_id, visibility)
  if (project?.state !== 'open' || privateProject(db, project) !== privateOwnedConvo(db, row.source_convo_id)) return 'unavailable'
  const mission = getMission(db, userId, row.mission_id, visibility)
  if (mission?.state !== 'open' || mission.project_id !== row.project_id) return 'unavailable'
  if (isUserOnlySpawn(db, userId, { from_device_id: source, target_device_id: target })) return 'user_only'
  // An unlock window authorizes the client that opened it. A project
  // grant does not acquire that client's box authority.
  if ([source, target].some((id) => {
    const lock = deviceLocked(db, id)
    return lock?.on || lock?.until != null || lock?.lockdown_until != null
  })) return 'box_locked'
  if (!deviceFeatures(db, target)?.includes(MANAGED_LAUNCH_CLAIM)) return 'bridge_upgrade'
  return null
}

function proposalRows(db, projectId, userId) {
  return db.prepare(`SELECT p.*, m.num AS mission_num, d.name AS target_name
    FROM project_launch_proposals p
    JOIN missions m ON m.id=p.mission_id AND m.project_id=p.project_id AND m.user_id=?
    LEFT JOIN devices d ON d.id=p.target_device_id AND d.user_id=m.user_id AND d.kind='agent'
    WHERE p.project_id=? ORDER BY m.num,p.target_device_id`).all(userId, projectId)
}

function preview(db, userId, row) {
  const scope = JSON.parse(row.scope)
  const reason = launchPolicy(db, userId, { ...row, ...scope })
  return {
    mission_id: row.mission_id, mission_num: row.mission_num, revision: row.revision,
    target_device_id: row.target_device_id, target_name: sanitizePeerText(row.target_name, PEER_NAME_CAP),
    ...scope, eligible: !reason, ...(reason && { ineligible_reason: reason }),
  }
}

export function proposeLaunches(db, who, projectId, body) {
  const { userId, deviceId } = who
  const project = getProject(db, userId, projectId, { excludePrivateOwned: !isPrivateDevice(db, deviceId) })
  if (!project || privateProject(db, project) !== privateOwnedConvo(db, body.convo_id)) {
    launchError(404, 'not_found')
  }
  if (project.state !== 'open') launchError(409, 'project_closed')
  if (!Array.isArray(body.launches) || !body.launches.length || body.launches.length > MAX_ENTRIES) launchError(400, 'invalid_launches')
  const seen = new Set()
  const upsert = db.prepare(`INSERT INTO project_launch_proposals(project_id,mission_id,target_device_id,source_convo_id,source_device_id,scope,revision)
    VALUES(?,?,?,?,?,?,1) ON CONFLICT(project_id,mission_id,target_device_id) DO UPDATE SET
      scope=excluded.scope, source_convo_id=excluded.source_convo_id, source_device_id=excluded.source_device_id, revision=revision+1
    WHERE scope IS NOT excluded.scope OR source_convo_id IS NOT excluded.source_convo_id OR source_device_id IS NOT excluded.source_device_id`)
  for (const input of body.launches) {
    const scope = managedLaunchScope(input)
    if (!scope || !positive(input.mission)) launchError(400, 'invalid_launch')
    const target = db.prepare("SELECT private FROM devices WHERE id=? AND user_id=? AND kind='agent'").get(input.target_device_id, userId)
    if (!target || (target.private && !isPrivateDevice(db, deviceId))) launchError(404, 'not_found')
    const excludePrivateOwned = !isPrivateDevice(db, deviceId) || !target.private
    const mission = getMission(db, userId, input.mission, { excludePrivateOwned })
    if (!mission || mission.project_id !== projectId || !db.prepare('SELECT 1 FROM mission_continuation WHERE mission_id=?').get(mission.id)) {
      launchError(404, 'not_found')
    }
    if (mission.state !== 'open') launchError(409, 'mission_closed')
    const key = proposalKey({ mission_id: mission.id, target_device_id: input.target_device_id })
    if (seen.has(key)) launchError(400, 'duplicate_launch')
    seen.add(key)
    upsert.run(projectId, mission.id, input.target_device_id, body.convo_id, deviceId, JSON.stringify(scope))
  }
  return { proposals: coordinatorLaunchProposals(db, who, projectId, body.convo_id) }
}

export function coordinatorLaunchProposals(db, who, projectId, convoId) {
  if (who.kind !== 'agent' || !convoId || getCoordinatorConvoId(db, who.userId) !== convoId) return undefined
  const owner = db.prepare('SELECT agent_device_id,parent_convo_id FROM conversations WHERE id=? AND owner_user_id=?').get(convoId, who.userId)
  if (owner?.agent_device_id !== who.deviceId || owner.parent_convo_id != null) return undefined
  if (!db.prepare('SELECT 1 FROM project_continuation WHERE user_id=? AND project_id=?').get(who.userId, projectId)) return undefined
  const sourcePrivate = isPrivateDevice(db, who.deviceId)
  return proposalRows(db, projectId, who.userId)
    .filter((r) => r.source_convo_id === convoId && r.source_device_id === who.deviceId
      && (sourcePrivate || !isPrivateDevice(db, r.target_device_id))
      && getMission(db, who.userId, r.mission_id, { excludePrivateOwned: !sourcePrivate || !isPrivateDevice(db, r.target_device_id) }))
    .map((r) => preview(db, who.userId, r))
}

// Clients refresh project detail over HTTP. The notification carries no
// proposal, grant, or launch data and agents never receive it.
export function notifyProjectLaunchChange(hub, userId, projectId) {
  try {
    hub?.sendToClients?.(userId, { kind: 'control', op: 'project_launch_approval_changed', project_id: projectId })
  } catch (err) {
    console.error('project launch update broadcast failed', err)
  }
}

export function projectLaunchApprovalDetail(db, userId, projectId) {
  const grant = activeGrant(db, projectId)
  // Project merges flatten their redirects. Show source history on the
  // survivor without moving the grant or letting it authorize new work.
  const launches = db.prepare(`SELECT c.spawn_id,c.mission_id,c.mission_num,c.target_device_id,c.claimed_at,c.state,c.error_code,
    g.id AS grant_id,g.actor_device_id FROM project_launch_claims c JOIN project_launch_grants g ON g.id=c.grant_id
    JOIN projects p ON p.id=g.project_id AND p.user_id=g.user_id
    WHERE g.user_id=? AND (p.id=? OR p.merged_into=?) ORDER BY c.claimed_at DESC`).all(userId, projectId, projectId)
    .map(({ error_code, ...launch }) => ({ ...launch, ...(error_code && { error_code }) }))
  return {
    version: projectLaunchVersion(db, projectId),
    proposals: proposalRows(db, projectId, userId).map((r) => preview(db, userId, r)),
    grant: grant ? {
      id: grant.id, actor_device_id: grant.actor_device_id, created_at: grant.created_at,
      entries: JSON.parse(grant.entries).map(({ source_convo_id, source_device_id, ...entry }) => entry),
    } : null,
    launches,
  }
}

export function writeProjectLaunchGrant(db, who, projectId, body) {
  const { userId, deviceId } = who
  if (who.kind !== 'client') launchError(403, 'client_required')
  if (!body || !['create', 'revoke'].includes(body.op) || !Number.isSafeInteger(body.version) || body.version < 0) launchError(400, 'invalid_launch_approval')
  const now = Date.now()
  return db.transaction(() => {
    if (isPanicLocked(db, userId)) launchError(403, 'account_locked')
    if (!db.prepare("SELECT 1 FROM devices WHERE id=? AND user_id=? AND kind='client'").get(deviceId, userId)) launchError(403, 'client_required')
    const project = getProject(db, userId, projectId)
    if (!project) launchError(404, 'not_found')
    const version = projectLaunchVersion(db, projectId)
    if (body.op === 'revoke') {
      if (typeof body.grant_id !== 'string' || !body.grant_id) launchError(400, 'invalid_grant_id')
      // A replacement or panic also retires a grant. Only replay this client's
      // explicit revoke while its result is still the current version.
      if (version === body.version + 1 && db.prepare(`SELECT 1 FROM project_launch_revocations r
        JOIN project_launch_grants g ON g.id=r.grant_id
        WHERE g.project_id=? AND r.grant_id=? AND r.actor_device_id=? AND r.version=?`)
        .get(projectId, body.grant_id, deviceId, version)) {
        return { ok: true, grant_id: body.grant_id, version, duplicate: true }
      }
      if (version !== body.version || activeGrant(db, projectId)?.id !== body.grant_id) launchError(409, 'launch_approval_changed')
      db.prepare('UPDATE project_launch_grants SET retired_at=? WHERE id=?').run(now, body.grant_id)
      const revokedVersion = bumpVersion(db, projectId)
      db.prepare('INSERT INTO project_launch_revocations(grant_id,actor_device_id,version) VALUES(?,?,?)')
        .run(body.grant_id, deviceId, revokedVersion)
      return { ok: true, grant_id: body.grant_id, version: revokedVersion }
    }
    if (typeof body.idempotency_key !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(body.idempotency_key)
      || !Array.isArray(body.entries) || !body.entries.length || body.entries.length > MAX_ENTRIES) launchError(400, 'invalid_launch_approval')
    const entries = body.entries.map((entry) => {
      if (!entry || typeof entry.mission_id !== 'string' || !entry.mission_id || !positive(entry.target_device_id) || !positive(entry.revision)) {
        launchError(400, 'invalid_launch_approval')
      }
      return { mission_id: entry.mission_id, target_device_id: entry.target_device_id, revision: entry.revision }
    }).sort((a, b) => proposalKey(a).localeCompare(proposalKey(b)))
    if (new Set(entries.map(proposalKey)).size !== entries.length) launchError(400, 'duplicate_launch')
    const hash = createHash('sha256').update(JSON.stringify([body.version, entries])).digest('hex')
    const old = db.prepare('SELECT id,request_hash FROM project_launch_grants WHERE project_id=? AND actor_device_id=? AND idem_key=?')
      .get(projectId, deviceId, body.idempotency_key)
    if (old) {
      if (old.request_hash !== hash) launchError(409, 'idempotency_conflict')
      return { ok: true, grant_id: old.id, version, duplicate: true }
    }
    if (project.state !== 'open') launchError(409, 'project_closed')
    if (!db.prepare('SELECT 1 FROM project_continuation WHERE project_id=? AND user_id=?').get(projectId, userId)) {
      launchError(409, 'project_not_managed')
    }
    if (version !== body.version) launchError(409, 'launch_approval_changed')
    const proposals = new Map(proposalRows(db, projectId, userId).map((entry) => [proposalKey(entry), entry]))
    const snapshot = entries.map((entry) => {
      const row = proposals.get(proposalKey(entry))
      if (row?.revision !== entry.revision) launchError(409, 'launch_approval_changed')
      const scope = preview(db, userId, row)
      if (!scope.eligible) launchError(409, 'launch_approval_changed')
      return { ...scope, source_convo_id: row.source_convo_id, source_device_id: row.source_device_id }
    })
    const id = randomUUID()
    db.prepare('UPDATE project_launch_grants SET retired_at=? WHERE project_id=? AND retired_at IS NULL').run(now, projectId)
    db.prepare(`INSERT INTO project_launch_grants(id,project_id,user_id,actor_device_id,created_at,idem_key,request_hash,entries)
      VALUES(?,?,?,?,?,?,?,?)`).run(id, projectId, userId, deviceId, now, body.idempotency_key, hash, JSON.stringify(snapshot))
    return { ok: true, grant_id: id, version: bumpVersion(db, projectId) }
  }).immediate()
}

export function retireLaunchGrants(db, userId) {
  for (const { project_id } of db.prepare(`UPDATE project_launch_grants SET retired_at=? WHERE user_id=? AND retired_at IS NULL
    RETURNING project_id`).all(Date.now(), userId)) bumpVersion(db, project_id)
}

// Match the current proposal and an immutable snapshot, with the current
// material revision. This is used again before sending and reserving.
export function matchingLaunchGrant(db, row) {
  if (!row?.managed_mission_id) return null
  const binding = db.prepare(`SELECT p.*, m.num AS mission_num
    FROM missions m JOIN projects pr ON pr.id=m.project_id AND pr.user_id=m.user_id AND pr.state='open'
    JOIN project_launch_proposals p ON p.project_id=pr.id AND p.mission_id=m.id
    WHERE m.id=? AND m.user_id=? AND p.target_device_id=?`).get(row.managed_mission_id, row.user_id, row.target_device_id)
  if (!binding || binding.source_convo_id !== row.from_convo_id || binding.source_device_id !== row.from_device_id
    || binding.scope !== JSON.stringify(storedScope(row)) || launchPolicy(db, row.user_id, { ...binding, link: row.link })) return null
  const grant = activeGrant(db, binding.project_id)
  if (!grant || grant.user_id !== row.user_id) return null
  const entry = JSON.parse(grant.entries).find((candidate) => (
    candidate.mission_id === binding.mission_id && candidate.target_device_id === binding.target_device_id
      && candidate.revision === binding.revision
  ))
  return entry ? { grant, binding } : null
}
