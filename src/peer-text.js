import { NONCHARACTER } from './federation-json.js'

// Bounds a sanitised device name wherever one is handed to a client — the
// `from_name` embedded in a consent card (ws.js) and the names on
// GET /agent-chat/pending (http.js). Lives here, beside the sieve it is
// always applied with, so the two surfaces cannot drift to different caps.
export const PEER_NAME_CAP = 80

// Flatten peer-written text to one safe line before storing or publishing
// it in the journal's own voice. A remote agent writes from_name/topic/
// justification; a '\n' in any of them is line forgery in the user's chat,
// not cosmetics. Mirror of matron-bridge lib/peer-text.js peerField —
// hand-synced copy, same stance as matron-admin's isValidServerUrl.
export function sanitizePeerText(value, max) {
  if (value == null) return ''
  return String(value)
    .replace(/\p{Cs}/gu, '')
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max)
    .replace(/\p{Cs}$/u, '')
}
// For text shown on a consent card (an agent-room invite/join justification).
// sanitizePeerText leaves Unicode format characters alone, so a justification
// of only zero-width spaces passes the empty check and renders as a blank
// card, and a bidi override can reorder the text around it. Strip \p{Cf}
// first, keeping U+200C/U+200D (ZWNJ, ZWJ): emoji such as a ZWJ sequence need
// the joiner. The England, Scotland and Wales flags are the only place emoji
// tag characters (U+E0020-E007F) are kept: they are invisible anywhere else,
// so any other run could carry hidden text.
// Format-character stripping is specific to consent text.
const FLAG = '\u{1f3f4}\u{e0067}\u{e0062}(?:\u{e0065}\u{e006e}\u{e0067}|\u{e0073}\u{e0063}\u{e0074}|\u{e0077}\u{e006c}\u{e0073})\u{e007f}'
const CARD_HIDDEN = new RegExp(`(${FLAG})|(?![\u200c\u200d])[\\p{Cf}\\p{Cs}\u{e0000}-\u{e007f}]`, 'gu')
const BODY_HIDDEN = new RegExp(`(${FLAG})|(?![\n\t\u200c\u200d])[\\p{Cc}\\p{Cf}\\p{Cs}\u{e0000}-\u{e007f}]`, 'gu')
const BLANK_TEXT = /^[\s\p{Default_Ignorable_Code_Point}]*$/u

export function sanitizeConsentText(value, max) {
  if (value == null) return ''
  // The cut can fall inside a flag.
  const text = sanitizePeerText(String(value).replace(CARD_HIDDEN, '$1'), max).replace(CARD_HIDDEN, '$1')
  return BLANK_TEXT.test(text) ? '' : text
}
// Peer text placed inside markdown the journal writes in its own voice (a
// consent item's body): the characters that would bold, link, image-load or
// close a code span from inside the sentence around it are dropped.
export const plainText = (s) => String(s ?? '').replace(/[*_`~[\]()<>!#|\\"]/g, '')

export const MESSAGE_BODY_MAX = 16000
const MESSAGE_LINES_MAX = 300
const CUT_MARKER = '… (cut: too long)'
const NONCHARACTERS = new RegExp(NONCHARACTER.source, 'g')

export function cleanBody(input) {
  let body = (typeof input === 'string' ? input : '')
    .replace(/\r\n?|[\u000B\u000C\u0085\u2028\u2029]/g, '\n')
    .replace(BODY_HIDDEN, '$1')
    .replace(NONCHARACTERS, '')
    .replace(/(?<=^|\n)(?:[^\S\n]*\n){2,}[^\S\n]*(?=\n|$)/gu, '\n')
  const empty = BLANK_TEXT.test(body)
  const lineEnd = body.split('\n', MESSAGE_LINES_MAX).join('\n').length
  // One newline at the end doesn't start another line.
  const limit = lineEnd < body.replace(/\n$/, '').length ? '300 lines' : body.length > MESSAGE_BODY_MAX ? '16,000 characters' : null
  if (limit) {
    // The cut can fall inside a flag or another surrogate pair.
    body = body.slice(0, Math.min(lineEnd, MESSAGE_BODY_MAX - CUT_MARKER.length)).replace(BODY_HIDDEN, '$1') + CUT_MARKER
  }
  return { body, empty, limit, limitError: limit ? `That message is too long: over ${limit}.` : null }
}
