import test from 'node:test'
import assert from 'node:assert/strict'
import { startTestServer } from './helpers.js'
import { createUser, createAgent } from '../src/auth.js'
import { issueResetToken, setUserEmail } from '../src/password-reset.js'
import { hotp, base32Decode, totpStep } from '../src/two-factor.js'
import { makePairStore } from '../src/pairing.js'

const KEY = 'ab'.repeat(32)
const fakeMailer = () => ({ sent: [], publicUrl: 'https://journal.example.com', async send(m) { this.sent.push(m) } })

const login = async (s, username, device_name, password = 'hunter22') =>
  (await s.http('/login', { method: 'POST', body: { username, password, device_name } })).json

async function approvedPair(s, token, agentName) {
  const start = await s.http('/pair/start', { method: 'POST', body: {} })
  const approve = await s.http('/pair/approve', { method: 'POST', token, body: { pair_code: start.json.pair_code, agent_name: agentName } })
  return { start, approve }
}
const claimPair = (s, start) => s.http('/pair/claim', { method: 'POST', body: { poll_token: start.json.poll_token } })
const agentNames = (s, userId) => s.db.prepare("SELECT name FROM devices WHERE user_id=? AND kind='agent' ORDER BY id").all(userId).map((r) => r.name)

// --- the approving device -------------------------------------------------

// Ways the approving client (the laptop) gets signed out, from the phone or
// with a reset link.
const signOuts = {
  'revoke from another device': ({ s, laptop, phone }) =>
    s.http(`/devices/${laptop.device_id}/revoke`, { method: 'POST', token: phone.token, body: {} }),
  'revoke itself': ({ s, laptop }) =>
    s.http(`/devices/${laptop.device_id}/revoke`, { method: 'POST', token: laptop.token, body: {} }),
  'password change signing out others': ({ s, phone }) =>
    s.http('/password', { method: 'POST', token: phone.token, body: { old_password: 'hunter22', new_password: 'brand-new-pw', sign_out_others: true } }),
  'two-factor enable signing out others': async ({ s, phone }) => {
    const st = await s.http('/2fa/setup', { method: 'POST', token: phone.token, body: { password: 'hunter22' } })
    const code = hotp(base32Decode(st.json.secret), totpStep())
    return s.http('/2fa/enable', { method: 'POST', token: phone.token, body: { code, sign_out_others: true } })
  },
  'password reset': ({ s, alice }) =>
    s.http('/password/reset', { method: 'POST', body: { token: issueResetToken(s.db, alice.id), new_password: 'brand-new-pw' } }),
}

async function world(t) {
  const pairs = makePairStore()
  const s = await startTestServer({ tokenKey: KEY, mailer: fakeMailer(), pairs })
  s.pairs = pairs
  t.after(() => s.close())
  const alice = await createUser(s.db, 'alice', 'hunter22')
  setUserEmail(s.db, alice.id, 'alice@example.com')
  const laptop = await login(s, 'alice', 'laptop')
  const phone = await login(s, 'alice', 'phone')
  return { s, alice, laptop, phone }
}

for (const [name, signOut] of Object.entries(signOuts)) {
  test(`an approved pair mints no box once its approver is signed out: ${name}`, async (t) => {
    const w = await world(t)
    const { s, alice, laptop } = w
    const { start, approve } = await approvedPair(s, laptop.token, 'box-a')
    assert.equal(approve.status, 200)
    const out = await signOut(w)
    assert.equal(out.status, 200)
    assert.equal((await s.http('/devices', { token: laptop.token })).status, 401)
    assert.equal(s.pairs.size(), 0, 'the pair is dropped with its approver')
    assert.equal((await claimPair(s, start)).status, 404)
    assert.deepEqual(agentNames(s, alice.id), [])
  })
}

test('the claim itself refuses a pair whose approver is gone, however it went', async (t) => {
  const { s, alice, laptop } = await world(t)
  const { start, approve } = await approvedPair(s, laptop.token, 'box-a')
  assert.equal(approve.status, 200)
  // Gone without going through any route (an admin tool, say): the pair is
  // still held, and the claim refuses it.
  s.db.prepare('DELETE FROM devices WHERE id=?').run(laptop.device_id)
  assert.equal(s.pairs.size(), 1)
  assert.equal((await claimPair(s, start)).status, 404)
  assert.equal((await claimPair(s, start)).status, 404, 'and the pair is spent')
  assert.deepEqual(agentNames(s, alice.id), [])
})

test('signing out others keeps the pairs the caller approved', async (t) => {
  const { s, alice, laptop, phone } = await world(t)
  const mine = await approvedPair(s, phone.token, 'box-a')
  const theirs = await approvedPair(s, laptop.token, 'box-b')
  const out = await s.http('/password', { method: 'POST', token: phone.token, body: { old_password: 'hunter22', new_password: 'brand-new-pw', sign_out_others: true } })
  assert.equal(out.status, 200)
  assert.equal((await claimPair(s, theirs.start)).status, 404)
  const claim = await claimPair(s, mine.start)
  assert.equal(claim.status, 200)
  assert.equal(claim.json.status, 'approved')
  assert.deepEqual(agentNames(s, alice.id), ['box-a'])
})

// --- the box name -----------------------------------------------------------

async function twoAccounts(t) {
  const s = await startTestServer()
  t.after(() => s.close())
  const alice = await createUser(s.db, 'alice', 'hunter22')
  const bob = await createUser(s.db, 'bob', 'hunter22')
  return { s, alice, bob, alicePhone: await login(s, 'alice', 'phone'), bobPhone: await login(s, 'bob', 'phone') }
}

test('approve refuses a box name another account\'s agent has, as rename does', async (t) => {
  const { s, alice, bob, bobPhone } = await twoAccounts(t)
  createAgent(s.db, alice.id, 'box-a')
  // /pair/start and /login share one per-IP budget (five a minute).
  for (const n of ['box-a', ' box-a\t']) {
    const { start, approve } = await approvedPair(s, bobPhone.token, n)
    assert.equal(approve.status, 409, JSON.stringify(n))
    assert.deepEqual(approve.json, { error: 'name_taken' })
    // The pair stays pending: approving it under another name works.
    assert.deepEqual((await claimPair(s, start)).json, { status: 'pending' })
    const again = await s.http('/pair/approve', { method: 'POST', token: bobPhone.token, body: { pair_code: start.json.pair_code, agent_name: 'box-b' } })
    assert.equal(again.status, 200)
  }
  assert.deepEqual(agentNames(s, bob.id), [])
  // A label the wake command never takes may be shared, as with rename.
  createAgent(s.db, alice.id, 'Alice Laptop')
  const label = await approvedPair(s, bobPhone.token, 'Alice Laptop')
  assert.equal(label.approve.status, 200)
})

test('approve stores the name through rename\'s sieve', async (t) => {
  const { s, bob, bobPhone } = await twoAccounts(t)
  const { start, approve } = await approvedPair(s, bobPhone.token, '  box-c\t')
  assert.equal(approve.status, 200)
  assert.equal((await claimPair(s, start)).status, 200)
  assert.deepEqual(agentNames(s, bob.id), ['box-c'])
  for (const n of ['   ', '\t\u0000']) {
    const r = await approvedPair(s, bobPhone.token, n)
    assert.equal(r.approve.status, 400, JSON.stringify(n))
    assert.deepEqual((await claimPair(s, r.start)).json, { status: 'pending' })
  }
})

test('claim refuses a box name another account took after the approve, and spends the pair', async (t) => {
  const { s, alice, bob, bobPhone } = await twoAccounts(t)
  const { start, approve } = await approvedPair(s, bobPhone.token, 'box-a')
  assert.equal(approve.status, 200)
  // Alice's own box gets the name in between.
  createAgent(s.db, alice.id, 'box-a')
  const claim = await claimPair(s, start)
  assert.equal(claim.status, 409)
  assert.deepEqual(claim.json, { error: 'name_taken' })
  assert.equal((await claimPair(s, start)).status, 404)
  assert.deepEqual(agentNames(s, bob.id), [])
  assert.deepEqual(agentNames(s, alice.id), ['box-a'])
})

test('two pairs of one account may share a box name', async (t) => {
  const { s, bob, bobPhone } = await twoAccounts(t)
  const one = await approvedPair(s, bobPhone.token, 'box-b')
  const two = await approvedPair(s, bobPhone.token, 'box-b')
  assert.equal((await claimPair(s, one.start)).status, 200)
  assert.equal((await claimPair(s, two.start)).status, 200)
  assert.deepEqual(agentNames(s, bob.id), ['box-b', 'box-b'])
})
