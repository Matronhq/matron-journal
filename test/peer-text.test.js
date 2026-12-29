import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { sanitizePeerText } from '../src/peer-text.js'

test('flattens control characters and newlines to single spaces', () => {
  assert.equal(sanitizePeerText('a\nb\r\nc\td\x00e', 100), 'a b c d e')
})
test('collapses runs, trims, caps', () => {
  assert.equal(sanitizePeerText('  a \n\n  b  ', 100), 'a b')
  assert.equal(sanitizePeerText('x'.repeat(10), 4), 'xxxx')
})
test('non-strings coerce, nullish becomes empty', () => {
  assert.equal(sanitizePeerText(null, 10), '')
  assert.equal(sanitizePeerText(undefined, 10), '')
  assert.equal(sanitizePeerText(42, 10), '42')
})

test('sanitizeConsentText strips format characters, bidi overrides included', async () => {
  const { sanitizeConsentText } = await import('../src/peer-text.js')
  assert.equal(sanitizeConsentText('a​b⁠c﻿d', 100), 'abcd')
  assert.equal(sanitizeConsentText('‮evil‬ ok ⁦x⁩', 100), 'evil ok x')
  assert.equal(sanitizeConsentText('​​', 100), '')
  assert.equal(sanitizeConsentText(null, 10), '')
})
test('sanitizeConsentText keeps ZWJ and ZWNJ so joined emoji survive', async () => {
  const { sanitizeConsentText } = await import('../src/peer-text.js')
  assert.equal(sanitizeConsentText('ping \u{1F469}‍\u{1F4BB}', 100), 'ping \u{1F469}‍\u{1F4BB}')
  assert.equal(sanitizeConsentText('a‌b', 100), 'a‌b')
})
test('sanitizePeerText itself is unchanged for format characters', () => {
  assert.equal(sanitizePeerText('a​b', 100), 'a​b')
})

// The bridge keeps a byte-identical copy of this file and tests its own copy of the cleaning against it.
test('cleanBody matches the vectors shared with the bridge', async () => {
  const { cleanBody } = await import('../src/peer-text.js')
  const vectors = JSON.parse(fs.readFileSync(new URL('./fixtures/room-text-vectors.json', import.meta.url), 'utf8'))
  for (const v of vectors) {
    const got = cleanBody(v.input.map(([s, n]) => s.repeat(n)).join(''))
    assert.equal(got.limit, v.limit, v.name)
    assert.equal(got.empty, v.empty, v.name)
    if ('clean' in v) assert.equal(got.body, v.clean, v.name)
  }
})

const ENGLAND = '\u{1f3f4}\u{e0067}\u{e0062}\u{e0065}\u{e006e}\u{e0067}\u{e007f}'

test('sanitizeConsentText keeps the England flag and no other tag characters', async () => {
  const { sanitizeConsentText } = await import('../src/peer-text.js')
  assert.equal(sanitizeConsentText(`go ${ENGLAND}!`, 100), `go ${ENGLAND}!`)
  assert.equal(sanitizeConsentText('\u{1f3f4}\u{e0075}\u{e0073}\u{e007f}a\u{e0061}\u{e0002}', 100), '\u{1f3f4}a')
})

test('a cut inside a flag leaves no hidden tags or half characters', async () => {
  const { cleanBody, sanitizeConsentText } = await import('../src/peer-text.js')
  for (let n = 1; n < ENGLAND.length; n++) {
    assert.equal(sanitizeConsentText('a' + ENGLAND, 1 + n), n < 2 ? 'a' : 'a\u{1f3f4}')
    const marker = '… (cut: too long)'
    const { body } = cleanBody('a'.repeat(16000 - marker.length - n) + ENGLAND + 'b'.repeat(100))
    assert.equal(body, 'a'.repeat(16000 - marker.length - n) + (n < 2 ? '' : '\u{1f3f4}') + marker)
  }
})
