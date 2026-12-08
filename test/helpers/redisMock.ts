// In-memory stand-ins for the Devvit `redis` and `reddit` clients. Methods are patched onto the
// real singletons from @devvit/web/server (like the template test) and restored afterwards.
import {type Post, reddit, redis} from '@devvit/web/server'

type Entry =
  | {type: 'string'; value: string}
  | {type: 'hash'; value: Map<string, string>}
  | {type: 'zset'; value: Map<string, number>}

type Redis = typeof redis
type Tx = Awaited<ReturnType<Redis['watch']>>
type SetOpts = Parameters<Redis['set']>[2]
type ZRangeOpts = Parameters<Redis['zRange']>[3]

export class MemoryRedis {
  readonly data = new Map<string, Entry>()
  /** Epoch ms at which a key expires. */
  readonly expiresAt = new Map<string, number>()
  /** Seconds passed to the last expire() call per key (for assertions). */
  readonly ttls = new Map<string, number>()
  /** Bumped on every write; WATCH compares it. */
  readonly versions = new Map<string, number>()
  /** Clock used for key expiry; tests may replace it to simulate time. */
  now: () => number = () => Date.now()

  reset(): void {
    this.data.clear()
    this.expiresAt.clear()
    this.ttls.clear()
    this.versions.clear()
  }

  private live(key: string): Entry | undefined {
    const exp = this.expiresAt.get(key)
    if (exp !== undefined && exp <= this.now()) {
      this.data.delete(key)
      this.expiresAt.delete(key)
      this.touch(key)
    }
    return this.data.get(key)
  }

  private touch(key: string): void {
    this.versions.set(key, (this.versions.get(key) ?? 0) + 1)
  }

  version(key: string): number {
    this.live(key)
    return this.versions.get(key) ?? 0
  }

  private hash(key: string, create: boolean): Map<string, string> | null {
    const e = this.live(key)
    if (e) {
      if (e.type !== 'hash') throw Error(`WRONGTYPE ${key} is ${e.type}`)
      return e.value
    }
    if (!create) return null
    const value = new Map<string, string>()
    this.data.set(key, {type: 'hash', value})
    return value
  }

  private zset(key: string, create: boolean): Map<string, number> | null {
    const e = this.live(key)
    if (e) {
      if (e.type !== 'zset') throw Error(`WRONGTYPE ${key} is ${e.type}`)
      return e.value
    }
    if (!create) return null
    const value = new Map<string, number>()
    this.data.set(key, {type: 'zset', value})
    return value
  }

  private sortedZ(key: string): {member: string; score: number}[] {
    const z = this.zset(key, false)
    if (!z) return []
    return [...z.entries()]
      .map(([member, score]) => ({member, score}))
      .sort((a, b) =>
        a.score !== b.score
          ? a.score - b.score
          : a.member < b.member
            ? -1
            : a.member > b.member
              ? 1
              : 0,
      )
  }

  // ------------------------------------------------------------- strings

  get(key: string): string | undefined {
    const e = this.live(key)
    if (!e) return undefined
    if (e.type !== 'string') throw Error(`WRONGTYPE ${key} is ${e.type}`)
    return e.value
  }

  set(key: string, value: string, opts?: SetOpts): string {
    const exists = this.live(key) !== undefined
    if (opts?.nx && exists) return ''
    if (opts?.xx && !exists) return ''
    this.data.set(key, {type: 'string', value})
    this.expiresAt.delete(key)
    if (opts?.expiration) this.expiresAt.set(key, opts.expiration.getTime())
    this.touch(key)
    return 'OK'
  }

  del(...keys: string[]): void {
    for (const key of keys) {
      if (this.data.delete(key)) this.touch(key)
      this.expiresAt.delete(key)
    }
  }

  exists(...keys: string[]): number {
    return keys.filter(k => this.live(k) !== undefined).length
  }

  incrBy(key: string, amount: number): number {
    const next = Number(this.get(key) ?? '0') + amount
    const exp = this.expiresAt.get(key)
    this.data.set(key, {type: 'string', value: String(next)})
    if (exp !== undefined) this.expiresAt.set(key, exp)
    this.touch(key)
    return next
  }

  expire(key: string, seconds: number): void {
    if (!this.live(key)) return
    this.expiresAt.set(key, this.now() + seconds * 1000)
    this.ttls.set(key, seconds)
  }

  // --------------------------------------------------------------- hashes

  hGet(key: string, field: string): string | undefined {
    return this.hash(key, false)?.get(field)
  }

  hSet(key: string, fields: Record<string, string>): number {
    const h = this.hash(key, true) ?? new Map<string, string>()
    let added = 0
    for (const [f, v] of Object.entries(fields)) {
      if (!h.has(f)) added++
      h.set(f, v)
    }
    this.touch(key)
    return added
  }

  hSetNX(key: string, field: string, value: string): number {
    const h = this.hash(key, true) ?? new Map<string, string>()
    if (h.has(field)) return 0
    h.set(field, value)
    this.touch(key)
    return 1
  }

  hGetAll(key: string): Record<string, string> {
    return Object.fromEntries(this.hash(key, false) ?? [])
  }

  hLen(key: string): number {
    return this.hash(key, false)?.size ?? 0
  }

  hDel(key: string, fields: string[]): number {
    const h = this.hash(key, false)
    if (!h) return 0
    let n = 0
    for (const f of fields) if (h.delete(f)) n++
    if (h.size === 0) this.data.delete(key)
    if (n) this.touch(key)
    return n
  }

  // ---------------------------------------------------------- sorted sets

  zAdd(key: string, ...members: {member: string; score: number}[]): number {
    const z = this.zset(key, true) ?? new Map<string, number>()
    let added = 0
    for (const m of members) {
      if (!z.has(m.member)) added++
      z.set(m.member, m.score)
    }
    this.touch(key)
    return added
  }

  zRange(
    key: string,
    start: number | string,
    stop: number | string,
    opts?: ZRangeOpts,
  ): {member: string; score: number}[] {
    if (opts && opts.by !== 'rank') throw Error('mock: only by rank')
    const all = this.sortedZ(key)
    if (opts?.reverse) all.reverse()
    const n = all.length
    let s = Number(start)
    let e = Number(stop)
    if (s < 0) s += n
    if (e < 0) e += n
    return all.slice(Math.max(0, s), e + 1)
  }

  zRem(key: string, members: string[]): number {
    const z = this.zset(key, false)
    if (!z) return 0
    let n = 0
    for (const m of members) if (z.delete(m)) n++
    if (z.size === 0) this.data.delete(key)
    if (n) this.touch(key)
    return n
  }

  zScore(key: string, member: string): number | undefined {
    return this.zset(key, false)?.get(member)
  }

  zRank(key: string, member: string): number | undefined {
    const i = this.sortedZ(key).findIndex(m => m.member === member)
    return i < 0 ? undefined : i
  }

  zCard(key: string): number {
    return this.zset(key, false)?.size ?? 0
  }

  // --------------------------------------------------------- transactions

  watch(...keys: string[]): Tx {
    const seen = new Map(keys.map(k => [k, this.version(k)]))
    const queue: (() => unknown)[] = []
    let multi = false
    const tx = {
      multi: async () => {
        multi = true
      },
      set: async (key: string, value: string, opts?: SetOpts) => {
        if (!multi) throw Error('mock: set outside MULTI')
        queue.push(() => this.set(key, value, opts))
        return tx
      },
      hSet: async (key: string, fields: Record<string, string>) => {
        if (!multi) throw Error('mock: hSet outside MULTI')
        queue.push(() => this.hSet(key, fields))
        return tx
      },
      hSetNX: async (key: string, field: string, value: string) => {
        if (!multi) throw Error('mock: hSetNX outside MULTI')
        queue.push(() => this.hSetNX(key, field, value))
        return tx
      },
      hDel: async (key: string, fields: string[]) => {
        if (!multi) throw Error('mock: hDel outside MULTI')
        queue.push(() => this.hDel(key, fields))
        return tx
      },
      exec: async () => {
        for (const [k, v] of seen) {
          if (this.version(k) !== v) return null
        }
        return queue.map(fn => fn())
      },
      discard: async () => {
        queue.length = 0
      },
      unwatch: async () => {
        seen.clear()
        return tx
      },
    }
    return tx as unknown as Tx
  }
}

type RedisImpl = {[K in keyof Redis]?: Redis[K]}

/** Patches the real `redis` singleton to use `mem`. Returns a restore function. */
export function patchRedis(mem: MemoryRedis): () => void {
  const impl: RedisImpl = {
    get: async key => mem.get(key),
    mGet: async keys =>
      keys.map(k => {
        const v = mem.get(k)
        return v === undefined ? null : v
      }),
    hIncrBy: async (key, field, value) => {
      const n = Number.parseInt(mem.hGet(key, field) ?? '0', 10) + value
      mem.hSet(key, {[field]: String(n)})
      return n
    },
    set: async (key, value, opts) => mem.set(key, value, opts),
    del: async (...keys) => mem.del(...keys),
    exists: async (...keys) => mem.exists(...keys),
    incrBy: async (key, value) => mem.incrBy(key, value),
    expire: async (key, seconds) => mem.expire(key, seconds),
    hGet: async (key, field) => mem.hGet(key, field),
    hSet: async (key, fields) => mem.hSet(key, fields),
    hSetNX: async (key, field, value) => mem.hSetNX(key, field, value),
    hGetAll: async key => mem.hGetAll(key),
    hLen: async key => mem.hLen(key),
    hDel: async (key, fields) => mem.hDel(key, fields),
    zAdd: async (key, ...members) => mem.zAdd(key, ...members),
    zRange: async (key, start, stop, opts) =>
      mem.zRange(key, start, stop, opts),
    zRem: async (key, members) => mem.zRem(key, members),
    zScore: async (key, member) => mem.zScore(key, member),
    zRank: async (key, member) => mem.zRank(key, member),
    zCard: async key => mem.zCard(key),
    watch: async (...keys) => mem.watch(...keys),
  }
  return patch(redis, impl)
}

export type SubmittedPost = {
  id: string
  url: string
  title: string
  postData: unknown
}

/** Fake reddit: records submitted posts; getPostById finds them (else throws). */
export class FakeReddit {
  readonly posts: SubmittedPost[] = []
  /** When set, the next submitCustomPost call throws this. */
  failNext: Error | null = null

  reset(): void {
    this.posts.length = 0
    this.failNext = null
  }
}

type RedditImpl = {[K in keyof typeof reddit]?: (typeof reddit)[K]}

export function patchReddit(fake: FakeReddit): () => void {
  const impl: RedditImpl = {
    submitCustomPost: async opts => {
      if (fake.failNext) {
        const err = fake.failNext
        fake.failNext = null
        throw err
      }
      const id = `t3_post${fake.posts.length + 1}`
      const post: SubmittedPost = {
        id,
        url: `https://reddit.example/r/test/comments/${id.slice(3)}`,
        title: opts.title,
        postData: opts.postData,
      }
      fake.posts.push(post)
      return {
        ...post,
        removed: false,
        isRemoved: () => false,
      } as unknown as Post
    },
    getPostById: async id => {
      const post = fake.posts.find(p => p.id === id)
      if (!post) throw Error(`post ${id} not found`)
      return {
        ...post,
        removed: false,
        isRemoved: () => false,
      } as unknown as Post
    },
  }
  return patch(reddit, impl)
}

function patch<T extends object>(target: T, impl: Partial<T>): () => void {
  const saved = new Map<PropertyKey, PropertyDescriptor | undefined>()
  for (const name of Object.keys(impl)) {
    saved.set(name, Object.getOwnPropertyDescriptor(target, name))
    Object.defineProperty(target, name, {
      value: impl[name as keyof T],
      configurable: true,
      writable: true,
    })
  }
  return () => {
    for (const [name, desc] of saved) {
      if (desc) Object.defineProperty(target, name, desc)
      else delete (target as Record<PropertyKey, unknown>)[name]
    }
  }
}
