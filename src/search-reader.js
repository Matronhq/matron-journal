// Message search outside the journal's own process. Ranking a search reads
// the row of every message that matches, body included, so a common word on a
// large journal with a cold page cache can read gigabytes and take many
// seconds. SQLite is synchronous here, so in the journal's process that held
// up every other request and socket. A child process with its own read-only
// connection does the same work while the journal keeps answering (WAL: a
// reader never blocks the writer, and it sees everything committed before it
// started).
//
// A process, not a worker thread: terminating a thread that has the native
// SQLite module loaded can abort the whole process, and a child can be killed
// in the middle of a search.
//
// One child, so searches queue behind each other and never use more than one
// core. It starts with the first search. If it dies, the searches it held
// fail and the next one starts a new child.
import { fork } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { searchMessages, searchChats, searchRecent } from './search.js'

const INLINE = { messages: searchMessages, chats: searchChats, recent: searchRecent }
const CHILD = fileURLToPath(new URL('./search-child.js', import.meta.url))

// The child gets what it needs and none of the journal's secrets.
const CHILD_ENV = ['PATH', 'HOME', 'LANG', 'TZ', 'LD_LIBRARY_PATH', 'MATRON_SQLITE_CACHE_MB']
const childEnv = () => Object.fromEntries(CHILD_ENV.filter((k) => process.env[k] !== undefined).map((k) => [k, process.env[k]]))

// A private in-memory or temporary database can't be opened twice.
const isShareable = (dbPath) => typeof dbPath === 'string' && dbPath !== '' && !dbPath.startsWith(':memory:')

export function createSearchReader({ db, dbPath }) {
  let child = null
  let closed = false
  let nextId = 1
  const waiting = new Map()

  const failAll = (err) => {
    for (const { reject } of waiting.values()) reject(err)
    waiting.clear()
  }

  const start = () => {
    const c = fork(CHILD, [dbPath], { env: childEnv(), execArgv: [] })
    const gone = (err) => {
      if (child !== c) return
      child = null
      failAll(err)
    }
    c.on('message', ({ id, result, error }) => {
      const call = waiting.get(id)
      if (!call) return
      waiting.delete(id)
      if (!waiting.size) c.channel?.unref()
      if (error !== undefined) call.reject(new Error(error))
      else call.resolve(result)
    })
    c.on('error', (err) => { console.error('search process failed', err); gone(err) })
    c.on('exit', (code, signal) => {
      if (child === c) console.error(`search process exited (${signal ?? code})`)
      gone(new Error('search process exited'))
    })
    // Only a search in progress keeps this process alive.
    c.unref()
    return c
  }

  const run = (kind) => (userId, opts) => {
    if (closed) return Promise.reject(new Error('search reader closed'))
    if (!isShareable(dbPath)) return Promise.resolve(INLINE[kind](db, userId, opts))
    return new Promise((resolve, reject) => {
      child ??= start()
      const id = nextId++
      waiting.set(id, { resolve, reject })
      child.channel?.ref()
      // A failed send is followed by the child's `exit`, which fails the call.
      child.send({ id, kind, userId, opts }, () => {})
    })
  }

  return {
    messages: run('messages'),
    chats: run('chats'),
    recent: run('recent'),
    // Kills the child, mid-search or not: it only ever reads.
    async close() {
      closed = true
      const c = child
      child = null
      failAll(new Error('search reader closed'))
      if (!c || c.exitCode !== null || c.signalCode !== null) return
      c.ref()
      await new Promise((done) => { c.once('exit', done); c.kill('SIGKILL') })
    },
  }
}
