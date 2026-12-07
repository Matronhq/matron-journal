import test from 'node:test'
import assert from 'node:assert/strict'
import { createUser, createAgent } from '../src/auth.js'
import { upsertConversation, append } from '../src/journal.js'
import { openDb } from '../src/db.js'
import { setMarkedUnread, unreadMarkChanges, clearOnRead } from '../src/unread-marks.js'
import { startTestServer, makeWsClient } from './helpers.js'

async function fleet(t) {
  const s = await startTestServer({})
  t.after(() => s.close())
  const alice = await createUser(s.db, 'alice', 'pw')
  const bob = await createUser(s.db, 'bob', 'pw')
  const box = createAgent(s.db, alice.id, 'box-a')
  upsertConversation(s.db, { id: 'c1', ownerUserId: alice.id, title: 'C1', agentDeviceId: box.deviceId })
  upsertConversation(s.db, { id: 'b1', ownerUserId: bob.id, title: 'B1' })
  const login = async (username, device_name) => (await s.http('/login', { method: 'POST', body: { username, password: 'pw', device_name } })).json.token
  const client = await login('alice', 'mac')
  const other = await login('alice', 'phone')
  const stranger = await login('bob', 'mac')
  return { s, alice, box, client, other, stranger }
}

const change = (marked_unread) => ({ convo_id: 'c1', marked_unread })
const post = (s, token, unread, convo_ids = ['c1']) => s.http('/unread-marks', { method: 'POST', token, body: { convo_ids, unread } })

test('unread marks: timestamp catch-up and durable clears', async (t) => {
  const db = openDb(':memory:')
  t.after(() => db.close())
  const alice = await createUser(db, 'alice', 'pw')
  upsertConversation(db, { id: 'c1', ownerUserId: alice.id, title: 'C1' })
  assert.deepEqual(unreadMarkChanges(db, alice.id), { changes: [], at: 0 })
  assert.deepEqual(setMarkedUnread(db, alice.id, ['c1'], true, { now: 100 }), [change(true)])
  assert.deepEqual(unreadMarkChanges(db, alice.id, 100), { changes: [change(true)], at: 100 })
  assert.deepEqual(clearOnRead(db, alice.id, 'c1', 200), change(false))
  assert.equal(clearOnRead(db, alice.id, 'c1', 300), null)
  assert.deepEqual(unreadMarkChanges(db, alice.id), { changes: [], at: 0 })
  assert.deepEqual(unreadMarkChanges(db, alice.id, 100), { changes: [change(false)], at: 200 })
})

test('/unread-marks: ownership, idempotence, count and validation', async (t) => {
  const { s, alice, box, client } = await fleet(t)
  append(s.db, { userId: alice.id, convoId: 'c1', sender: 'agent:box-a', type: 'text', payload: { body: 'hi' } })
  const count = () => s.db.prepare("SELECT unread_count FROM conversations WHERE id='c1'").get().unread_count
  assert.equal(count(), 1)
  assert.equal((await s.http('/unread-marks')).status, 401)
  assert.equal((await s.http('/unread-marks', { token: box.token })).status, 403)
  assert.equal((await post(s, box.token, true)).status, 403)
  for (const body of [{}, { convo_ids: [], unread: true }, { convo_ids: ['c1'], unread: 'yes' }, { convo_ids: [1], unread: true }, { convo_ids: Array(501).fill('c1'), unread: true }]) {
    assert.equal((await s.http('/unread-marks', { method: 'POST', token: client, body })).status, 400)
  }
  assert.equal((await s.http('/unread-marks?since=-1', { token: client })).status, 400)
  const r = await post(s, client, true, ['c1', 'c1', 'b1', 'missing'])
  assert.equal(r.status, 200)
  assert.deepEqual(r.json, { changes: [change(true)] })
  assert.deepEqual((await post(s, client, true)).json, { changes: [] })
  assert.deepEqual((await s.http('/unread-marks', { token: client })).json.changes, [change(true)])
  assert.equal(count(), 1)
  assert.deepEqual((await post(s, client, false)).json, { changes: [change(false)] })
  assert.deepEqual((await post(s, client, false)).json, { changes: [] })
  assert.deepEqual((await s.http('/unread-marks', { token: client })).json.changes, [])
  assert.equal(count(), 1)
})

test('unread marks: live frames, hello opt-in and read marker clearing', async (t) => {
  const { s, alice, box, client, other, stranger } = await fleet(t)
  setMarkedUnread(s.db, alice.id, ['c1'], true, { now: 100 })
  const connect = async (token, hello = {}) => {
    const ws = await makeWsClient(s.base, { token, hello })
    t.after(() => ws.close())
    await ws.waitFor((f) => f.op === 'hello_ok')
    return ws
  }
  const mac = await connect(client, { unread_marks_since: 0 })
  assert.deepEqual(mac.frames.find((f) => f.op === 'hello_ok').unread_marks, { changes: [change(true)], at: 100 })
  const phone = await connect(other)
  assert.equal(phone.frames.find((f) => f.op === 'hello_ok').unread_marks, undefined)
  const bob = await connect(stranger, { unread_marks_since: 0 })
  assert.deepEqual(bob.frames.find((f) => f.op === 'hello_ok').unread_marks.changes, [])
  const bridge = await connect(box.token, { unread_marks_since: 0 })
  assert.equal(bridge.frames.find((f) => f.op === 'hello_ok').unread_marks, undefined)
  await post(s, client, false)
  await phone.waitFor((f) => f.kind === 'unread_marks' && !f.changes[0].marked_unread)
  await post(s, client, true)
  const marked = await phone.waitFor((f) => f.kind === 'unread_marks' && f.changes[0].marked_unread)
  bridge.send({ op: 'read_marker', convo_id: 'c1' })
  await mac.waitFor((f) => f.type === 'read_marker')
  assert.deepEqual((await s.http('/unread-marks', { token: client })).json.changes, [change(true)])
  phone.frames.length = 0
  mac.frames.length = 0
  mac.send({ op: 'read_marker', convo_id: 'c1' })
  const cleared = await phone.waitFor((f) => f.kind === 'unread_marks')
  assert.deepEqual(cleared.changes, [change(false)])
  assert.deepEqual((await s.http('/unread-marks?since=' + marked.at, { token: client })).json, { changes: [change(false)], at: cleared.at })
  assert.deepEqual((await s.http('/unread-marks', { token: client })).json.changes, [])
  assert.equal(bob.frames.some((f) => f.kind === 'unread_marks'), false)
  assert.equal(bridge.frames.some((f) => f.kind === 'unread_marks'), false)
})
