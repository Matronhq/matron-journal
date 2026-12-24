import test from 'node:test'
import { offerHandover, settleHandover, expireHandovers } from '../src/item-handover.js'
import { withdrawComment } from '../src/withdrawn-comments.js'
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
import { managedDispatchGate, projectAutoRoot } from '../src/project-continuation.js'
import { expireSpawns, getSpawn } from '../src/spawns.js'
import { clearPanic } from '../src/panic.js'
import { setAutoApproveCoordinatorSpawns } from '../src/settings.js'
import { setConsentEnabled, recordConsentDecision, AUTO_APPROVE_REASON, AUTO_APPROVE_HOURLY_CAP } from '../src/consent.js'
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

const sourceCause = (seq) => ({ kind: 'user_message', ref: `coordinator:${seq}` })
const wakeCause = { kind: 'alert', ref: 'project_continuation' }

async function setupPlan(f, plan = PLAN, causesFor = (seq) => [sourceCause(seq)]) {
  const seq = await f.ask()
  const r = await f.intake({ source_seq: seq, causes: causesFor(seq), ...plan })
  assert.equal(r.status, 201, JSON.stringify(r.json))
  const { project, outcomes } = r.json
  const path = `/projects/${project.id}`
  const detail = async () => (await f.s.http(path, { token: f.coord.token })).json.continuation
  const post = (body, token = f.coord.token) => POST(f.s, `${path}/continuation`, token, { convo_id: 'coordinator', ...body })
  const bind = (scope = SCOPE, ownerConvo = 'merge-owner') => post({ op: 'bind_pr', mission: outcomes[0].num, merge_owner_convo_id: ownerConvo, ...scope })
  const record = (evidence, token = f.owner.token, convo_id = 'merge-owner') => post({ op: 'record_merge', mission: outcomes[0].num, convo_id, ...evidence }, token)
  return { project, outcomes, detail, post, bind, record, seq }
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

function assertWakeRollback(db, change) {
  db.exec("CREATE TRIGGER reject_wake BEFORE UPDATE OF generation ON project_continuation BEGIN SELECT RAISE(ABORT,'wake failed'); END")
  assert.throws(change, /wake failed/)
  db.exec('DROP TRIGGER reject_wake')
}

async function acknowledgeBlocked(f, p) {
  const { generation } = await p.detail()
  assert.equal((await p.post({ op: 'ack', generation })).json.ack_generation, generation)
  assert.deepEqual((await f.pending()).json.projects, [])
  return generation
}

for (const closed of [false, true]) {
  test(`withdrawing a merge decision restores the ${closed ? 'answered' : 'open'} question after ack`, async (t) => {
    const f = await fleet(t)
    const p = await setupPlan(f, { ...PLAN, outcomes: [PLAN.outcomes[0], PLAN.outcomes[2]] })
    const [a] = p.outcomes
    assert.equal((await POST(f.s, `/missions/${a.id}/join`, f.coord.token, { convo_id: 'worker' })).status, 200)
    const item = (await p.bind()).json.approval_item
    const decide = async (action) => (await tap(f, item, { action })).json.comment.id
    const withdraw = (commentId) => withdrawComment(f.s.db, { userId: f.alice.id, itemId: item.id, commentId })
    const old = await decide(APPROVE)
    await decide('Decline')
    const current = await decide(APPROVE)
    if (closed) assert.equal((await finishItem(f, item, 'answered')).status, 200)
    const generation = await acknowledgeBlocked(f, p)
    assert.equal(withdraw(old), old)
    assert.equal((await p.detail()).missions.find(m => m.id === a.id).merge.approval, 'approved')
    assert.equal((await p.detail()).generation, generation)
    const db = f.s.db
    assertWakeRollback(db, () => withdraw(current))
    assert.equal((await p.detail()).missions.find(m => m.id === a.id).merge.approval, 'approved')
    if (closed) {
      assert.equal(withdraw(current), current)
    } else {
      const ws = await launchSocket(t, f.s, f.coord.token)
      const queue = { kind: 'queued_release', prompt_id: 'merge-tap' }
      ws.send({ op: 'publish', convo_id: 'coordinator', type: 'prompt', payload: {
        ...queue, question: 'Send?', items: [{ id: 'merge-tap::0', text: APPROVE }],
        actions: [{ id: 'cancel', label: 'Cancel' }], item: { item_id: item.id, comment_id: current },
      } })
      await ws.waitFor(frame => frame.type === 'prompt' && frame.payload?.prompt_id === queue.prompt_id)
      ws.send({ op: 'publish', convo_id: 'coordinator', type: 'prompt_reply', payload: {
        ...queue, action: 'cancel', released: ['merge-tap::0'],
      } })
      const sync = await f.clientWs.waitFor(frame => frame.type === 'item' && frame.payload?.item_id === item.id
        && frame.payload.action === 'updated' && frame.payload.awaiting === 'user')
      assert.equal(sync.payload.chosen_action, null)
    }
    const marker = db.prepare(`SELECT payload FROM events WHERE type='item' AND json_extract(payload,'$.comment.id')=?`).get(current)
    assert.equal(JSON.parse(marker.payload).chosen_action, null)
    const detail = await p.detail()
    assert.equal(detail.missions.find(m => m.id === a.id).merge.approval, 'pending')
    assert.ok(detail.generation > generation)
    assert.equal((await f.pending()).json.projects[0].generation, detail.generation)
    const waiting = (await f.s.http('/items?state=open&awaiting=user', { token: f.client })).json.items
    assert.equal(waiting.find(i => i.id === item.id)?.chosen_action, null)
    assert.equal((await p.bind()).json.approval_item.id, item.id)
    assert.equal((await p.record(OBSERVATION(SCOPE))).json.error, 'merge_approval_required')
    assert.equal(withdraw(current), null)
    await decide(APPROVE)
    assert.equal((await p.record(OBSERVATION(SCOPE))).status, 200)
  })
}

for (const outcome of ['withdrawn', 'expired']) {
  test(`handover ${outcome} keeps a withdrawn merge decision visible`, async (t) => {
    const f = await fleet(t)
    const p = await setupPlan(f, { ...PLAN, outcomes: [PLAN.outcomes[0], PLAN.outcomes[2]] })
    assert.equal((await POST(f.s, `/missions/${p.outcomes[0].id}/join`, f.coord.token, { convo_id: 'worker' })).status, 200)
    const item = (await p.bind()).json.approval_item
    const decision = await tap(f, item, { action: 'Decline' })
    setDeviceConsentUserOnly(f.s.db, f.owner.deviceId, true)
    const path = `/items/${item.id}/handover`
    const asOwner = { as_convo_id: 'coordinator' }
    const offer = await POST(f.s, path, f.coord.token, { ...asOwner, to_convo_id: 'merge-owner' })
    assert.equal(offer.json.handover.state, 'awaiting_user')
    await acknowledgeBlocked(f, p)
    withdrawComment(f.s.db, { userId: f.alice.id, itemId: item.id, commentId: decision.json.comment.id })
    await acknowledgeBlocked(f, p)
    if (outcome === 'expired') assert.equal(expireHandovers(f.s.db, offer.json.handover.expires_at).length, 1)
    else assert.equal((await POST(f.s, `${path}/withdraw`, f.coord.token, asOwner)).status, 200)
    assert.equal((await p.record(OBSERVATION(SCOPE))).json.error, 'merge_approval_required')
    const restored = (await f.s.http(`/items/${item.id}`, { token: f.client })).json.item
    assert.equal(restored.chosen_action, null)
    assert.equal(restored.awaiting, 'user')
  })

  test(`parked handover ${outcome} wakes an acknowledged project atomically`, async (t) => {
    const f = await fleet(t)
    const p = await setupPlan(f, { ...PLAN, outcomes: [PLAN.outcomes[1]] })
    const [mission] = p.outcomes
    const { db } = f.s
    const item = (await POST(f.s, '/items', f.coord.token, { kind: 'question', title: 'Choose', convo_id: 'coordinator' })).json.item
    assert.equal((await f.s.http(`/items/${item.id}`, { method: 'PATCH', token: f.client, body: { mission: mission.num } })).status, 200)
    assert.equal((await tap(f, item, { body: 'Yes' })).status, 201)
    const before = await p.detail()
    assert.equal(ready(before, mission), 'ready')
    setDeviceConsentUserOnly(db, f.owner.deviceId, true)
    const args = { userId: f.alice.id, itemId: item.id }
    const { handover } = offerHandover(db, { ...args, toConvoId: 'merge-owner', offeredBy: 'owner', offeredByDeviceId: f.coord.deviceId, offeredByConvoId: 'coordinator' })
    assert.equal(ready(await p.detail(), mission), 'blocked')
    const generation = await acknowledgeBlocked(f, p)
    const settle = () => outcome === 'expired' ? expireHandovers(db, handover.expires_at) : settleHandover(db, { ...args, outcome })
    assertWakeRollback(db, settle)
    assert.equal(ready(await p.detail(), mission), 'blocked')
    settle()
    assert.equal(ready(await p.detail(), mission), 'ready')
    assert.ok((await f.pending()).json.projects[0].generation > generation)
    assert.ok(generation > before.generation)
  })
}

for (const reopen of ['explicit reopen', 'user comment', 'withdrawal']) {
  test(`a merge tap cannot be revived by ${reopen}`, async (t) => {
    const f = await fleet(t)
    const p = await setupPlan(f)
    const item = (await p.bind()).json.approval_item
    const approved = await tap(f, item, { action: APPROVE })
    assert.equal(approved.status, 201)
    if (reopen === 'withdrawal') {
      const commentId = approved.json.comment.id
      assert.equal(withdrawComment(f.s.db, { userId: f.alice.id, itemId: item.id, commentId }), commentId)
    } else {
      assert.equal((await finishItem(f, item, 'cancelled')).status, 200)
      if (reopen === 'explicit reopen') assert.equal((await POST(f.s, `/items/${item.id}/reopen`, f.client, {})).status, 200)
      else assert.equal((await tap(f, item, { body: 'Please wait.' })).status, 201)
    }
    assert.equal((await p.record(OBSERVATION(SCOPE))).json.error, 'merge_approval_required')
    assert.equal((await tap(f, item, { action: APPROVE })).status, 201)
    assert.equal((await finishItem(f, item, 'answered')).status, 200)
    assert.equal((await p.record(OBSERVATION(SCOPE))).status, 200)
  })
}

test('a private item owner hides check and merge evidence from ordinary agents', async (t) => {
  const f = await fleet(t)
  const p = await setupPlan(f)
  const [a, , c] = p.outcomes
  const approval = (await p.bind()).json.approval_item
  const check = a.checks[0]
  assert.equal((await tap(f, approval, { action: APPROVE })).status, 201)
  // Simulate handover to another box, followed by that box becoming private.
  const owner = createAgent(f.s.db, f.alice.id, 'handover')
  upsertConversation(f.s.db, { id: 'new-owner', ownerUserId: f.alice.id, agentDeviceId: owner.deviceId })
  f.s.db.prepare("UPDATE items SET origin_convo_id='new-owner' WHERE id IN (?,?)").run(check.id, approval.id)
  pinDevicePrivate(f.s.db, owner.deviceId, true)
  const detail = await p.detail()
  assert.equal(detail.missions.find(m => m.id === a.id).merge, undefined)
  assert.equal(detail.missions.find(m => m.id === c.id).blockers.some(b => b.check_num != null), false)
  assert.equal((await p.bind()).status, 404)
  assert.equal((await p.record(OBSERVATION(SCOPE))).status, 404)
  const user = (await f.s.http(`/projects/${p.project.id}`, { token: f.client })).json.continuation
  assert.equal(user.missions.find(m => m.id === a.id).merge.approval_item.id, approval.id)
  assert.equal(user.missions.find(m => m.id === c.id).blockers.some(b => b.check_num === check.num), true)
  assert.equal(ready(detail, c), 'blocked')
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

function assertUnconfirmed(db, id) {
  const row = getSpawn(db, id)
  assert.ok(row.child_convo_id && row.room_id)
  const note = db.prepare("SELECT payload FROM events WHERE convo_id=? AND type='text' AND sender='journal' ORDER BY seq DESC LIMIT 1").get(row.room_id)
  assert.match(JSON.parse(note.payload).body, /start was not confirmed/i)
  if (row.item_id) {
    const followUp = db.prepare("SELECT body FROM item_comments WHERE item_id=? ORDER BY rowid DESC LIMIT 1").get(row.item_id)
    assert.match(followUp.body, /start was not confirmed/i)
  }
}

test('managed attachment reserves the approved ask and still needs a start receipt', async (t) => {
  const s = await startTestServer({ continuationWake: false, spawnStartTimeoutMs: 2000 })
  t.after(() => s.close())
  const f = await fleet(t, { s })
  const p = await setupPlan(f)
  const [, mission] = p.outcomes
  const coord = await makeWsClient(s.base, { token: f.coord.token, cursor: null })
  const target = await makeWsClient(s.base, { token: f.owner.token, cursor: null, hello: { features: ['managed_start'] } })
  t.after(() => { coord.close(); target.close() })
  await coord.waitFor((frame) => frame.op === 'hello_ok')
  await target.waitFor((frame) => frame.op === 'hello_ok')
  const ask = { op: 'project_spawn_request', from_convo_id: 'coordinator', target_device_id: f.owner.deviceId,
    mission_num: mission.num, dispatch_attempt: 1, workdir: '/work', task: 'Update the guide',
    link: true, causes: [{ kind: 'integration' }] }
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
  assertUnconfirmed(s.db, spawn_id)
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
  }), true, 'unknown managed lineage requires explicit user consent')
})

const launchScope = (f, mission, extra = {}) => ({
  mission: mission.num, target_device_id: f.owner.deviceId,
  workdir: '/work/release candidate', task: `Run the check for mission ${mission.num}.\nRecord the result exactly.`,
  topic: 'Release work', agent: 'codex', model: 'fixture-model', effort: 'high', ...extra,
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

async function launchFleet(t, { f, plan, causesFor }) {
  const p = await setupPlan(f, plan, causesFor)
  const coord = await launchSocket(t, f.s, f.coord.token)
  const target = await launchSocket(t, f.s, f.owner.token, { features: ['managed_start'] })
  return { p, coord, target }
}

async function askLaunch(coord, scope, requestId, attempt = 1) {
  const { mission, ...options } = scope
  coord.send({
    ...options, op: 'project_spawn_request', request_id: requestId,
    from_convo_id: 'coordinator', mission_num: mission, dispatch_attempt: attempt,
  })
  return coord.waitFor((frame) => frame.request_id === requestId)
}

function childOn(f, convoId) {
  upsertConversation(f.s.db, { id: convoId, ownerUserId: f.alice.id, title: convoId, agentDeviceId: f.owner.deviceId })
}

const reserve = (f, mission, spawnId, convoId, token = f.owner.token) => POST(
  f.s, `/missions/${mission.id}/join-spawn`, token, {
    convo_id: convoId, spawn_id: spawnId,
  }
)

function startReceipt(socket, rpc, convoId) {
  socket.send({
    op: 'agent_response', request_id: rpc.request_id, to_device_id: 0, ok: true,
    result: { convo_id: convoId },
  })
}

async function startReserved(f, target, coord, mission, spawnId, convoId) {
  const request = await startFor(target, spawnId)
  assert.equal(request.params.claim_token, undefined)
  childOn(f, convoId)
  assert.equal((await reserve(f, mission, spawnId, convoId)).status, 200)
  startReceipt(target, request, convoId)
  assert.equal((await launchOutcome(coord, spawnId)).outcome, 'started')
  return request
}

function enableAuto(f) {
  setAutoApproveCoordinatorSpawns(f.s.db, f.alice.id, true)
  setConsentEnabled(f.s.db, f.alice.id, true)
}

const approvals = (f) => f.s.db.prepare("SELECT * FROM consent_decisions WHERE user_id=? AND reason=? ORDER BY created_at").all(f.alice.id, AUTO_APPROVE_REASON)

test('a confirmed pre-reservation folder failure makes the next attempt ready', async (t) => {
  const f = await fleet(t)
  const { p, coord, target } = await launchFleet(t, { f, plan: { project: PLAN.project, outcomes: [PLAN.outcomes[1]] } })
  const [mission] = p.outcomes
  enableAuto(f)
  const scope = launchScope(f, mission, { causes: [wakeCause] })
  const first = await askLaunch(coord, scope, 'bad-folder')
  assert.equal(first.spawn_state, 'approved')
  const rpc = await startFor(target, first.spawn_id)
  target.send({ op: 'agent_response', request_id: rpc.request_id, to_device_id: 0, ok: false, error: { code: 'bad_workdir' } })
  assert.equal((await launchOutcome(coord, first.spawn_id)).outcome, 'failed')
  const detail = await p.detail()
  assert.equal(ready(detail, mission), 'ready')
  assert.equal(detail.missions[0].attempt, 2)
  assert.equal(detail.missions[0].reason, 'bad_workdir')
  assert.equal((await p.post({ op: 'ack', generation: detail.generation })).json.error, 'dispatch_still_ready')
  setAutoApproveCoordinatorSpawns(f.s.db, f.alice.id, false)
  const corrected = { ...scope, workdir: '/corrected' }
  assert.equal((await askLaunch(coord, corrected, 'replay-bad-folder')).spawn_id, first.spawn_id)
  assert.equal((await askLaunch(coord, corrected, 'skip-attempt', 3)).spawn_id, undefined)
  const next = await askLaunch(coord, corrected, 'corrected-folder', 2)
  assert.equal(next.spawn_state, 'awaiting_user')
  assert.notEqual(next.spawn_id, first.spawn_id)
  assert.equal(rpcStarts(target).length, 1)
  assert.equal((await approveManually(f, next.spawn_id)).status, 200)
  await startReserved(f, target, coord, mission, next.spawn_id, 'corrected-worker')
  assert.equal(ready(await p.detail(), mission), 'assigned')
  assert.equal(rpcStarts(target).length, 2)
})

test('temporary approval refusal stays answerable for retry or denial', async (t) => {
  const f = await fleet(t)
  const { p, coord, target } = await launchFleet(t, { f })
  const [mission] = p.outcomes
  const { spawn_id: id } = await askLaunch(coord, launchScope(f, mission), 'retry-or-deny')
  target.close()
  await once(target.ws, 'close')
  assert.equal((await approveManually(f, id)).status, 422)
  assert.equal(getSpawn(f.s.db, id).state, 'awaiting_user')
  const item = { id: getSpawn(f.s.db, id).item_id }
  const trackerAnswer = await tap(f, item, { action: 'Approve' })
  assert.equal(trackerAnswer.status, 422)
  assert.equal(trackerAnswer.json.reason, 'continuation_blocked')
  const deny = () => POST(f.s, '/agent-spawn/answer', f.client, { request_id: id, decision: 'deny' })
  assert.equal((await deny()).status, 200)
  assert.equal((await deny()).status, 409)
  assert.equal((await approveManually(f, id)).status, 409)
  const detail = await p.detail()
  assert.equal(ready(detail, mission), 'stopped')
  assert.equal((await askLaunch(coord, launchScope(f, mission), 'after-denial', 2)).spawn_id, undefined)
})

for (const scenario of ['reserved', 'unknown']) {
  test(`${scenario} failure does not offer a new attempt`, async (t) => {
    const f = await fleet(t)
    const { p, coord, target } = await launchFleet(t, { f })
    const [mission] = p.outcomes
    const scope = launchScope(f, mission)
    const first = await askLaunch(coord, scope, 'first')
    assert.equal((await approveManually(f, first.spawn_id)).status, 200)
    const rpc = await startFor(target, first.spawn_id)
    if (scenario === 'reserved') {
      childOn(f, 'possibly-started')
      assert.equal((await reserve(f, mission, first.spawn_id, 'possibly-started')).status, 200)
    }
    target.send({ op: 'agent_response', request_id: rpc.request_id, to_device_id: 0, ok: false,
      error: { code: scenario === 'reserved' ? 'bad_workdir' : 'unknown' } })
    assert.equal((await launchOutcome(coord, first.spawn_id)).outcome, 'failed')
    assert.equal(ready(await p.detail(), mission), 'stopped')
    assert.equal((await askLaunch(coord, scope, 'second', 2)).spawn_id, undefined)
  })
}

test('expired managed requests remain terminal on card and Tracker', async (t) => {
  const f = await fleet(t)
  const { p, coord } = await launchFleet(t, { f })
  const [mission] = p.outcomes
  const { spawn_id: id } = await askLaunch(coord, launchScope(f, mission), 'expired-ask')
  expireSpawns(f.s.db, 0)
  assert.equal(getSpawn(f.s.db, id).state, 'expired')
  assert.equal((await approveManually(f, id)).status, 409)
  const expired = await tap(f, { id: getSpawn(f.s.db, id).item_id }, { action: 'Approve' })
  assert.equal(expired.status, 409)
  assert.equal(expired.json.reason, 'already_answered')
  assert.equal((await askLaunch(coord, launchScope(f, mission), 'after-expiry', 2)).spawn_id, undefined)
})

test('a newly protected box refuses a previously unsigned manual launch', async (t) => {
  const keyed = await startWithKey(t)
  const f = await fleet(t, keyed)
  const { p, coord, target } = await launchFleet(t, { f })
  const [mission] = p.outcomes
  const { spawn_id: id } = await askLaunch(coord, launchScope(f, mission), 'protect-after-answer')
  assert.equal((await approveManually(f, id)).status, 200)
  const rpc = await startFor(target, id)
  setDeviceProtected(f.s.db, f.owner.deviceId, true)
  childOn(f, 'unsigned')
  const result = await reserve(f, mission, id, 'unsigned')
  target.send({ op: 'agent_response', request_id: rpc.request_id, to_device_id: 0, ok: false, error: { code: 'continuation_blocked' } })
  assert.equal(result.status, 409)
  assert.equal((await launchOutcome(coord, id)).outcome, 'failed')
  assert.equal(getSpawn(f.s.db, id).child_convo_id, null)
})

test('a protected target uses the ordinary signed approval even with Coordinator auto-approval enabled', async (t) => {
  const keyed = await startWithKey(t)
  const f = await fleet(t, keyed)
  const { p, coord, target } = await launchFleet(t, { f })
  const [, mission] = p.outcomes
  const scope = launchScope(f, mission, { causes: [wakeCause] })
  enableAuto(f)
  setDeviceProtected(f.s.db, f.owner.deviceId, true)

  const { spawn_id: id } = await askLaunch(coord, scope, 'now-protected')
  await consentCard(f, id)
  const row = getSpawn(f.s.db, id)
  const item = (await f.s.http(`/items/${row.item_id}`, { token: f.client })).json.item
  assert.equal(item.step_up, true)
  assert.equal((await approveManually(f, id)).json.error, 'approval_required')
  assert.equal(rpcStarts(target).length, 0)
  const approval = await signConsent(f.s, { token: f.client, key: keyed.key, subject: item.subject })
  pinDevicePrivate(f.s.db, f.owner.deviceId, true)
  assert.equal((await approveManually(f, id, approval)).status, 422)
  pinDevicePrivate(f.s.db, f.owner.deviceId, false)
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
})

test('a linked protected launch binds its room and mission before the user signs', async (t) => {
  const keyed = await startWithKey(t)
  const f = await fleet(t, keyed)
  const { p, coord, target } = await launchFleet(t, { f })
  const [mission] = p.outcomes
  setDeviceProtected(f.s.db, f.owner.deviceId, true)
  const scope = launchScope(f, mission, { link: true, agent: null, model: '', effort: '' })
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

test('a sleeping target must reconnect with reservation support before a manual tap is spent', async (t) => {
  const wakes = []
  const s = await startTestServer({ waker: { enabled: true, wake: (name) => { wakes.push(name); return true } }, spawnWakeWaitMs: 2000 })
  t.after(() => s.close())
  const f = await fleet(t, { s })
  const { p, coord, target } = await launchFleet(t, { f })
  const [mission] = p.outcomes
  const { spawn_id: id } = await askLaunch(coord, launchScope(f, mission), 'sleep-before-tap')
  await consentCard(f, id)
  target.close()
  await once(target.ws, 'close')
  const answer = await approveManually(f, id)
  const older = await launchSocket(t, s, f.owner.token)
  assert.ok(wakes.includes('box-b'))
  assert.equal(answer.status, 422)
  assert.equal(answer.json.detail, 'continuation_blocked')
  assert.equal((await approveManually(f, id)).json.detail, 'continuation_blocked')
  assert.equal(getSpawn(s.db, id).state, 'awaiting_user')
  assert.equal(rpcStarts(older).length, 0)
  const upgraded = await launchSocket(t, s, f.owner.token, { features: ['managed_start'] })
  assert.equal((await approveManually(f, id)).status, 200)
  const rpc = await startFor(upgraded, id)
  childOn(f, 'awake-child')
  assert.equal((await reserve(f, mission, id, 'awake-child')).status, 200)
  startReceipt(upgraded, rpc, 'awake-child')
  assert.equal((await launchOutcome(coord, id)).outcome, 'started')
  assert.equal(rpcStarts(upgraded).length, 1)
})

test('the verified project root authorizes a ready worker under the Coordinator setting and later dependencies still require a merge', async (t) => {
  const f = await fleet(t)
  enableAuto(f)
  const { p, coord, target } = await launchFleet(t, { f })
  const [a, b, c] = p.outcomes
  const first = await askLaunch(coord, launchScope(f, a, { causes: [sourceCause(p.seq)] }), 'initial')
  await startReserved(f, target, coord, a, first.spawn_id, 'initial-child')
  const replay = await askLaunch(coord, launchScope(f, a, { causes: [wakeCause] }), 'replay')
  assert.equal(replay.spawn_id, first.spawn_id)
  assert.equal(replay.spawn_state, 'started')
  const second = await askLaunch(coord, launchScope(f, b, { causes: [wakeCause] }), 'wake')
  await startReserved(f, target, coord, b, second.spawn_id, 'wake-child')
  assert.equal(approvals(f).length, 2)
  assert.ok(approvals(f).every((a) => a.cause_ref === sourceCause(p.seq).ref))
  const blocked = await askLaunch(coord, launchScope(f, c, { causes: [wakeCause] }), 'blocked')
  assert.equal(blocked.kind, 'control')
  assert.equal(blocked.code, 'conflict')
  const binding = await p.bind()
  assert.equal(binding.status, 200)
  assert.equal((await finishItem(f, a.checks[0], 'done')).status, 200)
  assert.equal((await p.record(OBSERVATION(SCOPE))).json.error, 'merge_approval_required')
  assert.equal((await tap(f, binding.json.approval_item, { action: APPROVE })).status, 201)
  assert.equal((await p.record(OBSERVATION(SCOPE))).status, 200)
  const third = await askLaunch(coord, launchScope(f, c, { causes: [wakeCause] }), 'successor')
  await startReserved(f, target, coord, c, third.spawn_id, 'successor-child')
  assert.equal(rpcStarts(target).length, 3)
  assert.equal(approvals(f).length, 3)
})

for (const scenario of ['no intake causes', 'mixed intake', 'other-agent intake', 'integration intake', 'wrong source citation', 'unknown dispatch', 'mixed dispatch', 'integration dispatch', 'unrelated alert', 'setting off', 'consent off', 'user-only target']) {
  test(`manual card for ${scenario}`, async (t) => {
    const f = await fleet(t)
    enableAuto(f)
    const causesFor = (seq) => {
      switch (scenario) {
        case 'no intake causes': return undefined
        case 'mixed intake': return [sourceCause(seq), { kind: 'room_message', ref: 'room:other@1' }]
        case 'other-agent intake': return [{ kind: 'carry_on', ref: 'carry_on:other' }]
        case 'integration intake': return [sourceCause(seq), { kind: 'integration' }]
        case 'wrong source citation': return [sourceCause(seq + 100)]
        default: return [sourceCause(seq)]
      }
    }
    const { p, coord, target } = await launchFleet(t, { f, causesFor })
    if (scenario === 'setting off') setAutoApproveCoordinatorSpawns(f.s.db, f.alice.id, false)
    if (scenario === 'consent off') setConsentEnabled(f.s.db, f.alice.id, false)
    if (scenario === 'user-only target') setDeviceConsentUserOnly(f.s.db, f.owner.deviceId, true)
    const causes = scenario === 'unknown dispatch' ? undefined
      : scenario === 'mixed dispatch' ? [wakeCause, { kind: 'other' }]
      : scenario === 'integration dispatch' ? [wakeCause, { kind: 'integration' }]
      : scenario === 'unrelated alert' ? [{ kind: 'alert' }]
      : [wakeCause]
    const mission = p.outcomes[0]
    const ask = await askLaunch(coord, launchScope(f, mission, { causes }), 'manual')
    assert.ok(ask.spawn_id, JSON.stringify(ask))
    await consentCard(f, ask.spawn_id)
    assert.equal(getSpawn(f.s.db, ask.spawn_id).state, 'awaiting_user')
    assert.equal(approvals(f).length, 0)
    assert.equal(rpcStarts(target).length, 0)
  })
}

test('the hourly allowance is shared with earlier chat and spawn approvals and concurrent ready requests', async (t) => {
  const f = await fleet(t)
  enableAuto(f)
  const { p, coord, target } = await launchFleet(t, { f })
  for (let i = 0; i < AUTO_APPROVE_HOURLY_CAP - 1; i++) {
    recordConsentDecision(f.s.db, { userId: f.alice.id, kind: i % 2 ? 'chat' : 'spawn', askId: `previous-${i}`, decision: 'approve', convoId: 'coordinator', reason: AUTO_APPROVE_REASON })
  }
  const [a, b] = p.outcomes
  const requests = await Promise.all([a, b].map((mission) => askLaunch(coord, launchScope(f, mission, { causes: [wakeCause] }), `claim-${mission.id}`)))
  const rpc = (await target.waitFor((frame) => frame.request?.method === 'start_managed')).request
  const approved = requests.find(({ spawn_id }) => spawn_id === rpc.params.spawn_id)
  const manual = requests.find(({ spawn_id }) => spawn_id !== rpc.params.spawn_id)
  await consentCard(f, manual.spawn_id)
  assert.equal(getSpawn(f.s.db, manual.spawn_id).state, 'awaiting_user')
  assert.equal(approvals(f).length, AUTO_APPROVE_HOURLY_CAP)
  const mission = [a,b].find(({ num }) => num === rpc.params.mission_num)
  await startReserved(f, target, coord, mission, approved.spawn_id, 'last-allowed')
  assert.equal(rpcStarts(target).length, 1)
})

for (const edit of ['project title', 'mission body', 'planned check title', 'additional intake', 'project merge']) {
  test(`material ${edit} invalidates automatic authority even after change-back`, async (t) => {
    const f = await fleet(t)
    enableAuto(f)
    const { p, coord, target } = await launchFleet(t, { f })
    const [a] = p.outcomes
    const patch = (path, body) => f.s.http(path, { method: 'PATCH', token: f.client, body })
    if (edit === 'project title') {
      assert.equal((await patch(`/projects/${p.project.id}`, { title: 'changed' })).status, 200)
      assert.equal((await patch(`/projects/${p.project.id}`, { title: PLAN.project.title })).status, 200)
    } else if (edit === 'mission body') {
      assert.equal((await patch(`/missions/${a.id}`, { body: 'changed' })).status, 200)
      assert.equal((await patch(`/missions/${a.id}`, { body: '' })).status, 200)
    } else if (edit === 'planned check title') {
      assert.equal((await patch(`/items/${a.checks[0].id}`, { title: 'changed' })).status, 200)
      assert.equal((await patch(`/items/${a.checks[0].id}`, { title: PLAN.outcomes[0].checks[0].title })).status, 200)
    } else if (edit === 'additional intake') {
      const seq = await f.ask()
      assert.equal((await f.intake({ source_seq: seq, causes: [sourceCause(seq)], project: p.project.num, outcomes: [{ key: 'more', title: 'More work' }] })).status, 201)
    } else {
      const other = (await POST(f.s, '/projects', f.client, { title: 'Other project' })).json.project
      assert.equal((await POST(f.s, `/projects/${p.project.id}/merge`, f.client, { into: other.id })).status, 200)
    }
    const ask = await askLaunch(coord, launchScope(f, a, { causes: [wakeCause] }), 'edited')
    await consentCard(f, ask.spawn_id)
    assert.equal(getSpawn(f.s.db, ask.spawn_id).state, 'awaiting_user')
    assert.equal(approvals(f).length, 0)
    assert.equal(rpcStarts(target).length, 0)
  })
}

test('the exact original user window expires without renewal by a continuation wake', async (t) => {
  const f = await fleet(t)
  const { p, coord } = await launchFleet(t, { f })
  const ask = await askLaunch(coord, launchScope(f, p.outcomes[0], { causes: [wakeCause] }), 'window')
  const row = getSpawn(f.s.db, ask.spawn_id)
  const root = projectAutoRoot(f.s.db, row, { admission: false })
  assert.ok(root)
  assert.ok(projectAutoRoot(f.s.db, row, { admission: false, now: root.at + 48 * 60 * 60 * 1000 }))
  assert.equal(projectAutoRoot(f.s.db, row, { admission: false, now: root.at + 48 * 60 * 60 * 1000 + 1 }), null)
})

for (const scenario of ['setting off', 'protected target', 'prerequisite reopened']) {
  test(`managed automatic reservation revalidates ${scenario}`, async (t) => {
    const f = await fleet(t)
    enableAuto(f)
    const plan = { project: { title: 'Verify then continue' }, outcomes: [
      { key: 'a', title: 'First', checks: [{ key: 'check', title: 'Check' }] },
      { key: 'b', title: 'Second', depends_on: [{ outcome: 'a', gate: 'task_done', check: 'check' }] },
    ] }
    const { p, coord, target } = await launchFleet(t, { f, plan })
    const [a, b] = p.outcomes
    await finishItem(f, a.checks[0], 'done')
    const ask = await askLaunch(coord, launchScope(f, b, { causes: [wakeCause] }), 'policy-race')
    const rpc = await startFor(target, ask.spawn_id)
    if (scenario === 'setting off') setAutoApproveCoordinatorSpawns(f.s.db, f.alice.id, false)
    if (scenario === 'protected target') setDeviceProtected(f.s.db, f.owner.deviceId, true)
    if (scenario === 'prerequisite reopened') assert.equal((await POST(f.s, `/items/${a.checks[0].id}/reopen`, f.client, {})).status, 200)
    childOn(f, 'refused-worker')
    assert.equal((await reserve(f, b, ask.spawn_id, 'refused-worker')).status, 409)
    target.send({ op: 'agent_response', request_id: rpc.request_id, to_device_id: 0, ok: false, error: { code: 'continuation_blocked' } })
    assert.equal((await launchOutcome(coord, ask.spawn_id)).outcome, 'failed')
    assert.equal(getSpawn(f.s.db, ask.spawn_id).child_convo_id, null)
    assert.equal(approvals(f).length, 1)
  })
}

test('a Journal restart preserves the project source and reserved attempt without replaying starts', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'matron-continuation-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const dbPath = join(dir, 'journal.db')
  const setup = await startTestServer({ dbPath, continuationWake: false })
  const f = await fleet(t, { s: setup })
  enableAuto(f)
  const p = await setupPlan(f)
  const [mission] = p.outcomes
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
  const target = await launchSocket(t, f.s, f.owner.token, { features: ['managed_start'] })
  const scope = launchScope(f, mission, { link: true, causes: [wakeCause] })
  const { spawn_id: id } = await askLaunch(coord, scope, 'reserve-before-crash')
  const rpc = await startFor(target, id)
  assert.equal((await reserve(f, mission, id, 'crash-reservation-child')).status, 200)
  child.kill('SIGKILL')
  await exit

  const restarted = await startTestServer({ dbPath, continuationWake: false, revocationSweepMs: 25 })
  t.after(() => restarted.close())
  f.s = restarted
  const replayCoord = await launchSocket(t, restarted, f.coord.token, {}, 0)
  const replayTarget = await launchSocket(t, restarted, f.owner.token, { features: ['managed_start'] })
  const replay = await askLaunch(replayCoord, scope, 'replay-after-crash')
  assert.equal(replay.spawn_id, id)
  assert.equal(replay.replayed, true)
  assert.equal(getSpawn(restarted.db, id).child_convo_id, 'crash-reservation-child')
  assert.equal(approvals(f).length, 1)
  restarted.db.prepare('UPDATE agent_spawn_requests SET answered_at=? WHERE id=?').run(Date.now() - 10 * 60_000, id)
  startReceipt(replayTarget, rpc, 'crash-reservation-child')
  const outcome = await launchOutcome(replayCoord, id)
  assert.equal(outcome.outcome, 'failed')
  assertUnconfirmed(restarted.db, id)
  const again = await askLaunch(replayCoord, scope, 'replay-after-orphan')
  assert.equal(again.spawn_id, id)
  assert.equal(again.spawn_state, 'failed')
  assert.equal(rpcStarts(replayTarget).length, 0)
  assert.equal(approvals(f).length, 1)
})

test('acknowledging a dispatched pending generation does not deny its one reserved worker', async (t) => {
  const f = await fleet(t)
  enableAuto(f)
  const plan = { project: { title: 'Single mission' }, outcomes: [{ key: 'a', title: 'Release' }] }
  const { p, coord, target } = await launchFleet(t, { f, plan })
  const [mission] = p.outcomes
  const { spawn_id: id } = await askLaunch(coord, launchScope(f, mission, { causes: [wakeCause] }), 'ack-race')
  const rpc = await startFor(target, id)
  const detail = await p.detail()
  assert.equal((await p.post({ op: 'ack', generation: detail.generation })).json.ack_generation, detail.generation)
  childOn(f, 'one-child')
  childOn(f, 'second-child')
  assert.equal((await reserve(f, mission, id, 'one-child')).status, 200)
  assert.equal((await reserve(f, mission, id, 'one-child')).status, 200, 'lost reservation response is replayable')
  assert.equal((await reserve(f, mission, id, 'second-child')).status, 409)
  startReceipt(target, rpc, 'one-child')
  assert.equal((await launchOutcome(coord, id)).outcome, 'started')
  assert.equal(approvals(f).length, 1)
  assert.equal(rpcStarts(target).length, 1)
})

for (const change of ['opt-out', 'user-only target', 'reopened prerequisite']) {
  test(`a lost reservation acknowledgement rechecks ${change} before opening`, async (t) => {
    const f = await fleet(t)
    enableAuto(f)
    const plan = { project: { title: 'Recheck on retry' }, outcomes: [
      { key: 'a', title: 'First', checks: [{ key: 'check', title: 'Check' }] },
      { key: 'b', title: 'Second', depends_on: [{ outcome: 'a', gate: 'task_done', check: 'check' }] },
    ] }
    const { p, coord, target } = await launchFleet(t, { f, plan })
    const [a, b] = p.outcomes
    assert.equal((await finishItem(f, a.checks[0], 'done')).status, 200)
    const { spawn_id: id } = await askLaunch(coord, launchScope(f, b, { causes: [wakeCause] }), 'retry')
    const rpc = await startFor(target, id)
    childOn(f, 'reserved')
    assert.equal((await reserve(f, b, id, 'reserved')).status, 200)
    if (change === 'opt-out') setAutoApproveCoordinatorSpawns(f.s.db, f.alice.id, false)
    if (change === 'user-only target') setDeviceConsentUserOnly(f.s.db, f.owner.deviceId, true)
    if (change === 'reopened prerequisite') {
      assert.equal((await POST(f.s, `/items/${a.checks[0].id}/reopen`, f.client, {})).status, 200)
    }
    const retry = await reserve(f, b, id, 'reserved')
    target.send({ op: 'agent_response', request_id: rpc.request_id, to_device_id: 0, ok: false, error: { code: 'continuation_blocked' } })
    assert.equal(retry.status, 409)
    assert.equal((await launchOutcome(coord, id)).outcome, 'failed')
    assert.equal(getSpawn(f.s.db, id).child_convo_id, 'reserved')
    assert.equal(approvals(f).length, 1)
    assert.equal(rpcStarts(target).length, 1)
  })
}

test('a parked manual request remains manual when policy changes or dependencies reopen', async (t) => {
  const f = await fleet(t)
  const plan = { project: { title: 'Verify then continue' }, outcomes: [
    { key: 'a', title: 'First', checks: [{ key: 'check', title: 'Check' }] },
    { key: 'b', title: 'Second', depends_on: [{ outcome: 'a', gate: 'task_done', check: 'check' }] },
  ] }
  const { p, coord, target } = await launchFleet(t, { f, plan })
  const [a, b] = p.outcomes
  assert.equal((await finishItem(f, a.checks[0], 'done')).status, 200)
  const scope = launchScope(f, b, { causes: [wakeCause] })
  const parked = await askLaunch(coord, scope, 'manual-first')
  await consentCard(f, parked.spawn_id)
  const itemId = getSpawn(f.s.db, parked.spawn_id).item_id
  enableAuto(f)
  assert.equal((await POST(f.s, `/items/${a.checks[0].id}/reopen`, f.client, {})).status, 200)
  assert.equal((await approveManually(f, parked.spawn_id)).status, 422)
  assert.equal((await finishItem(f, a.checks[0], 'done')).status, 200)
  const replay = await askLaunch(coord, scope, 'still-manual')
  assert.equal(replay.spawn_id, parked.spawn_id)
  assert.equal(replay.spawn_state, 'awaiting_user')
  assert.equal(getSpawn(f.s.db, parked.spawn_id).item_id, itemId)
  assert.equal(approvals(f).length, 0)
  assert.equal((await approveManually(f, parked.spawn_id)).status, 200)
  await startReserved(f, target, coord, b, parked.spawn_id, 'manual-child')
  assert.equal(approvals(f).length, 0)
})

test('a user’s actual prompt tap can supply the original project source', async (t) => {
  const f = await fleet(t)
  enableAuto(f)
  const prompt = append(f.s.db, { userId: f.alice.id, convoId: 'coordinator', sender: 'agent:box-a', type: 'prompt', payload: { question: 'Plan the release?' } })
  f.clientWs.send({ op: 'prompt_reply', convo_id: 'coordinator', target_seq: prompt.seq, choice: 'Yes' })
  const { seq } = await f.clientWs.waitFor(({ type, payload }) => type === 'prompt_reply' && payload?.target_seq === prompt.seq)
  f.ask = async () => seq
  const { p, coord, target } = await launchFleet(t, { f })
  const [mission] = p.outcomes
  const { spawn_id: id } = await askLaunch(coord, launchScope(f, mission, { causes: [wakeCause] }), 'tap-root')
  await startReserved(f, target, coord, mission, id, 'tap-child')
  assert.equal(approvals(f)[0].cause_ref, sourceCause(seq).ref)
})

test('old source and delayed reservation use current Journal time, not the wake or ask time', async (t) => {
  const f = await fleet(t)
  enableAuto(f)
  const { p, coord, target } = await launchFleet(t, { f })
  const [a, b] = p.outcomes
  const first = await askLaunch(coord, launchScope(f, a, { causes: [wakeCause] }), 'before-expiry')
  const rpc = await startFor(target, first.spawn_id)
  f.s.db.prepare("UPDATE events SET ts=? WHERE user_id=? AND convo_id='coordinator' AND seq=?")
    .run(Date.now() - 49 * 60 * 60 * 1000, f.alice.id, p.seq)
  childOn(f, 'expired-reservation-child')
  assert.equal((await reserve(f, a, first.spawn_id, 'expired-reservation-child')).status, 409)
  target.send({ op: 'agent_response', request_id: rpc.request_id, to_device_id: 0, ok: false, error: { code: 'continuation_blocked' } })
  assert.equal((await launchOutcome(coord, first.spawn_id)).outcome, 'failed')
  const later = await askLaunch(coord, launchScope(f, b, { causes: [wakeCause] }), 'post-expiry')
  await consentCard(f, later.spawn_id)
  assert.equal(getSpawn(f.s.db, later.spawn_id).state, 'awaiting_user')
  assert.equal(rpcStarts(target).length, 1)
  assert.equal(approvals(f).length, 1)
})

test('an existing project and newly appended plan cannot be promoted by a recent user citation', async (t) => {
  const f = await fleet(t)
  enableAuto(f)
  const { project } = (await POST(f.s, '/projects', f.coord.token, { title: 'Earlier project', convo_id: 'coordinator' })).json
  const { p, coord, target } = await launchFleet(t, { f, plan: { ...PLAN, project: project.num } })
  const [mission] = p.outcomes
  const { spawn_id: id } = await askLaunch(coord, launchScope(f, mission, { causes: [sourceCause(p.seq)] }), 'existing')
  await consentCard(f, id)
  const approval = await POST(f.s, '/consent/answer', f.coord.token, { convo_id: 'coordinator', kind: 'spawn', id, decision: 'approve', reason: 'user asked' })
  assert.equal(approval.status, 403)
  assert.equal(getSpawn(f.s.db, id).state, 'awaiting_user')
  assert.equal(rpcStarts(target).length, 0)
})

test('moving an ordinary mission into a project and back invalidates its managed provenance', async (t) => {
  const f = await fleet(t)
  enableAuto(f)
  const { p, coord, target } = await launchFleet(t, { f })
  const other = (await POST(f.s, '/projects', f.client, { title: 'External work' })).json.project
  const newMission = await POST(f.s, '/missions', f.owner.token, { title: 'External work', convo_id: 'merge-owner', attach: false, project: other.num })
  assert.equal(newMission.status, 201)
  const patch = (project) => f.s.http(`/missions/${newMission.json.mission.id}`, { method: 'PATCH', token: f.client, body: { project } })
  assert.equal((await patch(p.project.num)).status, 200)
  assert.equal((await patch(other.num)).status, 200)
  const { spawn_id: id } = await askLaunch(coord, launchScope(f, p.outcomes[0], { causes: [wakeCause] }), 'after-move')
  await consentCard(f, id)
  assert.equal(getSpawn(f.s.db, id).state, 'awaiting_user')
  assert.equal(approvals(f).length, 0)
  assert.equal(rpcStarts(target).length, 0)
})

test('fresh continuation projects expose no per-launch approval surfaces', async (t) => {
  const f = await fleet(t)
  const p = await setupPlan(f)
  for (const token of [f.client, f.coord.token]) {
    const { json } = await f.s.http(`/projects/${p.project.id}`, { token })
    assert.ok(json.continuation)
    assert.equal('launch_approval' in json, false)
    assert.equal('launch_proposals' in json, false)
  }
  assert.equal((await POST(f.s, `/projects/${p.project.id}/launch-approval`, f.client, { op: 'create' })).status, 404)
  assert.equal((await p.post({ op: 'propose_launches', launches: [] })).status, 400)
  assert.deepEqual(f.s.db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'project_launch_%'").all(), [])
})

test('a continuation wake without pending reconciliation cannot supply automatic consent', async (t) => {
  const f = await fleet(t)
  enableAuto(f)
  const { p, coord, target } = await launchFleet(t, { f })
  const [a] = p.outcomes
  // The coordinator cannot normally acknowledge ready work. Emulate the
  // persisted acknowledged generation to exercise the independent check
  // against a stale wake arriving after reconciliation.
  f.s.db.prepare('UPDATE project_continuation SET ack_generation=generation WHERE project_id=?').run(p.project.id)
  assert.deepEqual((await f.pending()).json.projects, [])
  const { spawn_id: id } = await askLaunch(coord, launchScope(f, a, { causes: [wakeCause] }), 'stale-wake')
  await consentCard(f, id)
  assert.equal(getSpawn(f.s.db, id).state, 'awaiting_user')
  assert.equal(approvals(f).length, 0)
  assert.equal(rpcStarts(target).length, 0)
})

test('changing and restoring a dependency edge invalidates provenance', async (t) => {
  const f = await fleet(t)
  enableAuto(f)
  const { p, coord, target } = await launchFleet(t, { f })
  const [a, b, c] = p.outcomes
  // Edges have no independent edit endpoint. Exercise the database-level
  // safeguard against an edit that restores the original dependency graph.
  const edge = f.s.db.prepare('SELECT * FROM mission_prerequisites WHERE mission_id=? AND gate=?').get(c.id, 'task_done')
  f.s.db.transaction(() => {
    f.s.db.prepare('UPDATE mission_prerequisites SET prerequisite_mission_id=? WHERE mission_id=? AND gate=?').run(b.id, c.id, 'task_done')
    f.s.db.prepare('UPDATE mission_prerequisites SET prerequisite_mission_id=? WHERE mission_id=? AND gate=?').run(edge.prerequisite_mission_id, c.id, 'task_done')
  })()
  assert.deepEqual(f.s.db.prepare('SELECT * FROM mission_prerequisites WHERE mission_id=? AND gate=?').get(c.id, 'task_done'), edge)
  const { spawn_id: id } = await askLaunch(coord, launchScope(f, a, { causes: [wakeCause] }), 'edge-edited-back')
  await consentCard(f, id)
  assert.equal(getSpawn(f.s.db, id).state, 'awaiting_user')
  assert.equal(approvals(f).length, 0)
  assert.equal(rpcStarts(target).length, 0)
})

test('panic invalidates an automatic approval before reservation even if the account is cleared', async (t) => {
  const panicToken = 'panic_' + 'p'.repeat(40)
  const s = await startTestServer({ panic: { token: panicToken, account: 'alice' }, continuationWake: false, spawnStartTimeoutMs: 2000 })
  t.after(() => s.close())
  const f = await fleet(t, { s })
  enableAuto(f)
  const { p, coord, target } = await launchFleet(t, { f })
  const [a] = p.outcomes
  const scope = launchScope(f, a, { causes: [wakeCause] })
  const { spawn_id: id } = await askLaunch(coord, scope, 'before-panic')
  const rpc = await startFor(target, id)
  childOn(f, 'panic-refused-child')
  assert.equal((await POST(s, '/panic', panicToken, { source: 'fixture' })).status, 200)
  assert.equal((await launchOutcome(coord, id)).outcome, 'failed')
  assert.equal((await reserve(f, a, id, 'panic-refused-child')).status, 409)
  assert.equal(clearPanic(s.db, f.alice.id), true)
  f.client = createClientDevice(s.db, f.alice.id, 'restored-phone').token
  f.clientWs = await launchSocket(t, s, f.client)
  enableAuto(f)
  assert.equal((await reserve(f, a, id, 'panic-refused-child')).status, 409, 'clearing and enabling auto-approval cannot revive this approval')
  startReceipt(target, rpc, 'panic-refused-child')
  const replay = await askLaunch(coord, scope, 'after-panic')
  assert.equal(replay.spawn_id, id)
  assert.equal(replay.spawn_state, 'failed')
  assert.equal(getSpawn(s.db, id).child_convo_id, null)
  assert.equal(rpcStarts(target).length, 1)
  assert.equal(approvals(f).length, 1)
})
