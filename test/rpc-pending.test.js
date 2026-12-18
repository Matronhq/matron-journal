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

test('drop forgets an undelivered request', () => {
  const p = makeRpcPending()
  p.add(1, 10, 20, 'a')
  p.drop(1, 10, 20, 'a')
  assert.equal(p.take(1, 10, 20, 'a'), false)
  assert.equal(p.size(), 0)
})
