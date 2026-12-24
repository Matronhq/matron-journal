import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { startTestServer } from './helpers.js'
import { createUser, createAgent, createClientDevice } from '../src/auth.js'
import { upsertConversation, append } from '../src/journal.js'
import { pinDevicePrivate } from '../src/db.js'
import { setCoordinatorConvoId } from '../src/coordinator.js'
import { recordJoined } from '../src/participants.js'
import { setIntegrationsEnabled, setIntegrationLimit } from '../src/integration-api.js'
import { insertIntegration, newIntegrationToken, hashIntegrationToken } from '../src/integrations.js'
import { signAccount, TEST_PUBLIC_URL } from './approval-helpers.js'
import { attachKey } from './integration-stepup-helpers.js'
import { handoverPreview } from '../src/handover.js'

// Four paths that now follow the rule their siblings already use: a
// transfer is sent from a top-level conversation (as spawn_request and
// agent_invite are), GET /routines leaves out what a private box wrote for
// an ordinary agent (as GET /memories does), a hand-over copies only the
// replies another person's view of the thread shows (as a read share
// does), and raising an integration's push level or a daily cap needs the
// same signature as adding a scope.

const post = (s, token, p, body = {}) => s.http(p, { method: 'POST', token, body })

test('POST /transfers: a sub-chat cannot be the conversation a file is sent from', async (t) => {
  const s = await startTestServer({ transferMaxBytes: 100 })
  t.after(() => s.close())
  const alice = await createUser(s.db, 'alice', 'pw')
  const a = createAgent(s.db, alice.id, 'box-a')
  const b = createAgent(s.db, alice.id, 'box-b')
  const add = (id, dev, parent = null) => s.db.prepare("INSERT INTO conversations(id, owner_user_id, title, session_state, created_at, agent_device_id, parent_convo_id) VALUES(?,?,?,'running',?,?,?)")
    .run(id, alice.id, id, Date.now(), dev, parent)
  add('top', b.deviceId)
  add('top-sub', b.deviceId, 'top')
  add('pair', a.deviceId)
  recordJoined(s.db, { convoId: 'pair', agentDeviceId: b.deviceId, initiatorDeviceId: a.deviceId })
  const body = (from) => ({ room_id: 'pair', from_convo_id: from, name: 'notes.txt', size: 25, sha256: 'a'.repeat(64), content_type: 'text/plain', reason: 'r', scan: { verdict: 'clean', findings: [] } })
  const sub = await post(s, b.token, '/transfers', body('top-sub'))
  assert.equal(sub.status, 404)
  assert.equal(sub.json.error, 'not_found')
  assert.equal(s.db.prepare('SELECT COUNT(*) n FROM transfers').get().n, 0)
  const top = await post(s, b.token, '/transfers', body('top'))
  assert.equal(top.status, 201)
})

test('GET /routines: a routine a private-box Coordinator wrote is not an ordinary agent\'s to read', async (t) => {
  const s = await startTestServer({ routinesSweepIntervalMs: 3600_000 })
  t.after(() => s.close())
  const alice = await createUser(s.db, 'alice', 'pw')
  const coordDev = createAgent(s.db, alice.id, 'box-p')
  const plain = createAgent(s.db, alice.id, 'box-a')
  const phone = createClientDevice(s.db, alice.id, 'phone')
  upsertConversation(s.db, { id: 'coord', ownerUserId: alice.id, title: 'Coordinator', agentDeviceId: coordDev.deviceId })
  setCoordinatorConvoId(s.db, alice.id, 'coord')
  pinDevicePrivate(s.db, coordDev.deviceId, true)
  const { seq } = append(s.db, { userId: alice.id, convoId: 'coord', sender: 'user:alice', type: 'text', payload: { body: 'set that up' } })
  const made = await post(s, coordDev.token, '/routines', {
    name: 'quiet-sweep', title: 'Quiet sweep', schedule: '5 7 * * *', prompt: 'PRIVATE-ROUTINE-WORDS', convo_id: 'coord', causes: [{ kind: 'user_message', ref: `coord:${seq}` }],
  })
  assert.equal(made.status, 201)

  const names = async (token) => (await s.http('/routines', { token })).json.routines.map((r) => r.name)
  assert.ok(!(await names(plain.token)).includes('quiet-sweep'))
  assert.equal((await s.http('/routines/quiet-sweep', { token: plain.token })).status, 404)
  assert.equal((await s.http(`/routines/${made.json.routine.id}`, { token: plain.token })).status, 404)
  assert.equal(made.json.routine.origin_private, true)
  // The user and the private box itself still see it.
  assert.ok((await names(phone.token)).includes('quiet-sweep'))
  assert.ok((await names(coordDev.token)).includes('quiet-sweep'))

  // A routine the user wrote is listed to every agent, as before.
  assert.equal((await post(s, phone.token, '/routines', { name: 'open-sweep', title: 'Open sweep', schedule: '5 8 * * *', prompt: 'hello' })).status, 201)
  assert.ok((await names(plain.token)).includes('open-sweep'))
})

test('mission hand-over copies only the replies a read share shows', async (t) => {
  const mediaDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sibling-ho-'))
  t.after(() => fs.rmSync(mediaDir, { recursive: true, force: true }))
  const s = await startTestServer({ mediaDir })
  t.after(() => s.close())
  const alice = await createUser(s.db, 'alice', 'pw')
  await createUser(s.db, 'bob', 'pw')
  const box = createAgent(s.db, alice.id, 'box-a')
  const privBox = createAgent(s.db, alice.id, 'box-b')
  upsertConversation(s.db, { id: 'work', ownerUserId: alice.id, title: 'Work', agentDeviceId: box.deviceId })
  upsertConversation(s.db, { id: 'side', ownerUserId: alice.id, title: 'Side', agentDeviceId: privBox.deviceId })
  const login = async (n) => (await post(s, null, '/login', { username: n, password: 'pw', device_name: `${n}-phone` })).json.token
  const tA = await login('alice')
  const tB = await login('bob')
  assert.equal((await post(s, tA, '/contacts', { user: 'bob' })).status < 300, true)
  const theirs = (await s.http('/contacts', { token: tB })).json.contacts.find((c) => c.state === 'pending_in')
  assert.equal((await post(s, tB, `/contacts/${theirs.id}/answer`, { decision: 'approve' })).status, 200)

  const upload = async (text) => {
    const r = await fetch(`${s.base}/media`, { method: 'POST', headers: { authorization: `Bearer ${tA}`, 'content-type': 'text/plain' }, body: Buffer.from(text) })
    return (await r.json()).media_id
  }
  const bodyBlob = await upload('item body file')
  const privBlob = await upload('private box file')
  const openBlob = await upload('ordinary box file')
  const m = (await post(s, box.token, '/missions', { convo_id: 'work', title: 'Garden', attach: false })).json.mission
  const made = await post(s, box.token, '/items', { convo_id: 'work', kind: 'task', title: 'Beds', attachments: [{ blob_ref: bodyBlob, mime: 'text/plain', name: 'body.txt', size: 14 }] })
  assert.equal(made.status < 300, true, JSON.stringify(made.json))
  const it = made.json.item
  assert.equal((await s.http(`/items/${it.id}`, { method: 'PATCH', token: tA, body: { mission: m.num } })).status, 200)
  const c1 = await post(s, privBox.token, `/items/${it.id}/comments`, { convo_id: 'side', body: 'PRIVATE-BOX-WORDS', attachments: [{ blob_ref: privBlob, mime: 'text/plain', name: 'p.txt', size: 16 }] })
  assert.equal(c1.status < 300, true, JSON.stringify(c1.json))
  const c2 = await post(s, box.token, `/items/${it.id}/comments`, { convo_id: 'work', body: 'ORDINARY-BOX-WORDS', attachments: [{ blob_ref: openBlob, mime: 'text/plain', name: 'o.txt', size: 17 }] })
  assert.equal(c2.status < 300, true, JSON.stringify(c2.json))
  pinDevicePrivate(s.db, privBox.deviceId, true)

  const ask = await post(s, box.token, `/missions/${m.id}/shares`, { contact: 'bob', level: 'owner', brief: 'Over to you.', convo_id: 'work' })
  assert.equal(ask.status, 202, JSON.stringify(ask.json))
  const gid = ask.json.grant.id
  // The owner's card lists what will cross: one reply, and the body's and
  // the ordinary box's files, never the private box's.
  const preview = handoverPreview(s.db, { kind: 'mission', id: m.id, ownerUserId: alice.id })
  assert.equal(preview.comments, 1)
  assert.deepEqual(preview.attachments.map((a) => a.media_id).sort(), [bodyBlob, openBlob].sort())

  assert.equal((await post(s, tA, `/grants/${gid}/answer`, { decision: 'approve' })).status, 200)
  const mirror = (await s.http('/items?label=consent&state=open', { token: tB })).json.items.find((i) => i.consent === 'handover')
  const tap = await post(s, tB, `/items/${mirror.id}/comments`, { action: 'Accept' })
  assert.equal(tap.status, 200, JSON.stringify(tap.json))
  const copyId = tap.json.grant.copy_id
  const copy = (await s.http('/items?state=open&limit=100', { token: tB })).json.items.find((i) => i.mission_id === copyId)
  const thread = (await s.http(`/items/${copy.id}`, { token: tB })).json
  const all = JSON.stringify(thread)
  assert.ok(!all.includes('PRIVATE-BOX-WORDS'))
  assert.ok(all.includes('ORDINARY-BOX-WORDS'))
  // Two files crossed (the item body's and the ordinary reply's), as
  // copies; nothing of the private box's.
  const names = [...(thread.item?.attachments ?? []), ...thread.comments.flatMap((x) => x.attachments ?? [])].map((a) => a.name)
  assert.ok(!names.includes('p.txt'))
  assert.ok(names.includes('body.txt'))
  assert.ok(names.includes('o.txt'))
  const copied = s.db.prepare('SELECT COUNT(*) n FROM blobs WHERE owner_user_id=(SELECT id FROM users WHERE name=?)').get('bob').n
  assert.equal(copied, 2)
})

test('PATCH /integrations/:id: raising the push level or a daily cap needs the signature adding a scope does', async (t) => {
  const s = await startTestServer({ publicUrl: TEST_PUBLIC_URL })
  t.after(() => s.close())
  const alice = await createUser(s.db, 'alice', 'pw')
  const phone = createClientDevice(s.db, alice.id, 'phone')
  setIntegrationsEnabled(s.db, true)
  setIntegrationLimit(s.db, 'perMinute', 100000)
  const key = attachKey(s.db, alice.id, phone.deviceId)
  const { deviceId: id } = insertIntegration(s.db, { userId: alice.id, slug: 'ci', displayName: 'CI', scopes: ['messages', 'notices', 'questions'], tokenHash: hashIntegrationToken(newIntegrationToken()) })
  s.db.prepare("UPDATE integrations SET push_level='quiet', caps=? WHERE device_id=?").run(JSON.stringify({ questions: 5, notices: 10 }), id)
  const patch = (body) => s.http(`/integrations/${id}`, { method: 'PATCH', token: phone.token, body })
  const stored = () => s.db.prepare('SELECT push_level, caps FROM integrations WHERE device_id=?').get(id)

  for (const body of [{ push_level: 'normal' }, { caps: { questions: 1000, notices: 10 } }, { caps: null }, { display_name: 'CI 2', caps: { questions: 5, notices: 11 } }]) {
    const r = await patch(body)
    assert.equal(r.status, 403, JSON.stringify(body))
    assert.equal(r.json.error, 'approval_required')
  }
  assert.deepEqual(stored(), { push_level: 'quiet', caps: '{"questions":5,"notices":10}' })

  // Lowering stays unsigned.
  assert.equal((await patch({ caps: { questions: 3, notices: 10 } })).status, 200)
  assert.equal((await patch({ caps: { questions: 3 } })).status, 403)
  assert.equal((await patch({ push_level: 'quiet', caps: { questions: 2, notices: 8 } })).status, 200)

  // Signed over what the integration ends with, it goes through.
  const subject = { op: 'integration_limits', integration: String(id), scopes: 'messages,notices,questions', push_level: 'normal', caps: 'questions=40,notices=8' }
  const approval = await signAccount(s, { token: phone.token, key, subject })
  const ok = await patch({ push_level: 'normal', caps: { notices: 8, questions: 40 }, approval })
  assert.equal(ok.status, 200, JSON.stringify(ok.json))
  assert.deepEqual(stored(), { push_level: 'normal', caps: '{"questions":40,"notices":8}' })
})
