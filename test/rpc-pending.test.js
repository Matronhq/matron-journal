import test from 'node:test'
import assert from 'node:assert/strict'
import { makeRpcPending } from '../src/rpc-pending.js'

test('take matches user, box, client and id, and consumes the entry', () => {
  const p = makeRpcPending()
  p.add(1, 10, 20, 'a')
  assert.equal(p.take(2, 10, 20, 'a'), false)
  assert.equal(p.take(1, 11, 20, 'a'), false)
  assert.equal(p.take(1, 10, 21, 'a'), false)
  assert.equal(p.take(1, 10, 20, 'b'), false)
  assert.equal(p.take(1, 10, 20, 'a'), true)
  assert.equal(p.take(1, 10, 20, 'a'), false)
  assert.equal(p.size(), 0)
})

test('entries expire after the TTL', () => {
  let t = 1000
  const p = makeRpcPending({ ttlMs: 100, now: () => t })
  p.add(1, 10, 20, 'a')
  t += 101
  assert.equal(p.take(1, 10, 20, 'a'), false)
  p.add(1, 10, 20, 'b')
  t += 101
  p.add(1, 10, 20, 'c') // prunes 'b'
  assert.equal(p.size(), 1)
})

test('each box keeps at most maxPerBox waiting requests, oldest dropped first', () => {
  const p = makeRpcPending({ maxPerBox: 2 })
  p.add(1, 10, 20, 'a')
  p.add(1, 10, 20, 'b')
  p.add(1, 10, 20, 'c')
  p.add(1, 11, 20, 'z') // another box has its own budget
  assert.equal(p.take(1, 10, 20, 'a'), false)
  assert.equal(p.take(1, 10, 20, 'b'), true)
  assert.equal(p.take(1, 10, 20, 'c'), true)
  assert.equal(p.take(1, 11, 20, 'z'), true)
})

test('undo forgets an undelivered request and restores what it replaced or pushed out', () => {
  const p = makeRpcPending({ maxPerBox: 2 })
  p.add(1, 10, 20, 'a')()
  assert.equal(p.take(1, 10, 20, 'a'), false)
  assert.equal(p.size(), 0)
  // A re-send of a waiting id that fails keeps the first send answerable.
  p.add(1, 10, 20, 'a')
  p.add(1, 10, 20, 'b')
  p.add(1, 10, 20, 'a')()
  // A new request that pushed the oldest out, then failed, brings it back.
  p.add(1, 10, 20, 'c')()
  assert.equal(p.take(1, 10, 20, 'a'), true)
  assert.equal(p.take(1, 10, 20, 'b'), true)
  assert.equal(p.take(1, 10, 20, 'c'), false)
})

test('a box that gets no more requests still loses its expired entries', () => {
  let t = 1000
  const p = makeRpcPending({ ttlMs: 100, now: () => t })
  p.add(1, 10, 20, 'a')
  t += 101
  p.add(1, 11, 20, 'z') // another box's request sweeps every box
  assert.equal(p.size(), 1)
})

test('each entry is swept on a timer soon after its own expiry, with no further request', async () => {
  const p = makeRpcPending({ ttlMs: 200 })
  p.add(1, 10, 20, 'a')
  await new Promise((r) => setTimeout(r, 100))
  p.add(1, 11, 20, 'b') // staggered: expires 100 ms after 'a'
  await new Promise((r) => setTimeout(r, 150)) // 'a' is past its TTL, 'b' is not
  assert.equal(p.size(), 1)
  await new Promise((r) => setTimeout(r, 100)) // now 'b' is too
  assert.equal(p.size(), 0)
})
