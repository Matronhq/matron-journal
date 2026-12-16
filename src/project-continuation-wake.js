import { coordinatorDevice } from './consent.js'
import { getCoordinatorConvoId } from './coordinator.js'
import { isProtectedDevice } from './consent-subject.js'
import { isPrivateDevice } from './db.js'
import { isPanicLocked } from './panic.js'
import { markProjectContinuation, pendingProjectContinuations } from './project-continuation.js'
import { wakeIfOffline } from './wake.js'
import { claimParkedProjectSpawns } from './spawns.js'

const INTERVAL_MS = 30_000
const MAX_USERS_PER_PASS = 4
const MESSAGE = 'Follow the Continue project work procedure. List pending projects and check each current generation before acting.'

// Transactions that changed managed work leave a generation pending until
// the Coordinator acknowledges reconciliation. A lease bounds retries;
// a delivery receipt alone never advances the acknowledgement.
export function startProjectContinuationWake({ db, hub, broker, waker, pushPipeline, spawnStartTimeoutMs, wakeWaitMs = 0, timeoutMs = 30_000, intervalMs = INTERVAL_MS, enabled = true, log = console }) {
  const leaseMs = Math.max(intervalMs, timeoutMs + wakeWaitMs)
  let stopped = false
  let inFlight = null
  let timer = null

  function claim(now) {
    return db.transaction(() => {
      const due = db.prepare(`SELECT pc.user_id
        FROM project_continuation pc JOIN projects p ON p.id=pc.project_id
        WHERE pc.generation>pc.ack_generation AND pc.next_attempt_at<=? AND p.state='open'
        GROUP BY pc.user_id ORDER BY MIN(pc.next_attempt_at), pc.user_id LIMIT ?`).all(now, MAX_USERS_PER_PASS)
      const lease = db.prepare(`UPDATE project_continuation SET next_attempt_at=?
        WHERE user_id=? AND generation>ack_generation AND next_attempt_at<=?
        AND project_id IN (SELECT id FROM projects WHERE state='open') RETURNING project_id`)
      return due.map(({ user_id: userId }) => ({
        userId, projectIds: lease.all(now + leaseMs, userId, now).map((row) => row.project_id),
      }))
    })()
  }

  function canDeliver(userId, coord, projectIds) {
    if (stopped || !coord || isPanicLocked(db, userId) || isProtectedDevice(db, userId, coord.deviceId)) return false
    const excludePrivateOwned = !isPrivateDevice(db, coord.deviceId)
    const pending = pendingProjectContinuations(db, { kind: 'agent', userId, deviceId: coord.deviceId }, coord.convoId, { excludePrivateOwned })
    return pending.some(({ id }) => projectIds.includes(id))
  }

  async function deliver({ userId, projectIds }) {
    const target = coordinatorDevice(db, userId)
    if (!canDeliver(userId, target, projectIds)) return
    // A parked ask can become ready again after a prerequisite reopens.
    // Reconcile it during the same continuation pass as unrequested work.
    for (const projectId of projectIds) {
      claimParkedProjectSpawns({ db, hub, broker, waker, pushPipeline, spawnStartTimeoutMs, spawnWakeWaitMs: wakeWaitMs }, userId, projectId)
    }
    const waking = wakeIfOffline({ db, hub, waker }, userId, target.deviceId)
    if (waking && wakeWaitMs > 0) await hub.waitForDevice(userId, target.deviceId, wakeWaitMs)
    const current = coordinatorDevice(db, userId)
    if (current?.convoId !== target.convoId || current?.deviceId !== target.deviceId
      || !canDeliver(userId, current, projectIds)) return
    // An alert is a journal-originated scheduling signal. Unlike a routine
    // fire it cannot carry any consent envelope or resolve as user input.
    await broker.issue(hub, userId, target.deviceId, 'session_control', {
      convo_id: target.convoId, action: 'alert', from_name: 'Projects', message: MESSAGE,
    }, { timeoutMs })
  }

  function run(now = Date.now()) {
    if (stopped) return Promise.resolve()
    if (inFlight) return inFlight
    inFlight = Promise.resolve().then(async () => {
      await Promise.all(claim(now).map(async (entry) => {
        try { await deliver(entry) } catch (error) { log.error('Project continuation delivery failed', error) }
      }))
    }).catch((error) => log.error('Project continuation sweep failed', error))
      .finally(() => { inFlight = null })
    return inFlight
  }

  if (enabled) {
    void run()
    timer = setInterval(() => { void run() }, intervalMs)
    timer.unref()
  }
  return {
    run,
    async stop() {
      stopped = true
      clearInterval(timer)
      await inFlight
    },
  }
}

export function noteManagedWorkerTransition(db, userId, convoId) {
  if (getCoordinatorConvoId(db, userId) === convoId) return
  const projects = db.prepare(`SELECT DISTINCT m.project_id FROM mission_conversations mc
    JOIN conversations c ON c.id=mc.convo_id
    JOIN missions m ON m.id=mc.mission_id
    JOIN mission_continuation managed ON managed.mission_id=m.id AND managed.user_id=m.user_id
    WHERE mc.convo_id=? AND mc.ended_at IS NULL AND c.parent_convo_id IS NULL
    AND c.owner_user_id=m.user_id AND m.user_id=? AND m.state='open'`).all(convoId, userId)
  for (const { project_id: projectId } of projects) markProjectContinuation(db, userId, projectId)
}

export function noteContinuationReconnect(db, userId, deviceId) {
  const coord = coordinatorDevice(db, userId)
  if (coord?.deviceId === deviceId) {
    // A boot pass may have leased these rows just before the Bridge attached.
    db.prepare(`UPDATE project_continuation SET next_attempt_at=0
      WHERE user_id=? AND generation>ack_generation`).run(userId)
  }
  for (const { project_id: projectId } of db.prepare(`SELECT DISTINCT m.project_id FROM agent_spawn_requests s
    JOIN missions m ON m.id=s.managed_mission_id AND m.user_id=s.user_id
    JOIN project_launch_grants g ON g.project_id=m.project_id AND g.user_id=s.user_id
    WHERE s.user_id=? AND s.target_device_id=? AND s.state='awaiting_user' AND g.retired_at IS NULL`).all(userId, deviceId)) {
    markProjectContinuation(db, userId, projectId)
  }
  expediteCapacityWait(db, userId, deviceId)
}

export function expediteCapacityWait(db, userId, deviceId) {
  // A private box becoming available is relevant only to a Coordinator that
  // may see it. No wake is needed when no project is waiting for capacity.
  const coord = coordinatorDevice(db, userId)
  if (isPrivateDevice(db, deviceId) && (!coord || !isPrivateDevice(db, coord.deviceId))) return
  db.prepare(`UPDATE project_continuation SET next_attempt_at=0, waiting_capacity=0
    WHERE user_id=? AND waiting_capacity=1 AND generation>ack_generation`).run(userId)
}

export function boxCapacityImproved(before, after) {
  if (after.activity && (!before?.activity || after.activity.live_sessions < before.activity.live_sessions)) return true
  if (after.disk && (!before?.disk || after.disk.free_bytes > before.disk.free_bytes)) return true
  if (after.vitals) {
    const old = before?.vitals
    const next = after.vitals
    if (!old || next.load_1 / next.cores < old.load_1 / old.cores || next.mem_free_bytes > old.mem_free_bytes) return true
  }
  const oldLimits = new Map((before?.limits?.lines || []).map((line) => [line.id, line.percent]))
  return !!after.limits?.lines?.some((line) => oldLimits.get(line.id) == null || line.percent < oldLimits.get(line.id))
}
