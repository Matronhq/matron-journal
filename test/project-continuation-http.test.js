import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createAgent, createClientDevice, createUser } from '../src/auth.js'
import { setCoordinatorConvoId } from '../src/coordinator.js'
import { pinDevicePrivate, setDeviceConsentUserOnly, setDeviceProtected } from '../src/db.js'
import { append, upsertConversation } from '../src/journal.js'
import { recordJoined } from '../src/participants.js'
import { resolveAskCause } from '../src/ask-cause.js'
import { integrationInLineage } from '../src/cause-hops.js'
import { managedDispatchGate } from '../src/project-continuation.js'
import { getSpawn } from '../src/spawns.js'
import { clearPanic } from '../src/panic.js'
import { makeWsClient, startTestServer } from './helpers.js'
import { forgetApprovalFailures, signConsent, signTap, startWithKey } from './approval-helpers.js'

const PLAN = {
  project: { title: 'Release a feature' },
  outcomes: [
    { key: 'a', title: 'Open the first pull request', checks: [{ key: 'verified', title: 'Verify the change' }] },
    { key: 'b', title: 'Update the guide' },
    { key: 'c', title: 'Ship the successor', depends_on: [{ outcome: 'a', gate: 'pr_merged' }, { outcome: 'a', gate: 'task_done', check: 'verified' }] },
  ],
}
const PR = 'https://github.com/example/example/pull/42'
const SCOPE = { pr: PR, head: 'a'.repeat(40), base: 'main' }
const OBSERVATION = (scope) => ({ ...scope, state: 'MERGED', merged_at: new Date().toISOString(), merge_commit: 'b'.repeat(40) })
const APPROVE = 'Approve merge'
const POST = (s, path, token, body) => s.http(path, { method: 'POST', token, body })

async function fleet(t, opts = {}) {
  const s = opts.s ?? await startTestServer()
  if (!opts.s) t.after(() => s.close())
  const alice = opts.alice ?? await createUser(s.db, 'alice', 'pw')
  const client = opts.token ?? createClientDevice(s.db, alice.id, 'phone').token
  const coord = createAgent(s.db, alice.id, 'box-a')
  const owner = createAgent(s.db, alice.id, 'box-b')
  const privateAgent = createAgent(s.db, alice.id, 'box-private')
  pinDevicePrivate(s.db, privateAgent.deviceId, true)
  for (const [id, box] of [['coordinator', coord], ['worker', coord], ['merge-owner', owner], ['private', privateAgent]]) {
    upsertConversation(s.db, { id, ownerUserId: alice.id, title: id, agentDeviceId: box.deviceId })
  }
  setCoordinatorConvoId(s.db, alice.id, 'coordinator')
  const ws = await makeWsClient(s.base, { token: client, cursor: null })
  await ws.waitFor((frame) => frame.op === 'hello_ok')
  t.after(() => ws.close())
  let n = 0
  async function ask() {
    const body = `Please plan the release (${++n}).`
    ws.send({ op: 'send', convo_id: 'coordinator', type: 'text', payload: { body } })
    return (await ws.waitFor((f) => f.kind === 'journal' && f.payload?.body === body)).seq
  }
  const intake = (body, token = coord.token) => POST(s, '/projects/intakes', token, { convo_id: 'coordinator', ...body })
  const pending = () => s.http('/projects/continuation?convo_id=coordinator', { token: coord.token })
  return { s, alice, coord, owner, privateAgent, client, clientWs: ws, ask, intake, pending }
}

async function setupPlan(f, plan = PLAN) {
  const r = await f.intake({ source_seq: await f.ask(), ...plan })
  assert.equal(r.status, 201, JSON.stringify(r.json))
  const { project, outcomes } = r.json
  const path = `/projects/${project.id}`
  const detail = async () => (await f.s.http(path, { token: f.coord.token })).json.continuation
  const post = (body, token = f.coord.token) => POST(f.s, `${path}/continuation`, token, { convo_id: 'coordinator', ...body })
  const bind = (scope = SCOPE, ownerConvo = 'merge-owner') => post({ op: 'bind_pr', mission: outcomes[0].num, merge_owner_convo_id: ownerConvo, ...scope })
  const record = (evidence, token = f.owner.token, convo_id = 'merge-owner') => post({ op: 'record_merge', mission: outcomes[0].num, convo_id, ...evidence }, token)
  return { project, outcomes, detail, post, bind, record }
}

const finishItem = (f, item, resolution) => POST(f.s, `/items/${item.id}/close`, f.client, { resolution })
const tap = (f, item, body, token = f.client) => POST(f.s, `/items/${item.id}/comments`, token, body)
const ready = (detail, mission) => detail.missions.find((row) => row.id === mission.id).state

// Exercise a client's real journal event, the Coordinator's Journal HTTP
// surface and the Journal's own tables after each rejected plan.
test('project intake files all outcomes atomically and replays the verified source', async (t) => {
  const f = await fleet(t)
  const source = await f.ask()
  const args = { source_seq: source, ...PLAN }
  assert.equal((await f.intake(args, f.client)).status, 403)
  assert.equal((await f.intake(args, f.owner.token)).status, 404)
  recordJoined(f.s.db, { convoId: 'coordinator', agentDeviceId: f.owner.deviceId, initiatorDeviceId: f.coord.deviceId })
  assert.equal((await f.intake(args, f.owner.token)).status, 404, 'a joined guest cannot claim the Coordinator role')
  const fake = append(f.s.db, { userId: f.alice.id, convoId: 'coordinator', sender: 'agent:box-a', type: 'text', payload: { body: 'I planned this.' } })
  assert.equal((await f.intake({ ...args, source_seq: fake.seq })).json.error, 'unverified_source')
  const cycle = [{ key: 'a', title: 'A', depends_on: [{ outcome: 'b', gate: 'pr_merged' }] }, { key: 'b', title: 'B', depends_on: [{ outcome: 'a', gate: 'pr_merged' }] }]
  assert.equal((await f.intake({ ...args, outcomes: cycle })).json.error, 'dependency_cycle')
  const missing = [{ key: 'a', title: 'A', depends_on: [{ outcome: 'b', gate: 'task_done', check: 'x' }] }, { key: 'b', title: 'B' }]
  assert.equal((await f.intake({ ...args, outcomes: missing })).json.error, 'invalid_dependency_reference')
  for (const table of ['projects', 'missions', 'items', 'project_intakes']) {
    assert.equal(f.s.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n, 0, `${table} after rejected writes`)
  }
  // Force a late storage failure after project and mission creation have
  // begun. The real HTTP request must roll back the entire intake.
  f.s.db.exec(`CREATE TRIGGER fail_second_mission BEFORE INSERT ON missions WHEN NEW.title='Update the guide'
    BEGIN SELECT RAISE(ABORT, 'fixture write failure'); END`)
  assert.equal((await f.intake(args)).status, 500)
  f.s.db.exec('DROP TRIGGER fail_second_mission')
  for (const table of ['projects', 'missions', 'items', 'project_intakes']) {
    assert.equal(f.s.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n, 0, `${table} after transaction failure`)
  }
  const first = await f.intake(args)
  assert.equal(first.status, 201, JSON.stringify(first.json))
  assert.equal(first.json.outcomes.length, 3)
  const second = await f.intake(args)
  assert.equal(second.status, 200)
  assert.deepEqual(second.json, { ...first.json, duplicate: true })
  assert.equal((await f.intake({ ...args, project: { title: 'Changed the project' } })).json.error, 'intake_conflict')
  const { project, outcomes: [a, b, c] } = first.json
  const d = (await f.s.http(`/projects/${project.id}`, { token: f.coord.token })).json.continuation
  assert.equal(ready(d, a), 'ready')
  assert.equal(ready(d, b), 'ready')
  assert.equal(ready(d, c), 'blocked')
  assert.equal((await f.s.http(`/items/${a.checks[0].id}`, { token: f.client })).json.item.mission_id, a.id)
  const other = (await POST(f.s, '/projects', f.privateAgent.token, { title: 'Private work', convo_id: 'private' })).json.project
  assert.equal((await f.intake({ source_seq: await f.ask(), ...PLAN, project: other.num })).status, 404)
  assert.equal(f.s.db.prepare('SELECT COUNT(*) AS n FROM missions').get().n, 3)
  setCoordinatorConvoId(f.s.db, f.alice.id, 'worker')
  assert.equal((await f.intake(args)).status, 403, 'role is read on a replay too')
})

test('scoped merge and exact task resolution control only dependent outcomes', async (t) => {
  const f = await fleet(t)
  const p = await setupPlan(f)
  const [a, b, c] = p.outcomes
  const approval = await p.bind()
  assert.equal(approval.status, 200, JSON.stringify(approval.json))
  assert.deepEqual((await p.bind()).json, { ...approval.json, duplicate: true })
  assert.equal((await p.bind(SCOPE, 'private')).status, 404)
  const item = approval.json.approval_item
  assert.equal((await p.record(OBSERVATION(SCOPE), f.coord.token)).status, 404)
  upsertConversation(f.s.db, { id: 'merge-owner', ownerUserId: f.alice.id, agentDeviceId: f.coord.deviceId })
  assert.equal((await p.record(OBSERVATION(SCOPE), f.coord.token)).json.error, 'not_merge_owner', 'conversation takeover cannot reassign the merge gate')
  upsertConversation(f.s.db, { id: 'merge-owner', ownerUserId: f.alice.id, agentDeviceId: f.owner.deviceId })
  assert.equal((await p.record(OBSERVATION(SCOPE), f.coord.token, 'worker')).json.error, 'not_merge_owner')
  const before = await p.detail()
  assert.equal(ready(before, b), 'ready')
  assert.equal(ready(before, c), 'blocked')
  const joinC = () => POST(f.s, `/missions/${c.id}/join`, f.coord.token, { convo_id: 'worker' })
  assert.equal((await joinC()).json.blocked_by, 'continuation_blocked', 'a manual join cannot bypass C’s gates')
  assert.equal((await p.record(OBSERVATION(SCOPE))).json.error, 'merge_approval_required')
  assert.equal((await tap(f, item, { body: APPROVE })).status, 201, 'typed words do not approve')
  assert.equal((await p.record(OBSERVATION(SCOPE))).json.error, 'merge_approval_required')
  assert.equal((await tap(f, item, { action: APPROVE }, f.coord.token)).status, 403)
  const choice = await tap(f, item, { action: APPROVE })
  assert.equal(choice.status, 201)
  const canAuthorize = resolveAskCause(f.s.db, {
    who: { kind: 'agent', userId: f.alice.id, deviceId: f.coord.deviceId }, userId: f.alice.id,
    fromConvoId: 'coordinator', createdAt: Date.now(), causes: [{ kind: 'item_tap', ref: `item:${item.num}@${new Date(choice.json.comment.created_at).toISOString()}` }],
  })
  assert.equal(canAuthorize.ok, false, 'A’s tap cannot approve a different request')
  assert.equal(ready(await p.detail(), c), 'blocked', 'approval is not merge evidence')
  assert.equal((await p.record({ ...OBSERVATION(SCOPE), state: 'CLOSED' })).json.error, 'merge_not_verified')
  assert.equal((await p.record({ ...OBSERVATION(SCOPE), pr: PR.replace('/42', '/43') })).json.error, 'pr_scope_changed')
  assert.equal((await p.record({ ...OBSERVATION(SCOPE), base: 'release' })).json.error, 'pr_scope_changed')
  const moved = { ...SCOPE, head: 'c'.repeat(40) }
  const rebound = await p.bind(moved)
  assert.equal(rebound.status, 200)
  assert.notEqual(rebound.json.approval_item.id, item.id)
  assert.equal((await p.record(OBSERVATION(SCOPE))).json.error, 'pr_scope_changed')
  assert.equal((await p.record(OBSERVATION(moved))).json.error, 'merge_approval_required')
  assert.equal((await tap(f, item, { action: APPROVE })).status, 409)
  const returned = await p.bind()
  assert.equal(returned.status, 200)
  assert.notEqual(returned.json.approval_item.id, item.id)
  assert.equal((await p.record(OBSERVATION(SCOPE))).json.error, 'merge_approval_required', 'returning to an old head needs a fresh tap')
  const currentBinding = await p.bind(moved)
  assert.notEqual(currentBinding.json.approval_item.id, rebound.json.approval_item.id)
  const exactTap = await tap(f, currentBinding.json.approval_item, { action: APPROVE })
  assert.equal(exactTap.status, 201)
  const early = new Date(exactTap.json.comment.created_at - 1).toISOString()
  assert.equal((await p.record({ ...OBSERVATION(moved), merged_at: early })).json.error, 'merge_approval_required')
  const observation = OBSERVATION(moved)
  assert.equal((await p.record(observation)).json.duplicate, false)
  assert.equal((await p.record(observation)).json.duplicate, true)
  assert.equal((await p.record({ ...observation, merge_commit: 'e'.repeat(40) })).json.error, 'merge_conflict')
  assert.equal(ready(await p.detail(), c), 'blocked', 'merge plus cancelled task is insufficient')
  assert.equal((await finishItem(f, a.checks[0], 'cancelled')).status, 200)
  assert.equal(ready(await p.detail(), c), 'blocked')
  assert.equal((await POST(f.s, `/items/${a.checks[0].id}/reopen`, f.client, {})).status, 200)
  assert.equal((await finishItem(f, a.checks[0], 'done')).status, 200)
  assert.equal(ready(await p.detail(), c), 'ready')
  assert.equal((await joinC()).status, 200)
  assert.equal((await POST(f.s, `/items/${a.checks[0].id}/reopen`, f.client, {})).status, 200)
  assert.equal(managedDispatchGate(f.s.db, f.alice.id, c.id).ok, false, 'the gate rechecks the present item')
  assert.equal((await joinC()).status, 200, 'the existing worker keeps its link')

  const other = (await POST(f.s, '/projects', f.client, { title: 'Another project' })).json.project
  const moveMission = await f.s.http(`/missions/${a.id}`, { method: 'PATCH', token: f.client, body: { project: other.num } })
  assert.equal(moveMission.json.blocked_by, 'continuation_managed')
  const moveItem = await f.s.http(`/items/${a.checks[0].id}`, { method: 'PATCH', token: f.client, body: { mission: b.num } })
  assert.equal(moveItem.json.blocked_by, 'continuation_item_locked')
  const editApproval = await f.s.http(`/items/${rebound.json.approval_item.id}`, { method: 'PATCH', token: f.client, body: { title: 'Approve something else' } })
  assert.equal(editApproval.json.blocked_by, 'continuation_item_locked')
  const whole = await POST(f.s, `/projects/${p.project.id}/merge`, f.client, { into: other.id })
  assert.equal(whole.status, 200)
  assert.deepEqual((await f.pending()).json.projects.map((q) => q.id), [other.id])
  assert.equal((await p.detail()).missions.find(({ id }) => id === c.id).blockers[0].gate, 'task_done', 'following whole-project merge preserves the dependency')
})

test('a signed tap is bound to the exact operation, PR, head and base', async (t) => {
  const keyed = await startWithKey(t)
  const f = await fleet(t, keyed)
  const p = await setupPlan(f)
  const r = await p.bind()
  assert.equal(r.status, 200)
  const item = (await f.s.http(`/items/${r.json.approval_item.id}`, { token: f.client })).json.item
  assert.equal(item.step_up, true)
  assert.deepEqual(item.subject, { op: 'merge', ...SCOPE })
  assert.equal((await tap(f, item, { action: APPROVE })).status, 403)
  forgetApprovalFailures(f.s)
  for (const wrong of [{ op: 'deploy' }, { pr: PR.replace('/42', '/43') }, { head: 'd'.repeat(40) }, { base: 'release' }]) {
    const approval = await signTap(f.s, { token: f.client, key: keyed.key, item, action: APPROVE, subject: { ...item.subject, ...wrong } })
    const refused = await tap(f, item, { action: APPROVE, approval })
    assert.equal(refused.status, 400)
    assert.deepEqual(refused.json, { error: 'approval_invalid', reason: 'mismatch' })
    forgetApprovalFailures(f.s)
  }
  const approval = await signTap(f.s, { token: f.client, key: keyed.key, item, action: APPROVE })
  assert.equal((await tap(f, item, { action: APPROVE, approval })).status, 201)
  assert.equal((await p.record(OBSERVATION(SCOPE))).status, 200)
})

test('reconciliation acknowledges only the current generation', async (t) => {
  const f = await fleet(t)
  const p = await setupPlan(f)
  const [{ checks }] = p.outcomes
  const initial = await p.detail()
  const ack = (generation, capacity_wait) => p.post({ op: 'ack', generation, capacity_wait })
  assert.equal((await ack(initial.generation, true)).json.waiting_capacity, true)
  assert.equal((await f.pending()).json.projects[0].generation, initial.generation)
  assert.equal((await finishItem(f, checks[0], 'done')).status, 200)
  const current = await p.detail()
  assert.ok(current.generation > initial.generation)
  assert.equal((await ack(initial.generation)).json.ack_generation, 0)
  assert.equal((await ack(current.generation + 1)).json.error, 'future_generation')
  assert.equal((await ack(current.generation)).json.error, 'dispatch_still_ready')
  const [a, b] = p.outcomes
  for (const mission of [a, b]) {
    const question = await POST(f.s, '/items', f.coord.token, { kind: 'question', title: 'Choose a destination', convo_id: 'coordinator' })
    assert.equal(question.status, 201)
    const move = await f.s.http(`/items/${question.json.item.id}`, { method: 'PATCH', token: f.client, body: { mission: mission.num } })
    assert.equal(move.status, 200)
    if (mission === a) assert.equal(ready(await p.detail(), b), 'ready', 'only the mission with the question waits')
  }
  const blocked = await p.detail()
  assert.equal((await ack(blocked.generation)).json.ack_generation, blocked.generation)
  assert.deepEqual((await f.pending()).json.projects, [])
})

test('existing workers and effective visibility changes wake an acknowledged project', async (t) => {
  const f = await fleet(t)
  const result = await f.intake({ source_seq: await f.ask(), project: { title: 'Release the guide' }, outcomes: [{ key: 'guide', title: 'Guide' }] })
  assert.equal(result.status, 201)
  const { project, outcomes: [guide] } = result.json
  const path = `/projects/${project.id}`
  const join = () => POST(f.s, `/missions/${guide.id}/join`, f.coord.token, { convo_id: 'worker' })
  const detail = async () => (await f.s.http(path, { token: f.client })).json.continuation
  const ack = async () => POST(f.s, `${path}/continuation`, f.coord.token, { op: 'ack', convo_id: 'coordinator', generation: (await detail()).generation })
  assert.equal((await join()).status, 200)
  let current = (await ack()).json.ack_generation
  assert.ok(current > 0)
  const ws = await makeWsClient(f.s.base, { token: f.coord.token, cursor: null })
  t.after(() => ws.close())
  await ws.waitFor((frame) => frame.op === 'hello_ok')
  ws.send({ op: 'convo_upsert', convo_id: 'worker', session_state: 'done' })
  await ws.waitFor((frame) => frame.type === 'session_status' && frame.payload?.state === 'done')
  const stopped = await detail()
  assert.ok(stopped.generation > current)
  assert.equal(stopped.missions[0].worker_convo_id, 'worker')
  current = (await ack()).json.ack_generation
  pinDevicePrivate(f.s.db, f.coord.deviceId, true)
  assert.ok((await detail()).generation > current)
  current = (await ack()).json.ack_generation
  setCoordinatorConvoId(f.s.db, f.alice.id, 'private')
  assert.ok((await detail()).generation > current)
})

test('managed attachment reserves the approved ask and still needs a start receipt', async (t) => {
  const s = await startTestServer({ continuationWake: false, spawnStartTimeoutMs: 2000 })
  t.after(() => s.close())
  const f = await fleet(t, { s })
  const p = await setupPlan(f)
  const [, mission] = p.outcomes
  const coord = await makeWsClient(s.base, { token: f.coord.token, cursor: null })
  const target = await makeWsClient(s.base, { token: f.owner.token, cursor: null, hello: { features: ['managed_launch_claim_v2'] } })
  t.after(() => { coord.close(); target.close() })
  await coord.waitFor((frame) => frame.op === 'hello_ok')
  await target.waitFor((frame) => frame.op === 'hello_ok')
  const ask = { op: 'project_spawn_request', from_convo_id: 'coordinator', target_device_id: f.owner.deviceId,
    mission_num: mission.num, dispatch_attempt: 1, workdir: '/work', task: 'Update the guide',
    causes: [{ kind: 'integration' }] }
  coord.send({ ...ask, request_id: 'ask-guide' })
  const pending = await coord.waitFor((frame) => frame.kind === 'spawn' && frame.request_id === 'ask-guide')
  const { spawn_id } = pending
  const lineage = { userId: f.alice.id, causes: [{ kind: 'spawn_outcome', ref: `spawn:${spawn_id}` }] }
  assert.equal(integrationInLineage(s.db, lineage), true, 'managed consent keeps integration lineage for later asks')
  s.db.prepare('UPDATE agent_spawn_requests SET causes=? WHERE id=?')
    .run(JSON.stringify([{ kind: 'alert' }]), spawn_id)
  assert.equal(integrationInLineage(s.db, lineage), true, 'unclassified legacy managed lineage requires the user')
  const addHop = s.db.prepare(`INSERT INTO cause_hops(user_id,key,room_id,seq,from_convo_id,coordinator,origins,causes,created_at)
    VALUES(?,?,?,?,?,?,?,?,?)`)
  addHop.run(f.alice.id, `spawn:${spawn_id}`, null, null, 'coordinator', 1, null, '[{"kind":"alert"}]', Date.now())
  addHop.run(f.alice.id, 'room:fixture@1', 'fixture', 1, 'worker', 0, JSON.stringify([`spawn:${spawn_id}`]), null, Date.now())
  assert.equal(integrationInLineage(s.db, {
    userId: f.alice.id, causes: [{ kind: 'room_message', ref: 'room:fixture@1' }],
  }), true, 'the room relay keeps unknown legacy managed lineage restricted')
  const answer = () => POST(s, '/agent-spawn/answer', f.client, { request_id: spawn_id, decision: 'approve' })
  pinDevicePrivate(s.db, f.owner.deviceId, true)
  assert.equal((await answer()).json.detail, 'continuation_blocked', 'a privacy change can make the checked target unreachable')
  pinDevicePrivate(s.db, f.owner.deviceId, false)
  assert.equal((await answer()).status, 200)
  await target.waitFor((frame) => frame.request?.method === 'start_managed')
  assert.equal((await POST(s, `/missions/${mission.id}/join`, f.coord.token, { convo_id: 'worker' })).json.blocked_by, 'continuation_blocked')
  const joinPath = `/missions/${mission.id}/join-spawn`
  assert.equal((await POST(s, joinPath, f.coord.token, { convo_id: 'worker', spawn_id })).status, 404)
  const prepare = () => POST(s, joinPath, f.owner.token, { convo_id: 'merge-owner', spawn_id })
  assert.equal((await prepare()).status, 200)
  assert.equal((await prepare()).status, 200, 'lost attachment reply replays the same child')
  assert.equal(ready(await p.detail(), mission), 'launching')
  // Leave the broker unanswered, as if the target crashed before opening
  // a turn. The attached conversation is evidence of preparation only.
  const failed = await coord.waitFor((frame) => frame.kind === 'spawn' && frame.event === 'outcome' && frame.request_id === spawn_id, 4000)
  assert.equal(failed.outcome, 'failed')
  const settled = (await p.detail()).missions.find(({ id }) => id === mission.id)
  assert.equal(settled.state, 'stopped')
  assert.equal(settled.reason, 'launch_unconfirmed')
  assert.equal(settled.worker_convo_id, 'merge-owner')
  coord.send({ ...ask, request_id: 'replay-guide' })
  const replay = await coord.waitFor((frame) => frame.kind === 'spawn' && frame.request_id === 'replay-guide')
  assert.equal(replay.spawn_id, spawn_id)
  assert.equal(replay.spawn_state, 'failed')
  assert.equal(integrationInLineage(s.db, lineage), true, 'replaying the request keeps its original lineage')
  assert.equal(target.frames.filter((frame) => frame.request?.method === 'start_managed').length, 1)

  coord.send({ ...ask, request_id: 'clean-managed-ask', mission_num: p.outcomes[0].num, causes: undefined })
  const clean = await coord.waitFor((frame) => frame.kind === 'spawn' && frame.request_id === 'clean-managed-ask')
  assert.equal(clean.spawn_state, 'awaiting_user')
  assert.equal(integrationInLineage(s.db, {
    userId: f.alice.id, causes: [{ kind: 'spawn_outcome', ref: `spawn:${clean.spawn_id}` }],
  }), false, 'a classified managed ask without integration keeps ordinary downstream consent rules')
})

const grantedScope = (f, mission, extra = {}) => ({
  mission: mission.num, target_device_id: f.owner.deviceId,
  workdir: '/work/release candidate', task: `Run the check for mission ${mission.num}.\nRecord the result exactly.`,
  topic: 'Release work', agent: 'codex', model: 'fixture-model', effort: 'high', ...extra,
})

const launchEntry = ({ mission_id, target_device_id, revision }) => ({ mission_id, target_device_id, revision })
const launchApprovalPath = (p) => `/projects/${p.project.id}/launch-approval`
const projectRead = (f, p, token = f.client, query = '') => f.s.http(`/projects/${p.project.id}${query}`, { token })
const approvalDetail = async (f, p) => {
  const r = await projectRead(f, p)
  assert.equal(r.status, 200)
  assert.ok(r.json.launch_approval)
  return r.json.launch_approval
}
const propose = (p, launches, token) => p.post({ op: 'propose_launches', launches }, token)
const grant = (f, p, detail, entries, key = 'fixture-grant', token = f.client) => POST(f.s, launchApprovalPath(p), token, {
  op: 'create', version: detail.version, idempotency_key: key, entries: entries.map(launchEntry),
})
const revokeGrant = (f, p, detail, grantId = detail.grant.id) => POST(f.s, launchApprovalPath(p), f.client, {
  op: 'revoke', version: detail.version, grant_id: grantId,
})
const approveManually = (f, spawnId, approval) => POST(f.s, '/agent-spawn/answer', f.client, {
  request_id: spawnId, decision: 'approve', ...(approval && { approval }),
})
const consentCard = (f, spawnId) => f.clientWs.waitFor(({ type, payload }) =>
  type === 'permission_request' && payload?.kind === 'agent_spawn' && payload.request_id === spawnId)
const launchOutcome = (coord, spawnId) => coord.waitFor((frame) =>
  frame.kind === 'spawn' && frame.event === 'outcome' && frame.request_id === spawnId, 4000)
const rpcStarts = (target) => target.frames.filter((frame) => frame.request?.method === 'start_managed')
const startFor = async (target, spawnId, exceptRequestId) => (await target.waitFor(({ request }) =>
  request?.method === 'start_managed' && request.params.spawn_id === spawnId && request.request_id !== exceptRequestId, 4000)).request

async function launchSocket(t, s, token, hello = {}, cursor = null) {
  const socket = await makeWsClient(s.base, { token, hello, cursor })
  t.after(() => socket.close())
  await socket.waitFor(({ op }) => op === 'hello_ok')
  return socket
}

async function launchFleet(t, { f, plan }) {
  const p = await setupPlan(f, plan)
  const coord = await launchSocket(t, f.s, f.coord.token)
  const target = await launchSocket(t, f.s, f.owner.token, { features: ['managed_launch_claim_v2'] })
  return { p, coord, target }
}

async function askLaunch(coord, scope, requestId) {
  const { mission, ...options } = scope
  coord.send({
    ...options, op: 'project_spawn_request', request_id: requestId,
    from_convo_id: 'coordinator', mission_num: mission, dispatch_attempt: 1,
  })
  return coord.waitFor((frame) => frame.request_id === requestId)
}

function childOn(f, convoId) {
  upsertConversation(f.s.db, { id: convoId, ownerUserId: f.alice.id, title: convoId, agentDeviceId: f.owner.deviceId })
}

const reserve = (f, mission, spawnId, convoId, claimToken, token = f.owner.token) => POST(
  f.s, `/missions/${mission.id}/join-spawn`, token, {
    convo_id: convoId, spawn_id: spawnId, ...(claimToken === undefined ? {} : { claim_token: claimToken }),
  }
)

function startReceipt(socket, rpc, convoId, token = rpc.params.claim_token) {
  socket.send({
    op: 'agent_response', request_id: rpc.request_id, to_device_id: 0, ok: true,
    result: { convo_id: convoId, ...(token === undefined ? {} : { claim_token: token }) },
  })
}

async function startReserved(f, target, coord, mission, spawnId, convoId) {
  const request = await startFor(target, spawnId)
  assert.equal(typeof request.params.claim_token, 'string')
  childOn(f, convoId)
  assert.equal((await reserve(f, mission, spawnId, convoId, request.params.claim_token)).status, 200)
  startReceipt(target, request, convoId)
  assert.equal((await launchOutcome(coord, spawnId)).outcome, 'started')
  return request
}

test('one project grant starts a parked request and later dependent workers with exact saved inputs', async (t) => {
  const f = await fleet(t)
  const { p, coord, target } = await launchFleet(t, { f })
  const [a, b, c] = p.outcomes
  const scopes = [a, b, c].map((mission) => grantedScope(f, mission))
  assert.equal((await propose(p, scopes)).status, 200)
  const { spawn_id: parked } = await askLaunch(coord, scopes[1], 'park-before-grant')
  assert.ok(parked)
  await consentCard(f, parked)
  const originalItem = getSpawn(f.s.db, parked).item_id

  const blocked = await askLaunch(coord, scopes[2], 'blocked-before-grant')
  assert.equal(blocked.code, 'conflict')
  assert.equal(rpcStarts(target).length, 0)
  const approval = await approvalDetail(f, p)
  assert.equal(approval.proposals.length, 3)
  const proposed = approval.proposals.find(({ mission_id }) => mission_id === c.id)
  assert.equal(proposed.task, scopes[2].task)
  assert.equal(proposed.workdir, scopes[2].workdir)
  assert.equal(proposed.model, scopes[2].model)
  const saved = await grant(f, p, approval, approval.proposals)
  assert.equal(saved.status, 200, JSON.stringify(saved.json))
  const parkedRequest = await startReserved(f, target, coord, b, parked, 'guide-child')
  assert.equal(parkedRequest.params.prompt, scopes[1].task)
  assert.equal(parkedRequest.params.workdir, scopes[1].workdir)
  assert.equal(parkedRequest.params.agent, scopes[1].agent)
  assert.equal(parkedRequest.params.model, scopes[1].model)
  assert.equal(parkedRequest.params.effort, scopes[1].effort)
  assert.equal(getSpawn(f.s.db, parked).item_id, originalItem)
  assert.equal((await projectRead(f, p)).json.continuation.missions.find(({ id }) => id === c.id).state, 'blocked')

  const { spawn_id: first } = await askLaunch(coord, scopes[0], 'first-after-grant')
  await startReserved(f, target, coord, a, first, 'first-child')
  assert.equal(f.clientWs.frames.some(({ type, payload }) => type === 'permission_request' && payload?.request_id === first), false)
  const binding = await p.bind(SCOPE, 'first-child')
  assert.equal(binding.status, 200, JSON.stringify(binding.json))
  assert.equal((await p.record({ ...OBSERVATION(SCOPE) }, f.owner.token, 'first-child')).json.error, 'merge_approval_required')
  assert.equal((await finishItem(f, a.checks[0], 'done')).status, 200)
  assert.equal(ready(await p.detail(), c), 'blocked')
  assert.equal((await tap(f, binding.json.approval_item, { action: APPROVE })).status, 201)
  assert.equal(ready(await p.detail(), c), 'blocked')
  assert.equal((await p.record(OBSERVATION(SCOPE), f.owner.token, 'first-child')).status, 200)
  assert.equal(ready(await p.detail(), c), 'ready')

  const { spawn_id: later } = await askLaunch(coord, scopes[2], 'later-after-prerequisites')
  await startReserved(f, target, coord, c, later, 'later-child')
  const detail = await approvalDetail(f, p)
  assert.equal(detail.grant.id, saved.json.grant_id)
  assert.deepEqual(new Set(detail.launches.filter(({ state, grant_id }) => state === 'started' && grant_id === detail.grant.id)
    .map(({ spawn_id }) => spawn_id)), new Set([parked, first, later]))
  assert.equal(f.s.db.prepare("SELECT COUNT(*) AS n FROM consent_decisions WHERE kind='spawn'").get().n, 0)
  assert.equal(rpcStarts(target).length, 3)
})

test('grant writes are client-only, exact-project operations with a version and a durable replay key', async (t) => {
  const f = await fleet(t)
  const { p } = await launchFleet(t, { f })
  const q = await setupPlan(f)
  const [a, b] = p.outcomes
  const scopeA = grantedScope(f, a)
  const scopeB = grantedScope(f, b)
  const bob = await createUser(f.s.db, 'bob', 'pw')
  const otherClient = createClientDevice(f.s.db, bob.id, 'phone')
  const otherBox = createAgent(f.s.db, bob.id, 'box-c')
  const laptop = createClientDevice(f.s.db, f.alice.id, 'laptop')
  assert.equal((await propose(p, [scopeA], f.client)).status, 403)
  assert.equal((await propose(p, [scopeA], f.owner.token)).status, 404)
  assert.equal((await propose(p, [{ ...scopeA, target_device_id: otherBox.deviceId }])).status, 404)
  assert.equal((await propose(q, [scopeA])).status, 404)
  assert.equal((await propose(p, [scopeA, scopeB])).status, 200)
  assert.equal((await propose(q, [grantedScope(f, q.outcomes[0])])).status, 200)

  const snapshot = await approvalDetail(f, p)
  const find = (mission) => snapshot.proposals.find(({ mission_id }) => mission_id === mission.id)
  assert.equal((await projectRead(f, p, f.coord.token)).json.launch_approval, undefined)
  const coordinator = (await projectRead(f, p, f.coord.token, '?convo_id=coordinator')).json
  assert.deepEqual(coordinator.launch_proposals?.map(launchEntry), snapshot.proposals.map(launchEntry))
  const previous = (await projectRead(f, p, f.coord.token, '?convo_id=worker')).json
  assert.equal(previous.launch_proposals, undefined)
  assert.equal((await projectRead(f, p, otherClient.token)).status, 404)

  assert.equal((await grant(f, p, snapshot, [find(a)], 'agent-write', f.coord.token)).status, 403)
  assert.equal((await grant(f, p, snapshot, [find(a)], 'foreign-write', otherClient.token)).status, 404)
  const otherProject = await approvalDetail(f, q)
  assert.equal((await grant(f, p, snapshot, otherProject.proposals, 'wrong-project')).status, 409)
  assert.equal((await grant(f, p, snapshot, [{ ...find(a), target_device_id: otherBox.deviceId }], 'wrong-device')).status, 409)

  const first = await grant(f, p, snapshot, [find(a)], 'initial')
  assert.equal(first.status, 200)
  assert.equal((await grant(f, p, snapshot, [find(b)], 'outdated', laptop.token)).status, 409)
  const repeated = await grant(f, p, snapshot, [find(a)], 'initial')
  assert.equal(repeated.status, 200)
  assert.equal(repeated.json.grant_id, first.json.grant_id)
  assert.equal(repeated.json.duplicate, true)

  const afterFirst = await approvalDetail(f, p)
  const second = await grant(f, p, afterFirst, [find(b)], 'replacement', laptop.token)
  assert.equal(second.status, 200)
  assert.notEqual(second.json.grant_id, first.json.grant_id)
  assert.equal((await revokeGrant(f, p, afterFirst)).status, 409, 'an earlier tab cannot revoke its replacement')
  const afterSecond = await approvalDetail(f, p)
  assert.equal(afterSecond.grant.actor_device_id, laptop.deviceId)
  assert.ok(afterSecond.grant.created_at > 0)
  assert.deepEqual(afterSecond.grant.entries.map(launchEntry), [launchEntry(find(b))])
  assert.equal((await revokeGrant(f, p, afterSecond, first.json.grant_id)).status, 409)
  assert.equal((await revokeGrant(f, p, afterSecond)).status, 200)
  const retried = await grant(f, p, afterFirst, [find(b)], 'replacement', laptop.token)
  assert.equal(retried.status, 200)
  assert.equal(retried.json.duplicate, true)
  assert.equal(retried.json.grant_id, second.json.grant_id)
  assert.equal((await approvalDetail(f, p)).grant, null, 'a retried create cannot restore a retired grant')
})

test('only an exact revoke retry succeeds after a lost response and cannot revoke a replacement', async (t) => {
  const f = await fleet(t)
  const { p } = await launchFleet(t, { f })
  const scope = grantedScope(f, p.outcomes[0])
  assert.equal((await propose(p, [scope])).status, 200)
  const initial = await approvalDetail(f, p)
  assert.equal((await grant(f, p, initial, initial.proposals)).status, 200)
  const saved = await approvalDetail(f, p)
  const revoked = await revokeGrant(f, p, saved)
  assert.equal(revoked.status, 200)
  const retry = await revokeGrant(f, p, saved)
  assert.equal(retry.status, 200)
  assert.deepEqual(retry.json, { ...revoked.json, duplicate: true })
  const tablet = createClientDevice(f.s.db, f.alice.id, 'tablet')
  const other = await POST(f.s, launchApprovalPath(p), tablet.token, {
    op: 'revoke', version: saved.version, grant_id: saved.grant.id,
  })
  assert.equal(other.status, 409)
  assert.equal(other.json.error, 'launch_approval_changed')
  const after = await approvalDetail(f, p)
  assert.equal(after.version, saved.version + 1)
  assert.equal(after.grant, null)
  const stale = async (detail, id) => {
    const response = await revokeGrant(f, p, detail, id)
    assert.equal(response.status, 409)
    assert.equal(response.json.error, 'launch_approval_changed')
  }
  await stale(initial, saved.grant.id)
  await stale(after, saved.grant.id)
  await stale(saved, 'another-grant')
  const replacement = await grant(f, p, after, after.proposals, 'replacement')
  assert.equal(replacement.status, 200)
  await stale(saved)
  const current = await approvalDetail(f, p)
  assert.equal(current.grant.id, replacement.json.grant_id)
  await stale(saved, current.grant.id)
  assert.equal((await revokeGrant(f, p, current)).status, 200)
  await stale(current, saved.grant.id)
  await stale(saved)
})

test('material edit-back invalidates approval while status, check completion, and new work preserve unaffected entries', async (t) => {
  const f = await fleet(t)
  const { p, coord, target } = await launchFleet(t, { f })
  const [a, b, c] = p.outcomes
  const scopes = [a, b, c].map((mission) => grantedScope(f, mission))
  assert.equal((await propose(p, scopes)).status, 200)
  const initial = await approvalDetail(f, p)
  const old = new Map(initial.proposals.map((entry) => [entry.mission_id, entry]))
  assert.equal((await grant(f, p, initial, initial.proposals)).status, 200)

  const update = (path, body) => f.s.http(path, { method: 'PATCH', token: f.client, body })
  assert.equal((await update(`/missions/${b.id}`, { status: 'Ready to start' })).status, 200)
  assert.equal((await update(`/projects/${p.project.id}`, { status: 'Waiting on a check' })).status, 200)
  assert.equal((await finishItem(f, a.checks[0], 'done')).status, 200)
  assert.equal((await f.intake({ source_seq: await f.ask(), project: p.project.num, outcomes: [{ key: 'new', title: 'Unrelated outcome' }] })).status, 201)
  const progress = await approvalDetail(f, p)
  assert.deepEqual(progress.proposals.map(launchEntry), initial.proposals.map(launchEntry))

  assert.equal((await update(`/items/${a.checks[0].id}`, { title: 'Different verification' })).status, 200)
  assert.equal((await update(`/items/${a.checks[0].id}`, { title: PLAN.outcomes[0].checks[0].title })).status, 200)
  assert.equal((await update(`/missions/${a.id}`, { body: 'A different brief' })).status, 200)
  assert.equal((await update(`/missions/${a.id}`, { body: '' })).status, 200)
  const afterEdits = await approvalDetail(f, p)
  const revision = (detail, mission) => detail.proposals.find(({ mission_id }) => mission_id === mission.id).revision
  assert.ok(revision(afterEdits, a) > old.get(a.id).revision)
  assert.ok(revision(afterEdits, c) > old.get(c.id).revision, 'a prerequisite check definition affects its dependent')
  assert.equal(revision(afterEdits, b), old.get(b.id).revision)
  assert.equal((await grant(f, p, afterEdits, [old.get(a.id)], 'obsolete-scope')).status, 409)

  assert.equal((await propose(p, [{ ...scopes[0], workdir: '/other' }])).status, 200)
  assert.equal((await propose(p, [scopes[0]])).status, 200)
  const editedProposal = await approvalDetail(f, p)
  assert.ok(revision(editedProposal, a) > revision(afterEdits, a))
  assert.equal(revision(editedProposal, b), old.get(b.id).revision)

  const { spawn_id: changed } = await askLaunch(coord, scopes[0], 'changed-brief')
  await consentCard(f, changed)
  assert.equal(getSpawn(f.s.db, changed).state, 'awaiting_user')
  const { spawn_id: unchanged } = await askLaunch(coord, scopes[1], 'unchanged-brief')
  await startReserved(f, target, coord, b, unchanged, 'unchanged-child')
  assert.equal(rpcStarts(target).length, 1)
})

test('scope mismatches use ordinary consent even with the Coordinator auto-approval toggle enabled', async (t) => {
  const f = await fleet(t)
  const { p, coord, target } = await launchFleet(t, { f })
  const [a, b] = p.outcomes
  const alternate = createAgent(f.s.db, f.alice.id, 'box-c')
  const alternateSocket = await launchSocket(t, f.s, alternate.token, { features: ['managed_launch_claim_v2'] })
  const scopes = [grantedScope(f, a), grantedScope(f, b)]
  assert.equal((await propose(p, scopes)).status, 200)
  const detail = await approvalDetail(f, p)
  assert.equal((await grant(f, p, detail, detail.proposals)).status, 200)
  f.s.db.prepare(`INSERT INTO user_settings(user_id,auto_approve_coordinator_spawns,updated_at) VALUES(?,1,?)
    ON CONFLICT(user_id) DO UPDATE SET auto_approve_coordinator_spawns=1`).run(f.alice.id, Date.now())

  const { spawn_id: wrongPrompt } = await askLaunch(coord, { ...scopes[0], task: scopes[0].task.replace('\n', ' ') }, 'different-prompt')
  const { spawn_id: wrongBox } = await askLaunch(coord, { ...scopes[1], target_device_id: alternate.deviceId }, 'different-box')
  for (const id of [wrongPrompt, wrongBox]) {
    await consentCard(f, id)
    assert.equal(getSpawn(f.s.db, id).state, 'awaiting_user')
  }
  assert.equal(rpcStarts(target).length, 0)
  assert.equal(rpcStarts(alternateSocket).length, 0)
  assert.deepEqual((await approvalDetail(f, p)).launches, [])
})

test('a protected target uses the ordinary signed approval even when its launch was pre-approved', async (t) => {
  const keyed = await startWithKey(t)
  const f = await fleet(t, keyed)
  const { p, coord, target } = await launchFleet(t, { f })
  const [, mission] = p.outcomes
  const scope = grantedScope(f, mission)
  assert.equal((await propose(p, [scope])).status, 200)
  const detail = await approvalDetail(f, p)
  assert.equal((await grant(f, p, detail, detail.proposals)).status, 200)
  setDeviceProtected(f.s.db, f.owner.deviceId, true)
  assert.equal((await approvalDetail(f, p)).proposals[0].eligible, false)

  const { spawn_id: id } = await askLaunch(coord, scope, 'now-protected')
  await consentCard(f, id)
  const row = getSpawn(f.s.db, id)
  const item = (await f.s.http(`/items/${row.item_id}`, { token: f.client })).json.item
  assert.equal(item.step_up, true)
  assert.equal((await approveManually(f, id)).json.error, 'approval_required')
  assert.equal(rpcStarts(target).length, 0)
  const approval = await signConsent(f.s, { token: f.client, key: keyed.key, subject: item.subject })
  assert.equal((await approveManually(f, id, approval)).status, 200)
  const rpc = await startFor(target, id)
  assert.equal(rpc.params.claim_token, undefined)
  assert.deepEqual(rpc.params.approval, approval)
  const { agent, effort, mission_num, model } = rpc.params
  assert.equal(item.subject.params_sha256, createHash('sha256').update(JSON.stringify({ agent, effort, mission_num, model })).digest('hex'))
  childOn(f, 'protected-child')
  assert.equal((await reserve(f, mission, id, 'protected-child')).status, 200)
  startReceipt(target, rpc, 'protected-child')
  assert.equal((await launchOutcome(coord, id)).outcome, 'started')
  assert.deepEqual((await approvalDetail(f, p)).launches, [])
})

test('a linked protected launch binds its room and mission before the user signs', async (t) => {
  const keyed = await startWithKey(t)
  const f = await fleet(t, keyed)
  const { p, coord, target } = await launchFleet(t, { f })
  const [mission] = p.outcomes
  setDeviceProtected(f.s.db, f.owner.deviceId, true)
  const scope = grantedScope(f, mission, { link: true, agent: null, model: '', effort: '' })
  const { spawn_id: id } = await askLaunch(coord, scope, 'signed-link')
  const { subject } = (await f.s.http('/consent/pending?convo_id=coordinator', { token: f.coord.token })).json.pending.find((ask) => ask.id === id)
  const row = getSpawn(f.s.db, id)
  const item = (await f.s.http(`/items/${row.item_id}`, { token: f.client })).json.item
  assert.deepEqual(subject, item.subject)
  const approval = await signConsent(f.s, { token: f.client, key: keyed.key, subject })
  assert.equal((await approveManually(f, id, approval)).status, 200)
  const rpc = await startFor(target, id)
  const { room_id, mission_num } = rpc.params
  assert.ok(room_id)
  assert.equal(subject.params_sha256, createHash('sha256').update(JSON.stringify({ mission_num, room_id })).digest('hex'))
  childOn(f, 'linked-child')
  assert.equal((await reserve(f, mission, id, 'linked-child')).status, 200)
  startReceipt(target, rpc, 'linked-child')
  assert.equal((await launchOutcome(coord, id)).outcome, 'started')
})

test('reservation rechecks current protection and releases the refused launch to manual approval', async (t) => {
  const keyed = await startWithKey(t)
  const f = await fleet(t, keyed)
  const { p, coord, target } = await launchFleet(t, { f })
  const [mission] = p.outcomes
  const scope = grantedScope(f, mission)
  assert.equal((await propose(p, [scope])).status, 200)
  const detail = await approvalDetail(f, p)
  assert.equal((await grant(f, p, detail, detail.proposals)).status, 200)
  const { spawn_id: id } = await askLaunch(coord, scope, 'protect-before-reservation')
  const auto = await startFor(target, id)
  childOn(f, 'refused-reservation-child')
  setDeviceProtected(f.s.db, f.owner.deviceId, true)
  assert.equal((await reserve(f, mission, id, 'refused-reservation-child', auto.params.claim_token)).status, 409)
  target.send({
    op: 'agent_response', request_id: auto.request_id, to_device_id: 0,
    ok: false, error: { code: 'continuation_blocked' },
  })
  await consentCard(f, id)
  const row = getSpawn(f.s.db, id)
  assert.equal(row.state, 'awaiting_user')
  assert.equal(row.child_convo_id, null)
  const item = (await f.s.http(`/items/${row.item_id}`, { token: f.client })).json.item
  assert.equal(item.state, 'open')
  assert.equal(item.step_up, true)
  assert.equal((await approveManually(f, id)).json.error, 'approval_required')
  assert.equal((await approvalDetail(f, p)).launches.find(({ spawn_id }) => spawn_id === id).state, 'released')
})

test('revoke before reservation reopens the same ask and a stale join or receipt cannot settle its manual claim', async (t) => {
  const s = await startTestServer({ continuationWake: false, spawnStartTimeoutMs: 2000 })
  t.after(() => s.close())
  const f = await fleet(t, { s })
  const { p, coord, target } = await launchFleet(t, { f })
  const [mission] = p.outcomes
  const scope = grantedScope(f, mission)
  assert.equal((await propose(p, [scope])).status, 200)
  const detail = await approvalDetail(f, p)
  const saved = await grant(f, p, detail, detail.proposals)
  assert.equal(saved.status, 200)
  const { spawn_id: id } = await askLaunch(coord, scope, 'auto-before-revoke')
  const old = await startFor(target, id)
  const itemId = getSpawn(s.db, id).item_id
  assert.ok(old.params.claim_token)
  assert.ok(itemId)
  assert.equal((await revokeGrant(f, p, await approvalDetail(f, p))).status, 200)
  await consentCard(f, id)
  assert.equal(getSpawn(s.db, id).state, 'awaiting_user')
  assert.equal((await s.http(`/items/${itemId}`, { token: f.client })).json.item.state, 'open')

  assert.equal((await approveManually(f, id)).status, 200)
  const manual = await startFor(target, id, old.request_id)
  assert.equal(manual.params.claim_token, undefined)
  childOn(f, 'retired-claim-child')
  childOn(f, 'manually-approved-child')
  const lateJoin = await reserve(f, mission, id, 'retired-claim-child', old.params.claim_token)
  assert.equal(lateJoin.status, 409)
  assert.equal((await reserve(f, mission, id, 'manually-approved-child')).status, 200)
  // The retired RPC reply runs through the old async settlement path while
  // the current ask is approved and already has a different reservation.
  startReceipt(target, old, 'retired-claim-child')
  startReceipt(target, manual, 'manually-approved-child')
  const outcome = await launchOutcome(coord, id)
  assert.equal(outcome.outcome, 'started')
  assert.equal(outcome.child_convo_id, 'manually-approved-child')

  const row = getSpawn(s.db, id)
  assert.equal(row.item_id, itemId)
  assert.equal(row.state, 'started')
  assert.equal(row.child_convo_id, 'manually-approved-child')
  assert.deepEqual(s.db.prepare('SELECT convo_id FROM mission_conversations WHERE mission_id=? AND ended_at IS NULL').all(mission.id),
    [{ convo_id: 'manually-approved-child' }])
  const events = s.db.prepare("SELECT type,payload FROM events WHERE json_extract(payload,'$.request_id')=?").all(id)
  assert.equal(events.filter(({ type }) => type === 'permission_request').length, 1)
  assert.deepEqual(events.filter(({ type }) => type === 'spawn_outcome').map(({ payload }) => JSON.parse(payload).outcome), ['started'])
  const { launches } = await approvalDetail(f, p)
  assert.deepEqual(launches.filter(({ spawn_id }) => spawn_id === id).map(({ state, grant_id }) => ({ state, grant_id })),
    [{ state: 'released', grant_id: saved.json.grant_id }])
  assert.equal(s.db.prepare("SELECT COUNT(*) AS n FROM consent_decisions WHERE ask_id=?").get(id).n, 0)
})

test('revoke after reservation leaves one matching receipt and durable grant attribution', async (t) => {
  const f = await fleet(t)
  const { p, coord, target } = await launchFleet(t, { f })
  const [mission] = p.outcomes
  const scope = grantedScope(f, mission)
  assert.equal((await propose(p, [scope])).status, 200)
  const detail = await approvalDetail(f, p)
  const saved = await grant(f, p, detail, detail.proposals)
  assert.equal(saved.status, 200)
  const { spawn_id: id } = await askLaunch(coord, scope, 'reserved-before-revoke')
  const rpc = await startFor(target, id)
  const token = rpc.params.claim_token
  assert.ok(token)
  childOn(f, 'reserved-child')
  childOn(f, 'different-child')
  const joinPath = `/missions/${mission.id}/join-spawn`
  assert.equal((await POST(f.s, joinPath, f.owner.token, { convo_id: 'reserved-child', spawn_id: id })).status, 409)
  assert.equal((await reserve(f, mission, id, 'reserved-child', 'wrong-claim')).status, 409)
  assert.equal((await reserve(f, mission, id, 'reserved-child', token)).status, 200)
  assert.equal((await revokeGrant(f, p, await approvalDetail(f, p))).status, 200)
  assert.equal((await approvalDetail(f, p)).grant, null)
  assert.equal((await approveManually(f, id)).status, 409)
  assert.equal((await reserve(f, mission, id, 'different-child', token)).status, 409)
  assert.equal(getSpawn(f.s.db, id).state, 'approved')

  startReceipt(target, rpc, 'reserved-child')
  assert.equal((await launchOutcome(coord, id)).outcome, 'started')
  const d = await approvalDetail(f, p)
  assert.deepEqual(d.launches.map(({ spawn_id, state, grant_id }) => ({ spawn_id, state, grant_id })),
    [{ spawn_id: id, state: 'started', grant_id: saved.json.grant_id }])
  const replacement = await grant(f, p, d, d.proposals, 'later-grant')
  assert.equal(replacement.status, 200)
  assert.notEqual(replacement.json.grant_id, saved.json.grant_id)
  assert.equal((await approvalDetail(f, p)).launches[0].grant_id, saved.json.grant_id)
  assert.equal(rpcStarts(target).length, 1)
})

test('a Journal restart preserves the reserved automatic attempt without replaying a start', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'matron-launch-approval-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const dbPath = join(dir, 'journal.db')
  const setup = await startTestServer({ dbPath, continuationWake: false })
  const f = await fleet(t, { s: setup })
  const p = await setupPlan(f)
  await launchSocket(t, f.s, f.owner.token, { features: ['managed_launch_claim_v2'] })
  const [mission] = p.outcomes
  const scope = grantedScope(f, mission)
  assert.equal((await propose(p, [scope])).status, 200)
  const detail = await approvalDetail(f, p)
  const saved = await grant(f, p, detail, detail.proposals)
  assert.equal(saved.status, 200)
  childOn(f, 'crash-reservation-child')
  await setup.close()

  const child = spawn(process.execPath, ['--input-type=module', '--eval', `
    import { startTestServer } from './test/helpers.js'
    const server = await startTestServer({ dbPath: process.argv[1], continuationWake: false, spawnStartTimeoutMs: 30000 })
    process.send(server.base)
  `, dbPath], { cwd: new URL('../', import.meta.url), stdio: ['ignore', 'ignore', 'inherit', 'ipc'] })
  const exit = once(child, 'exit')
  t.after(async () => { child.kill('SIGKILL'); await exit })
  const [base] = await Promise.race([
    once(child, 'message'),
    exit.then(([code, signal]) => { throw new Error(`Fixture Journal exited (${code ?? signal})`) }),
  ])
  f.s = {
    base,
    async http(path, { method, token, body }) {
      const r = await fetch(base + path, { method, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify(body) })
      return { status: r.status, json: await r.json() }
    },
  }
  const coord = await launchSocket(t, f.s, f.coord.token)
  const target = await launchSocket(t, f.s, f.owner.token, { features: ['managed_launch_claim_v2'] })
  const { spawn_id: id } = await askLaunch(coord, scope, 'reserve-before-crash')
  const request = await startFor(target, id)
  assert.ok(request.params.claim_token)
  assert.equal((await reserve(f, mission, id, 'crash-reservation-child', request.params.claim_token)).status, 200)
  child.kill('SIGKILL')
  await exit

  const restarted = await startTestServer({ dbPath, continuationWake: false, revocationSweepMs: 25 })
  t.after(() => restarted.close())
  f.s = restarted
  const replayCoord = await launchSocket(t, restarted, f.coord.token, {}, 0)
  const replayTarget = await launchSocket(t, restarted, f.owner.token, { features: ['managed_launch_claim_v2'] })
  const replay = await askLaunch(replayCoord, scope, 'replay-after-crash')
  assert.equal(replay.spawn_id, id)
  assert.equal(replay.replayed, true)
  assert.equal((await approvalDetail(f, p)).grant.id, saved.json.grant_id)
  assert.equal(getSpawn(restarted.db, id).child_convo_id, 'crash-reservation-child')

  // Fast-forward the orphan sweep's clock for the receipt lost with the RPC
  // broker. A late reply on a fresh socket cannot confirm the reservation.
  restarted.db.prepare('UPDATE agent_spawn_requests SET answered_at=? WHERE id=?').run(Date.now() - 10 * 60_000, id)
  startReceipt(replayTarget, request, 'crash-reservation-child')
  const outcome = await launchOutcome(replayCoord, id)
  assert.equal(outcome.outcome, 'failed')
  const again = await askLaunch(replayCoord, scope, 'replay-after-orphan')
  assert.equal(again.spawn_id, id)
  assert.equal(again.spawn_state, 'failed')
  assert.equal(rpcStarts(replayTarget).length, 0)
  const attribution = (await approvalDetail(f, p)).launches.find(({ spawn_id }) => spawn_id === id)
  assert.equal(attribution.grant_id, saved.json.grant_id)
  assert.equal(attribution.state, 'failed')
  assert.equal(attribution.error_code, 'orphaned')
})

test('linked requests, user-only sources and token-only targets stay manual, but older targets need an upgrade', async (t) => {
  const f = await fleet(t)
  const { p, coord, target } = await launchFleet(t, { f })
  const intake = await f.intake({
    source_seq: await f.ask(), project: p.project.num,
    outcomes: [{ key: 'next', title: 'Run the final check' }, { key: 'finish', title: 'Archive the report' }],
  })
  assert.equal(intake.status, 201)
  const [a, b] = p.outcomes
  const scopes = [a, b, ...intake.json.outcomes].map((mission) => grantedScope(f, mission))
  assert.equal((await propose(p, scopes)).status, 200)
  const detail = await approvalDetail(f, p)
  assert.equal((await grant(f, p, detail, detail.proposals)).status, 200)

  const linked = await askLaunch(coord, { ...scopes[0], link: true }, 'linked')
  assert.equal(linked.spawn_state, 'awaiting_user')
  await consentCard(f, linked.spawn_id)

  setDeviceConsentUserOnly(f.s.db, f.coord.deviceId, true)
  const userOnly = await askLaunch(coord, scopes[1], 'user-only')
  assert.equal(userOnly.spawn_state, 'awaiting_user')
  await consentCard(f, userOnly.spawn_id)
  setDeviceConsentUserOnly(f.s.db, f.coord.deviceId, false)

  target.close()
  const tokenOnly = await launchSocket(t, f.s, f.owner.token, { features: ['managed_launch_claim'] })
  const draft = await askLaunch(coord, scopes[2], 'target-without-runtime-enforcement')
  assert.equal(draft.spawn_state, 'awaiting_user')
  await consentCard(f, draft.spawn_id)
  assert.equal(rpcStarts(tokenOnly).length, 0)
  assert.equal((await POST(f.s, '/agent-spawn/answer', f.client, { request_id: draft.spawn_id, decision: 'deny' })).status, 200)
  tokenOnly.close()

  const legacy = await launchSocket(t, f.s, f.owner.token)
  const old = await askLaunch(coord, scopes[3], 'old-target')
  assert.equal(old.code, 'conflict')
  assert.match(old.detail, /upgrade/i)
  assert.equal(f.s.db.prepare('SELECT count(*) AS n FROM agent_spawn_requests WHERE managed_mission_id=?').get(intake.json.outcomes[1].id).n, 0)
  assert.equal((await approveManually(f, linked.spawn_id)).json.detail, 'continuation_blocked')
  assert.equal(getSpawn(f.s.db, linked.spawn_id).state, 'awaiting_user')
  assert.equal(rpcStarts(target).length, 0)
  assert.equal(rpcStarts(legacy).length, 0)
  assert.deepEqual((await approvalDetail(f, p)).launches, [])

  const upgraded = await launchSocket(t, f.s, f.owner.token, { features: ['managed_launch_claim'] })
  const retry = await askLaunch(coord, scopes[3], 'retry-after-upgrade')
  assert.equal(retry.spawn_state, 'awaiting_user')
  assert.equal((await approveManually(f, retry.spawn_id)).status, 200)
  const rpc = await startFor(upgraded, retry.spawn_id)
  assert.equal(rpc.params.claim_token, undefined)
  childOn(f, 'manual-child')
  assert.equal((await reserve(f, intake.json.outcomes[1], retry.spawn_id, 'manual-child')).status, 200)
  startReceipt(upgraded, rpc, 'manual-child')
  assert.equal((await launchOutcome(coord, retry.spawn_id)).outcome, 'started')
})

test('a sleeping target must reconnect with reservation support before a manual tap is spent', async (t) => {
  const wakes = []
  const s = await startTestServer({ waker: { enabled: true, wake: (name) => { wakes.push(name); return true } }, spawnWakeWaitMs: 2000 })
  t.after(() => s.close())
  const f = await fleet(t, { s })
  const { p, coord, target } = await launchFleet(t, { f })
  const [mission] = p.outcomes
  const { spawn_id: id } = await askLaunch(coord, grantedScope(f, mission), 'sleep-before-tap')
  await consentCard(f, id)
  target.close()
  await once(target.ws, 'close')
  const answer = await approveManually(f, id)
  const older = await launchSocket(t, s, f.owner.token)
  assert.ok(wakes.includes('box-b'))
  assert.equal(answer.json.detail, 'continuation_blocked')
  assert.equal((await approveManually(f, id)).json.detail, 'continuation_blocked')
  assert.equal(getSpawn(s.db, id).state, 'awaiting_user')
  assert.equal(rpcStarts(older).length, 0)
  const upgraded = await launchSocket(t, s, f.owner.token, { features: ['managed_launch_claim_v2'] })
  assert.equal((await approveManually(f, id)).status, 200)
  const rpc = await startFor(upgraded, id)
  childOn(f, 'awake-child')
  assert.equal((await reserve(f, mission, id, 'awake-child')).status, 200)
  startReceipt(upgraded, rpc, 'awake-child')
  assert.equal((await launchOutcome(coord, id)).outcome, 'started')
  assert.equal(rpcStarts(upgraded).length, 1)
})

test('panic retires project launch grants across lock and clear', async (t) => {
  const panicToken = 'panic_' + 'p'.repeat(40)
  const s = await startTestServer({ panic: { token: panicToken, account: 'alice' } })
  t.after(() => s.close())
  const f = await fleet(t, { s })
  const { p, coord, target } = await launchFleet(t, { f })
  const [mission] = p.outcomes
  const scope = grantedScope(f, mission)
  assert.equal((await propose(p, [scope])).status, 200)
  const before = await approvalDetail(f, p)
  assert.equal((await grant(f, p, before, before.proposals)).status, 200)
  assert.equal((await POST(s, '/panic', panicToken, { source: 'fixture' })).status, 200)
  assert.equal(clearPanic(s.db, f.alice.id), true)
  f.client = createClientDevice(s.db, f.alice.id, 'restored-phone').token
  f.clientWs = await launchSocket(t, s, f.client)
  const after = await approvalDetail(f, p)
  assert.equal(after.grant, null)
  assert.ok(after.version > before.version)

  const pending = await askLaunch(coord, scope, 'after-account-clear')
  assert.equal(pending.spawn_state, 'awaiting_user')
  await consentCard(f, pending.spawn_id)
  assert.equal(rpcStarts(target).length, 0)
})

test('an ordinary box cannot use a grant from a project that remains private', async (t) => {
  const f = await fleet(t)
  const { s } = f
  pinDevicePrivate(s.db, f.coord.deviceId, true)
  const created = await POST(s, '/projects', f.privateAgent.token, { title: 'Private release', convo_id: 'private' })
  assert.equal(created.status, 201)
  const p = await setupPlan(f, { ...PLAN, project: created.json.project.num })
  const box = await launchSocket(t, s, f.coord.token, { features: ['managed_launch_claim_v2'] })
  const [mission] = p.outcomes
  const scope = grantedScope(f, mission, { target_device_id: f.coord.deviceId })
  assert.equal((await propose(p, [scope])).status, 200)
  const snapshot = await approvalDetail(f, p)
  assert.equal(snapshot.proposals[0].eligible, true)
  assert.equal((await grant(f, p, snapshot, snapshot.proposals)).status, 200)

  pinDevicePrivate(s.db, f.coord.deviceId, false)
  assert.equal((await projectRead(f, p, f.coord.token, '?convo_id=coordinator')).status, 404)
  assert.equal((await s.http(`/missions/${mission.id}`, { token: f.coord.token })).status, 200)
  const current = await approvalDetail(f, p)
  assert.ok(current.grant)
  assert.equal(current.proposals[0].eligible, false)

  const pending = await askLaunch(box, scope, 'changed-private-source')
  assert.equal(pending.spawn_state, 'awaiting_user')
  await consentCard(f, pending.spawn_id)
  assert.equal(getSpawn(s.db, pending.spawn_id).state, 'awaiting_user')
  assert.equal(rpcStarts(box).length, 0)
  assert.deepEqual((await approvalDetail(f, p)).launches, [])
})

async function parkedPrerequisite(t, resume) {
  const s = await startTestServer({ continuationWake: false, spawnStartTimeoutMs: 2000 })
  t.after(() => s.close())
  const f = await fleet(t, { s })
  const coord = await launchSocket(t, s, f.coord.token)
  const target = await launchSocket(t, s, f.owner.token, { features: ['managed_launch_claim_v2'] })
  const p = await setupPlan(f, {
    project: { title: 'Run checks before release' },
    outcomes: [
      { key: 'first', title: 'Prepare the release', checks: [{ key: 'check', title: 'Verify the candidate' }] },
      { key: 'next', title: 'Run the release', depends_on: [{ outcome: 'first', gate: 'task_done', check: 'check' }] },
    ],
  })
  const [first, next] = p.outcomes
  const scope = grantedScope(f, next)
  assert.equal((await propose(p, [scope])).status, 200)
  assert.equal((await finishItem(f, first.checks[0], 'done')).status, 200)
  const parked = await askLaunch(coord, scope, 'park-ready-then-reopen')
  assert.equal(parked.spawn_state, 'awaiting_user')
  await consentCard(f, parked.spawn_id)
  const originalItem = getSpawn(s.db, parked.spawn_id).item_id

  assert.equal((await POST(s, `/items/${first.checks[0].id}/reopen`, f.client, {})).status, 200)
  const detail = await approvalDetail(f, p)
  const saved = await grant(f, p, detail, detail.proposals)
  assert.equal(saved.status, 200)
  const waiting = await askLaunch(coord, scope, 'replay-while-blocked')
  assert.equal(waiting.spawn_id, parked.spawn_id)
  assert.equal(waiting.spawn_state, 'awaiting_user')
  const blocked = await tap(f, { id: originalItem }, { action: 'Approve' })
  assert.equal(blocked.status, 409)
  assert.equal(blocked.json.reason, 'continuation_blocked')
  assert.equal(blocked.json.detail, 'continuation_blocked')
  assert.match(blocked.json.message, /Review the project/)
  assert.equal(getSpawn(s.db, parked.spawn_id).state, 'awaiting_user')
  assert.deepEqual((await approvalDetail(f, p)).launches, [])
  assert.equal(rpcStarts(target).length, 0)

  assert.equal((await finishItem(f, first.checks[0], 'done')).status, 200)
  await resume({ s, coord, scope, parked })
  await startReserved(f, target, coord, next, parked.spawn_id, 'ready-after-reopen-child')
  const row = getSpawn(s.db, parked.spawn_id)
  assert.equal(row.dispatch_attempt, 1)
  assert.equal(row.item_id, originalItem)
  assert.deepEqual((await approvalDetail(f, p)).launches.map(({ grant_id, spawn_id, state }) => ({ grant_id, spawn_id, state })),
    [{ grant_id: saved.json.grant_id, spawn_id: parked.spawn_id, state: 'started' }])
  assert.equal(rpcStarts(target).length, 1)
  assert.equal(s.db.prepare("SELECT COUNT(*) AS n FROM events WHERE type='permission_request' AND json_extract(payload,'$.request_id')=?").get(parked.spawn_id).n, 1)
}

test('replay and continuation claim the same parked request after its reopened prerequisite is done again', async (t) => {
  await t.test('replay', (sub) => parkedPrerequisite(sub, async ({ coord, scope, parked }) => {
    const replay = await askLaunch(coord, scope, 'replay-while-ready')
    assert.equal(replay.spawn_id, parked.spawn_id)
    assert.equal(replay.spawn_state, 'approved')
    assert.equal(replay.replayed, true)
  }))
  await t.test('continuation sweep', (sub) => parkedPrerequisite(sub, async ({ s, coord }) => {
    const pass = s.continuationSweep.run()
    const { request } = await coord.waitFor(({ request }) => request?.method === 'session_control')
    coord.send({ op: 'agent_response', request_id: request.request_id, to_device_id: 0, ok: true, result: {} })
    await pass
  }))
})

test('runtime mismatch restores the same approval request and records why manual approval is needed', async (t) => {
  const f = await fleet(t)
  const { p, coord, target } = await launchFleet(t, { f })
  const scopes = p.outcomes.slice(0, 2).map((mission) => grantedScope(f, mission, {
    agent: undefined, model: 'opus', effort: 'max',
  }))
  const [fresh, previouslyParked] = scopes
  assert.equal((await propose(p, scopes)).status, 200)
  const parked = await askLaunch(coord, previouslyParked, 'park-before-runtime-grant')
  assert.equal(parked.spawn_state, 'awaiting_user')
  const parkedCard = await consentCard(f, parked.spawn_id)
  const parkedItem = getSpawn(f.s.db, parked.spawn_id).item_id
  let parkedUpdate

  const detail = await approvalDetail(f, p)
  const saved = await grant(f, p, detail, detail.proposals)
  assert.equal(saved.status, 200)
  const pending = await askLaunch(coord, fresh, 'fresh-under-runtime-grant')
  assert.equal(pending.spawn_state, 'approved')
  const freshAuto = await startFor(target, pending.spawn_id)

  for (const [id, scope] of [[pending.spawn_id, fresh], [parked.spawn_id, previouslyParked]]) {
    const auto = await startFor(target, id)
    const before = getSpawn(f.s.db, id)
    assert.ok(auto.params.claim_token)
    target.send({
      op: 'agent_response', request_id: auto.request_id, to_device_id: 0,
      ok: false, error: { code: 'grant_runtime_mismatch' },
    })
    const marker = await f.clientWs.waitFor(({ type, payload }) =>
      type === 'item' && payload?.item_id === before.item_id && payload.action === 'reopened')
    const row = getSpawn(f.s.db, id)
    assert.equal(row.state, 'awaiting_user')
    assert.equal(row.claim_token, null)
    assert.equal(row.item_id, before.item_id)
    assert.equal(row.dispatch_attempt, 1)
    const { item, comments } = (await f.s.http(`/items/${row.item_id}`, { token: f.client })).json
    assert.equal(item.state, 'open')
    assert.match(comments.at(-1).body, /model or effort/i)
    const history = (await approvalDetail(f, p)).launches.find(({ spawn_id }) => spawn_id === id)
    assert.equal(history.error_code, 'grant_runtime_mismatch')
    assert.equal(history.state, 'released')
    assert.equal(history.grant_id, saved.json.grant_id)
    const card = await consentCard(f, id)
    if (id === pending.spawn_id) {
      assert.match(card.payload.manual_approval_reason, /model or effort/i)
      assert.equal(card.payload.model, undefined)
      assert.equal(card.payload.effort, undefined)
    } else {
      assert.ok(marker.seq > parkedCard.seq)
      assert.equal(marker.payload.consent, 'spawn')
      assert.deepEqual(marker.payload.spawn_manual_fallback, {
        request_id: id, reason: comments.at(-1).body, runtime: {},
      })
      parkedUpdate = marker
    }
    assert.equal(f.s.db.prepare("SELECT COUNT(*) AS n FROM events WHERE type='permission_request' AND json_extract(payload,'$.request_id')=?").get(id).n, 1)
    const replay = await askLaunch(coord, scope, `replay-runtime-${id}`)
    assert.equal(replay.spawn_id, id)
    assert.equal(replay.spawn_state, 'awaiting_user')
  }

  const fallbackForParked = ({ type, payload }) => type === 'item'
    && payload?.spawn_manual_fallback?.request_id === parked.spawn_id
  await assert.rejects(coord.waitFor(fallbackForParked, 100), /waitFor timeout/)
  f.clientWs.close()
  const reconnected = await launchSocket(t, f.s, f.client, {}, parkedCard.seq)
  const replayedUpdate = await reconnected.waitFor(fallbackForParked)
  assert.equal(replayedUpdate.seq, parkedUpdate.seq)
  assert.deepEqual(replayedUpdate.payload, parkedUpdate.payload)
  assert.equal(reconnected.frames.filter(({ type, payload }) =>
    type === 'permission_request' && payload?.request_id === parked.spawn_id).length, 0,
  'the reconnect cursor has the original card and receives only its update')

  assert.equal(getSpawn(f.s.db, parked.spawn_id).item_id, parkedItem)
  assert.equal(rpcStarts(target).length, 2, 'request replay must not dispatch released claims again')
  assert.equal((await approveManually(f, pending.spawn_id)).status, 200)
  const manual = await startFor(target, pending.spawn_id, freshAuto.request_id)
  assert.equal(manual.params.claim_token, undefined)
  const [mission] = p.outcomes
  childOn(f, 'runtime-manual-worker')
  assert.equal((await reserve(f, mission, pending.spawn_id, 'runtime-manual-worker')).status, 200)
  startReceipt(target, manual, 'runtime-manual-worker')
  assert.equal((await launchOutcome(coord, pending.spawn_id)).outcome, 'started')
})

test('invalid inputs and a missing reserved reply settle an automatic launch without a new approval card', async (t) => {
  const s = await startTestServer({ continuationWake: false, spawnStartTimeoutMs: 2000 })
  t.after(() => s.close())
  const f = await fleet(t, { s })
  const plan = {
    project: { title: 'Review launch failures' },
    outcomes: [
      { key: 'first', title: 'Check the working folder' },
      { key: 'second', title: 'Check the start receipt' },
      { key: 'third', title: 'Check the reservation' },
      { key: 'fourth', title: 'Check the reserved refusal' },
    ],
  }
  const { p, coord, target } = await launchFleet(t, { f, plan })
  const scenarios = [
    { code: 'bad_workdir', mission: p.outcomes[0], child: null },
    { code: 'bad_start_reply', mission: p.outcomes[1], child: null },
    { code: 'timeout', mission: p.outcomes[2], child: 'reserved-timeout-worker' },
    { code: 'continuation_blocked', mission: p.outcomes[3], child: 'reserved-refused-worker' },
  ]
  const scopes = scenarios.map(({ mission }) => grantedScope(f, mission))
  assert.equal((await propose(p, scopes)).status, 200)
  const detail = await approvalDetail(f, p)
  const saved = await grant(f, p, detail, detail.proposals)
  assert.equal(saved.status, 200)

  for (const [index, { code, mission, child }] of scenarios.entries()) {
    const scope = scopes[index]
    const pending = await askLaunch(coord, scope, `start-before-${code}`)
    const auto = await startFor(target, pending.spawn_id)
    assert.ok(auto.params.claim_token)
    if (child) {
      childOn(f, child)
      assert.equal((await reserve(f, mission, pending.spawn_id, child, auto.params.claim_token)).status, 200)
    }
    if (code === 'bad_start_reply') {
      startReceipt(target, auto, 'unreserved-worker', 'mismatched-receipt-token')
    } else if (code !== 'timeout') {
      target.send({
        op: 'agent_response', request_id: auto.request_id, to_device_id: 0,
        ok: false, error: { code },
      })
    }

    const outcome = await launchOutcome(coord, pending.spawn_id)
    assert.equal(outcome.outcome, 'failed')
    assert.equal(outcome.error_code, code)
    assert.equal(outcome.child_convo_id ?? null, child)
    assert.equal(getSpawn(s.db, pending.spawn_id).state, 'failed')
    assert.equal((await approveManually(f, pending.spawn_id)).status, 409)
    const replay = await askLaunch(coord, scope, `replay-after-${code}`)
    assert.equal(replay.spawn_id, pending.spawn_id)
    assert.equal(replay.spawn_state, 'failed')
    if (child) startReceipt(target, auto, child)
    const history = (await approvalDetail(f, p)).launches.find(({ spawn_id }) => spawn_id === pending.spawn_id)
    assert.equal(history.error_code, code)
    assert.equal(history.state, 'failed')
    assert.equal(history.grant_id, saved.json.grant_id)
    const attach = (token) => POST(s, `/missions/${mission.id}/join`, token, { convo_id: 'worker' })
    assert.equal((await attach(f.coord.token)).status, 409, 'an agent cannot override a stopped attempt')
    if (code === 'bad_workdir') {
      const question = await POST(s, '/items', f.coord.token, { kind: 'question', title: 'Choose a folder', convo_id: 'coordinator' })
      const path = `/items/${question.json.item.id}`
      assert.equal((await s.http(path, { method: 'PATCH', token: f.client, body: { mission: mission.num } })).status, 200)
      assert.equal((await attach(f.client)).status, 409, 'an open question still blocks the mission')
      assert.equal((await POST(s, `${path}/close`, f.client, { resolution: 'answered' })).status, 200)
    }
    assert.equal((await attach(f.client)).status, code === 'bad_workdir' ? 200 : 409,
      'only a user can attach a worker after a definite input refusal before reservation')
    if (code === 'bad_workdir') assert.equal(ready(await p.detail(), mission), 'assigned')
    const events = s.db.prepare("SELECT type FROM events WHERE json_extract(payload,'$.request_id')=?").all(pending.spawn_id)
    assert.deepEqual(events.filter(({ type }) => type === 'permission_request' || type === 'spawn_outcome'), [{ type: 'spawn_outcome' }])
  }

  assert.equal(rpcStarts(target).length, 4)
})

test('launch approval changes notify both account clients and exclude agents and other accounts', async (t) => {
  const f = await fleet(t)
  const { p, coord, target } = await launchFleet(t, { f })
  const tablet = createClientDevice(f.s.db, f.alice.id, 'tablet')
  const tabletWs = await launchSocket(t, f.s, tablet.token)
  const bob = await createUser(f.s.db, 'bob', 'pw')
  const otherClient = createClientDevice(f.s.db, bob.id, 'phone')
  const otherWs = await launchSocket(t, f.s, otherClient.token)
  const clients = [f.clientWs, tabletWs]
  const changed = (frame) => frame.kind === 'control' && frame.op === 'project_launch_approval_changed'
  const changes = (socket) => socket.frames.filter(changed)
  const expectChange = async (count) => {
    await Promise.all(clients.map((socket) => socket.waitFor(() => changes(socket).length >= count)))
    for (const socket of clients) assert.deepEqual(changes(socket)[count - 1], {
      kind: 'control', op: 'project_launch_approval_changed', project_id: p.project.id,
    })
  }
  const [mission] = p.outcomes
  const scope = grantedScope(f, mission)
  assert.equal((await propose(p, [scope])).status, 200)
  await expectChange(1)
  assert.equal((await propose(p, [scope])).status, 200)
  const detail = await approvalDetail(f, p)
  const saved = await grant(f, p, detail, detail.proposals, 'cross-client-grant', tablet.token)
  assert.equal(saved.status, 200)
  await expectChange(2)
  const retry = await grant(f, p, detail, detail.proposals, 'cross-client-grant', tablet.token)
  assert.equal(retry.json.duplicate, true)
  const active = await approvalDetail(f, p)
  assert.equal((await revokeGrant(f, p, active)).status, 200)
  await expectChange(3)
  assert.equal((await revokeGrant(f, p, active)).json.duplicate, true)

  const beforeEdit = await approvalDetail(f, p)
  const edit = (body) => f.s.http(`/projects/${p.project.id}`, { method: 'PATCH', token: tablet.token, body })
  assert.equal((await edit({ status: 'Checking the release' })).status, 200)
  assert.equal((await edit({ body: 'Review the revised release brief.' })).status, 200)
  await expectChange(4)
  const afterEdit = (await projectRead(f, p, f.client)).json
  assert.ok(afterEdit.launch_approval.proposals[0].revision > beforeEdit.proposals[0].revision)

  assert.equal((await POST(f.s, `/projects/${p.project.id}/close`, tablet.token, { summary: 'Finished the release' })).status, 200)
  await expectChange(5)
  const afterClose = (await projectRead(f, p, f.client)).json
  assert.equal(afterClose.project.state, 'closed')
  assert.equal(afterClose.launch_approval.proposals[0].eligible, false)
  const closed = await grant(f, p, afterClose.launch_approval, afterClose.launch_approval.proposals, 'closed')
  assert.equal(closed.status, 409)
  assert.equal(closed.json.error, 'project_closed')

  await Promise.all([coord, target, otherWs].map((socket) => assert.rejects(socket.waitFor(changed, 100), /waitFor timeout/)))
  for (const socket of clients) assert.equal(changes(socket).length, 5)
})

test('merged project detail keeps launch history without carrying grant authority to the survivor', async (t) => {
  const f = await fleet(t)
  const { p: source, coord, target } = await launchFleet(t, { f })
  const middle = (await POST(f.s, '/projects', f.client, { title: 'Intermediate project' })).json.project
  const survivor = await setupPlan(f, { project: { title: 'Surviving project' }, outcomes: [{ key: 'next', title: 'Continue the release' }] })
  const [first, second] = source.outcomes
  const sourceScopes = [first, second].map((mission) => grantedScope(f, mission))
  assert.equal((await propose(source, sourceScopes)).status, 200)
  const sourceDetail = await approvalDetail(f, source)
  const firstGrant = await grant(f, source, sourceDetail, sourceDetail.proposals)
  assert.equal(firstGrant.status, 200)
  const initial = await askLaunch(coord, sourceScopes[0], 'start-before-project-merge')
  await startReserved(f, target, coord, first, initial.spawn_id, 'worker-from-source')

  assert.equal((await propose(survivor, [grantedScope(f, survivor.outcomes[0])])).status, 200)
  const survivorDetail = await approvalDetail(f, survivor)
  const survivorGrant = await grant(f, survivor, survivorDetail, survivorDetail.proposals)
  assert.equal(survivorGrant.status, 200)
  const merge = (from, into) => POST(f.s, `/projects/${from}/merge`, f.client, { into })
  assert.equal((await merge(source.project.id, middle.id)).status, 200)
  assert.equal((await merge(middle.id, survivor.project.id)).status, 200)
  const fromSource = await projectRead(f, source)
  assert.equal(fromSource.json.project.id, survivor.project.id)
  assert.equal(fromSource.json.merged_from.id, source.project.id)
  const fromSurvivor = await approvalDetail(f, survivor)
  assert.deepEqual(fromSource.json.launch_approval, fromSurvivor)
  assert.equal(fromSurvivor.grant.id, survivorGrant.json.grant_id)
  assert.deepEqual(fromSurvivor.launches.map(({ spawn_id, grant_id, state }) => ({ spawn_id, grant_id, state })),
    [{ spawn_id: initial.spawn_id, grant_id: firstGrant.json.grant_id, state: 'started' }])
  assert.equal((await projectRead(f, survivor, f.coord.token)).json.launch_approval, undefined)

  const waiting = await askLaunch(coord, sourceScopes[1], 'moved-launch-on-old-grant')
  assert.equal(waiting.spawn_state, 'awaiting_user')
  await consentCard(f, waiting.spawn_id)
  assert.equal(rpcStarts(target).length, 1)
  assert.equal((await propose(survivor, [sourceScopes[1]])).status, 200)
  const current = await approvalDetail(f, survivor)
  const replacement = await grant(f, survivor, current, current.proposals.filter(({ mission_id }) => mission_id === second.id), 'grant-on-survivor')
  assert.equal(replacement.status, 200)
  await startReserved(f, target, coord, second, waiting.spawn_id, 'worker-from-survivor')
  const launches = (await approvalDetail(f, survivor)).launches
  assert.equal(launches.find(({ spawn_id }) => spawn_id === waiting.spawn_id).grant_id, replacement.json.grant_id)
  assert.equal(launches.find(({ spawn_id }) => spawn_id === initial.spawn_id).grant_id, firstGrant.json.grant_id)
})

test('permanently ineligible grant claims fail instead of reopening approval', async (t) => {
  const cases = [
    {
      code: 'mission_closed',
      change: (f, _p, mission) => POST(f.s, `/missions/${mission.id}/close`, f.client, { summary: 'Finished the task' }),
    },
    {
      code: 'project_closed',
      change: (f, p) => POST(f.s, `/projects/${p.project.id}/close`, f.client, { summary: 'Finished the project' }),
    },
    {
      code: 'coordinator_changed',
      change: (f) => f.s.http('/coordinator', { method: 'PUT', token: f.client, body: { convo_id: 'worker' } }),
    },
  ]
  for (const { code, change } of cases) await t.test(code, async (sub) => {
    const f = await fleet(sub)
    const { p, coord, target } = await launchFleet(sub, { f })
    const [, mission] = p.outcomes
    const scope = grantedScope(f, mission)
    assert.equal((await propose(p, [scope])).status, 200)
    const detail = await approvalDetail(f, p)
    const saved = await grant(f, p, detail, detail.proposals)
    assert.equal(saved.status, 200)
    const pending = await askLaunch(coord, scope, `start-before-${code}`)
    assert.equal(pending.spawn_state, 'approved')
    const auto = await startFor(target, pending.spawn_id)
    assert.ok(auto.params.claim_token)
    childOn(f, 'unreserved-worker')

    assert.equal((await change(f, p, mission)).status, 200)
    assert.equal((await reserve(f, mission, pending.spawn_id, 'unreserved-worker', auto.params.claim_token)).status, 409)
    target.send({
      op: 'agent_response', request_id: auto.request_id, to_device_id: 0,
      ok: false, error: { code: 'continuation_blocked' },
    })
    const outcome = await launchOutcome(coord, pending.spawn_id)
    assert.equal(outcome.outcome, 'failed')
    assert.equal(outcome.error_code, code)
    const row = getSpawn(f.s.db, pending.spawn_id)
    assert.equal(row.state, 'failed')
    assert.equal(row.child_convo_id, null)
    assert.equal(row.dispatch_attempt, 1)
    assert.equal((await approveManually(f, pending.spawn_id)).status, 409)
    const history = (await approvalDetail(f, p)).launches.find(({ spawn_id }) => spawn_id === pending.spawn_id)
    assert.equal(history.error_code, code)
    assert.equal(history.state, 'failed')
    assert.equal(history.grant_id, saved.json.grant_id)
    const events = f.s.db.prepare("SELECT type FROM events WHERE json_extract(payload,'$.request_id')=?").all(pending.spawn_id)
    assert.deepEqual(events.filter(({ type }) => type === 'permission_request' || type === 'spawn_outcome'), [{ type: 'spawn_outcome' }])
    assert.equal(rpcStarts(target).length, 1)
  })
})
