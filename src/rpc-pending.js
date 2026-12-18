// Client-issued agent RPC requests that are still waiting for the box's
// answer. The relay used to forward any agent_response to any client device
// of the user, so a box could push an unsolicited "reply" at a client that
// never asked. Now each forwarded agent_request is remembered as
// (user, box, client, request_id) and an agent_response is relayed only when
// it answers one of those, from that box, to that client. The bridge sends
// exactly one response per request, so a match is consumed.
//
// In memory only: the relay never journals RPC traffic and a restart drops
// in-flight requests anyway (clients own their timeouts and re-ask).
// Bounded twice: entries expire after ttlMs, and each box keeps at most
// maxPerBox waiting requests (the oldest is dropped first).

export const RPC_PENDING_TTL_MS = 10 * 60 * 1000
export const RPC_PENDING_MAX_PER_BOX = 256

const stores = new WeakMap()

// One store per hub, so every connection of one server shares it and a test
// that builds its own hub gets its own.
export function rpcPendingFor(hub) {
  let s = stores.get(hub)
  if (!s) { s = makeRpcPending(); stores.set(hub, s) }
  return s
}

export function makeRpcPending({ ttlMs = RPC_PENDING_TTL_MS, maxPerBox = RPC_PENDING_MAX_PER_BOX, now = Date.now } = {}) {
  const byBox = new Map() // `${userId}:${boxDeviceId}` -> Map(`${clientDeviceId}:${rid}` -> expiresAt)
  const boxKey = (userId, boxDeviceId) => `${userId}:${boxDeviceId}`
  const reqKey = (clientDeviceId, rid) => `${clientDeviceId}:${rid}`

  function prune(key, m, t) {
    for (const [k, exp] of m) {
      if (exp > t) break // insertion order = expiry order (fixed TTL)
      m.delete(k)
    }
    if (m.size === 0) byBox.delete(key)
  }

  return {
    add(userId, boxDeviceId, clientDeviceId, rid) {
      const t = now()
      const key = boxKey(userId, boxDeviceId)
      let m = byBox.get(key)
      if (!m) { m = new Map(); byBox.set(key, m) }
      const k = reqKey(clientDeviceId, rid)
      m.delete(k) // a re-send moves to the back with a fresh expiry
      m.set(k, t + ttlMs)
      prune(key, m, t)
      while (m.size > maxPerBox) m.delete(m.keys().next().value)
      if (m.size === 0) byBox.delete(key)
    },
    // Forget a request that was never delivered (no live box socket, or a
    // refused approval), so it cannot be answered later.
    drop(userId, boxDeviceId, clientDeviceId, rid) {
      const key = boxKey(userId, boxDeviceId)
      const m = byBox.get(key)
      if (!m) return
      m.delete(reqKey(clientDeviceId, rid))
      if (m.size === 0) byBox.delete(key)
    },
    // Whether this box may answer this client's request; consumes the entry.
    take(userId, boxDeviceId, clientDeviceId, rid) {
      const key = boxKey(userId, boxDeviceId)
      const m = byBox.get(key)
      if (!m) return false
      const k = reqKey(clientDeviceId, rid)
      const exp = m.get(k)
      m.delete(k)
      if (m.size === 0) byBox.delete(key)
      return exp !== undefined && exp > now()
    },
    size() {
      let n = 0
      for (const m of byBox.values()) n += m.size
      return n
    },
  }
}
