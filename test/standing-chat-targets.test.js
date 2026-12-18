// Standing chat targets (src/standing-chat-targets.js): an invite from one of
// the user's own sessions to a listed box is approved by the journal at once,
// with no card, no tracker mirror and no Coordinator; any ask that fails a
// guard gets its card as before.
import test from 'node:test'
import assert from 'node:assert/strict'
import { fleet, parkInviteAsk, settle } from './consent-fleet.js'
import { upsertConversation, append } from '../src/journal.js'
import { HOP_TTL_MS } from '../src/cause-hops.js'
import { getParticipant } from '../src/participants.js'
import { coordinatorApprovalsSince } from '../src/consent.js'
import { parseStandingChatTargets, standingChatApprovalsSince } from '../src/standing-chat-targets.js'

const integration = { kind: 'integration', ref: 'item:7@2026-11-02T10:00:00.000Z' }
const cards = (f, room = 'room') => f.s.db.prepare("SELECT COUNT(*) c FROM events WHERE convo_id=? AND type='permission_request'").get(room).c
const mirrors = (f) => f.s.db.prepare("SELECT COUNT(*) c FROM items WHERE consent='chat'").get().c
const decisions = (f) => f.s.db.prepare('SELECT kind, decision, cause_kind, cause_ref, reason FROM consent_decisions ORDER BY id').all().map((r) => ({ ...r }))
const state = (f, room = 'room') => getParticipant(f.s.db, room, f.targetDev.deviceId)?.state

// A fleet whose target box ("opal") is a standing chat target.
async function standing(t, opts = {}) {
  const targets = new Set()
  const f = await fleet(t, { standingChatTargets: targets, ...opts })
  targets.add(f.targetDev.deviceId)
  return f
}
const expectCard = async (f, room = 'room') => {
  await settle()
  assert.equal(state(f, room), 'awaiting_user')
  assert.equal(cards(f, room), 1)
}

test('parseStandingChatTargets keeps positive integer ids and reports the rest', () => {
  const { targets, bad } = parseStandingChatTargets(' 12, 34,,abc,0,-5, 56 ')
  assert.deepEqual([...targets], [12, 34, 56])
  assert.deepEqual(bad, ['abc', '0', '-5'])
  assert.equal(parseStandingChatTargets(undefined).targets.size, 0)
  assert.equal(parseStandingChatTargets('').targets.size, 0)
})

test('off by default: an invite parks with its card and mirror, and nothing is approved', async (t) => {
  const f = await fleet(t)
  await parkInviteAsk(f)
  await expectCard(f)
  assert.equal(mirrors(f), 1)
  assert.deepEqual(decisions(f), [])
})

test('an invite to a standing target opens at once: no card, no mirror, one decision row naming the setting', async (t) => {
  const f = await standing(t)
  await parkInviteAsk(f)
  await f.target.waitFor((x) => x.kind === 'invite' && x.room_id === 'room')
  assert.notEqual(state(f), 'awaiting_user')
  assert.equal(cards(f), 0)
  assert.equal(mirrors(f), 0)
  assert.deepEqual(decisions(f), [{ kind: 'chat', decision: 'approve', cause_kind: 'setting', cause_ref: 'standing_chat_targets', reason: 'auto-approved (standing chat target)' }])
  // The room gets the audit event, with the cause.
  const ev = f.s.db.prepare("SELECT payload FROM events WHERE convo_id='room' AND type='consent_decision'").get()
  const p = JSON.parse(ev.payload)
  assert.deepEqual({ decision: p.decision, auto: p.auto, cause: p.cause }, { decision: 'approve', auto: true, cause: { kind: 'setting', ref: 'standing_chat_targets' } })
  // These are not the Coordinator's approvals: they use none of its cap.
  assert.equal(coordinatorApprovalsSince(f.s.db, f.alice.id, 0), 0)
  assert.equal(standingChatApprovalsSince(f.s.db, f.alice.id, 0), 1)
})

test('an invite to a box that is not listed gets its card', async (t) => {
  const targets = new Set([999999])
  const f = await fleet(t, { standingChatTargets: targets })
  await parkInviteAsk(f)
  await expectCard(f)
})

test('a user-only, protected or private target keeps its card', async (t) => {
  for (const col of ['consent_user_only', 'protected', 'private']) {
    const f = await standing(t)
    f.s.db.prepare(`UPDATE devices SET ${col}=1 WHERE id=?`).run(f.targetDev.deviceId)
    if (col === 'private') f.s.db.prepare('UPDATE devices SET private=1 WHERE id=?').run(f.askerDev.deviceId)
    await parkInviteAsk(f)
    await expectCard(f)
    assert.deepEqual(decisions(f), [], col)
  }
})

test('a user-only asking box keeps the card too', async (t) => {
  const f = await standing(t)
  f.s.db.prepare('UPDATE devices SET consent_user_only=1 WHERE id=?').run(f.askerDev.deviceId)
  await parkInviteAsk(f)
  await expectCard(f)
})

test('an integration anywhere in the ask\'s causes keeps the card', async (t) => {
  const f = await standing(t)
  await parkInviteAsk(f, { causes: [integration] })
  await expectCard(f)
  assert.deepEqual(decisions(f), [])
})

test('past the daily cap the next invite gets its card', async (t) => {
  const f = await standing(t, { standingChatDailyCap: 1 })
  upsertConversation(f.s.db, { id: 'room2', ownerUserId: f.alice.id, title: 'room2', agentDeviceId: f.askerDev.deviceId })
  await parkInviteAsk(f)
  await f.target.waitFor((x) => x.kind === 'invite' && x.room_id === 'room')
  await parkInviteAsk(f, { room: 'room2' })
  await expectCard(f, 'room2')
  assert.equal(standingChatApprovalsSince(f.s.db, f.alice.id, 0), 1)
})

test('a room that already holds another user\'s box keeps the card', async (t) => {
  const f = await standing(t)
  const { createUser, createAgent } = await import('../src/auth.js')
  const bob = await createUser(f.s.db, 'bob', 'pw')
  const bobDev = createAgent(f.s.db, bob.id, 'bob-box')
  f.s.db.prepare("INSERT INTO convo_agents(convo_id, agent_device_id, state, initiator_device_id, created_at) VALUES('room', ?, 'joined', ?, ?)").run(bobDev.deviceId, f.askerDev.deviceId, Date.now())
  await parkInviteAsk(f)
  await expectCard(f)
})

// A room message the ask cites: recent, or older than the journal keeps its
// hops. → its seq.
const roomMessage = (f, { old = false } = {}) => {
  const { seq } = append(f.s.db, { userId: f.alice.id, convoId: 'room', sender: 'agent:coord-box', type: 'text', payload: { body: 'please hand this on' } })
  if (old) f.s.db.prepare('UPDATE events SET ts=? WHERE user_id=? AND seq=?').run(Date.now() - HOP_TTL_MS - 2 * 3600 * 1000, f.alice.id, seq)
  return seq
}
const haveIntegration = (f) => f.s.db.prepare("INSERT INTO devices(user_id, kind, name, token_hash, created_at) VALUES(?, 'integration', 'ci', ?, ?)").run(f.alice.id, `integ-${Math.random()}`, Date.now())

test('an old cited message with an integration behind it keeps the card, before and after its hop is pruned', async (t) => {
  for (const pruned of [false, true]) {
    const f = await standing(t)
    haveIntegration(f)
    const seq = roomMessage(f, { old: true })
    if (!pruned) {
      f.s.db.prepare("INSERT INTO cause_hops(user_id, key, room_id, seq, from_convo_id, coordinator, causes, integration, lineage_checked, created_at) VALUES(?,?,?,?,?,0,?,1,1,?)")
        .run(f.alice.id, `room:room@${seq}`, 'room', seq, 'ask', JSON.stringify([integration]), Date.now())
    }
    await parkInviteAsk(f, { causes: [{ kind: 'room_message', ref: `room:room@${seq}` }] })
    await expectCard(f)
    assert.deepEqual(decisions(f), [], pruned ? 'pruned' : 'kept')
  }
})

test('a recent cited message with a clean lineage still opens at once', async (t) => {
  const f = await standing(t)
  haveIntegration(f)
  const seq = roomMessage(f)
  await parkInviteAsk(f, { causes: [{ kind: 'room_message', ref: `room:room@${seq}` }] })
  await f.target.waitFor((x) => x.kind === 'invite' && x.room_id === 'room')
  assert.equal(cards(f), 0)
})

test('a range cite that starts on a recent seq of another room but spans an old message of this room keeps the card', async (t) => {
  const f = await standing(t)
  haveIntegration(f)
  upsertConversation(f.s.db, { id: 'other', ownerUserId: f.alice.id, title: 'other', agentDeviceId: f.askerDev.deviceId })
  const { seq: start } = append(f.s.db, { userId: f.alice.id, convoId: 'other', sender: 'agent:asker-box', type: 'text', payload: { body: 'elsewhere' } })
  const old = roomMessage(f, { old: true })
  const end = roomMessage(f)
  assert.ok(start < old && old < end)
  await parkInviteAsk(f, { causes: [{ kind: 'room_message', ref: `room:room@${start}-${end}` }] })
  await expectCard(f)
})

test('a reversed range cite keeps the card', async (t) => {
  const f = await standing(t)
  haveIntegration(f)
  const a = roomMessage(f)
  const b = roomMessage(f)
  await parkInviteAsk(f, { causes: [{ kind: 'room_message', ref: `room:room@${b}-${a}` }] })
  await expectCard(f)
})

test('with the Coordinator card hold on, a standing target still opens at once and leaves no hold behind', async (t) => {
  const f = await standing(t, { consentCardHoldMs: 300000 })
  await parkInviteAsk(f)
  await f.target.waitFor((x) => x.kind === 'invite' && x.room_id === 'room')
  assert.equal(cards(f), 0)
  assert.equal(mirrors(f), 0)
  assert.equal(f.s.db.prepare('SELECT COUNT(*) c FROM consent_holds').get().c, 0)
})
