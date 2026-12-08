// Shared test harness for the moderator-operations features (mod-audit-log, mod-health,
// client-errors, mod-export, game-pause): the real router behind a local HTTP server, the
// in-memory Redis/Reddit mocks, a configurable moderator list and request-context switching.
import assert from 'node:assert/strict'
import {createServer} from 'node:http'
import type {AddressInfo, Server} from 'node:net'
import {after, before, beforeEach} from 'node:test'
import {
  type Context,
  realtime,
  reddit,
  redis,
  runWithContext,
  scheduler,
  settings,
} from '@devvit/web/server'
import {onReq} from '../../src/server/server.ts'
import {Endpoint, type ErrorRsp} from '../../src/shared/api.ts'
import {FakeReddit, MemoryRedis, patchReddit, patchRedis} from './redisMock.ts'

export const mem = new MemoryRedis()
export const fake = new FakeReddit()
/** Lower-case usernames that moderate the test subreddit. */
export const mods = new Set<string>(['modmary'])

const restore: (() => void)[] = []
let server: Server
let serverURL = ''
let ctx: {postId?: string; userId?: string; username?: string} = {}

/** Switches the request context. A username defaults to name_<userId>. */
export function as(
  userId: string | undefined,
  username?: string,
  postId = 't3_post1',
): void {
  ctx = {
    postId,
    userId,
    username: userId ? (username ?? `name_${userId}`) : undefined,
  }
}
export const asMod = () => as('t2_mary', 'modmary')

export function stub<T extends object>(
  target: T,
  name: string,
  value: unknown,
): void {
  const own = Object.getOwnPropertyDescriptor(target, name)
  Object.defineProperty(target, name, {
    value,
    configurable: true,
    writable: true,
  })
  restore.push(() => {
    if (own) Object.defineProperty(target, name, own)
    else delete (target as Record<string, unknown>)[name]
  })
}

function patchMissingRedis(): void {
  const rankRange = redis.zRange.bind(redis)
  stub(
    redis,
    'zRange',
    async (
      key: string,
      start: number | string,
      stop: number | string,
      opts?: {by: 'score' | 'lex' | 'rank'; reverse?: boolean},
    ) => {
      if (opts?.by !== 'score') return rankRange(key, start, stop, opts)
      const lo = start === '-inf' ? -Infinity : Number(start)
      const hi = stop === '+inf' || stop === 'inf' ? Infinity : Number(stop)
      const all = mem
        .zRange(key, 0, -1)
        .filter(m => m.score >= lo && m.score <= hi)
      return opts.reverse ? all.reverse() : all
    },
  )
  stub(
    redis,
    'zRemRangeByScore',
    async (key: string, min: number, max: number) => {
      const gone = mem
        .zRange(key, 0, -1)
        .filter(m => m.score >= min && m.score <= max)
        .map(m => m.member)
      return gone.length > 0 ? mem.zRem(key, gone) : 0
    },
  )
  stub(
    redis,
    'zRemRangeByRank',
    async (key: string, start: number, stop: number) => {
      const gone = mem.zRange(key, start, stop).map(m => m.member)
      return gone.length > 0 ? mem.zRem(key, gone) : 0
    },
  )
  stub(redis, 'hScan', async (key: string, cursor: number) => {
    const entries = Object.entries(mem.hGetAll(key))
    const page = entries.slice(cursor, cursor + 50)
    const next = cursor + 50 >= entries.length ? 0 : cursor + 50
    return {
      cursor: next,
      fieldValues: page.map(([field, value]) => ({field, value})),
    }
  })
  stub(redis, 'zIncrBy', async (key: string, member: string, by: number) => {
    const next = (mem.zScore(key, member) ?? 0) + by
    mem.zAdd(key, {member, score: next})
    return next
  })
}

/** Registers before/after/beforeEach hooks for the calling test file. */
export function useHarness(): void {
  before(async () => {
    restore.push(patchRedis(mem), patchReddit(fake))
    patchMissingRedis()
    stub(reddit, 'getModerators', (opts: {username?: string}) => ({
      all: async () =>
        opts.username && mods.has(opts.username.toLowerCase())
          ? [{username: opts.username}]
          : [],
    }))
    stub(reddit, 'submitComment', async () => {
      const e = Error('comments are not under test')
      e.stack = e.message
      throw e
    })
    stub(realtime, 'send', async () => undefined)
    stub(settings, 'getAll', async () => ({}))
    stub(settings, 'get', async () => undefined)
    stub(scheduler, 'runJob', async () => 'job1')
    server = createServer(async (req, rsp) => {
      await runWithContext(
        {
          appName: 'agora',
          subredditName: 'testsub',
          subredditId: 't5_test',
          postId: ctx.postId,
          userId: ctx.userId,
          username: ctx.username,
        } as unknown as Context,
        () => onReq(req, rsp),
      )
    })
    await new Promise<void>(resolve => {
      server.listen(0, '127.0.0.1', () => resolve())
    })
    serverURL = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  })

  after(async () => {
    for (const r of restore.reverse()) r()
    restore.length = 0
    if (!server.listening) return
    await new Promise<void>((resolve, reject) => {
      server.close(err => (err ? reject(err) : resolve()))
    })
  })

  beforeEach(async () => {
    mem.reset()
    fake.reset()
    as(undefined)
    const rsp = await post(Endpoint.OnAppInstall, {})
    assert.equal(rsp.status, 200)
    as('t2_alice')
  })
}

/** Runs `fn` inside a Devvit request context (for direct calls to server modules). */
export function inContext<T>(fn: () => Promise<T>): Promise<T> {
  return runWithContext(
    {
      appName: 'agora',
      subredditName: 'testsub',
      subredditId: 't5_test',
      postId: ctx.postId,
      userId: ctx.userId,
      username: ctx.username,
    } as unknown as Context,
    fn,
  )
}

export async function get<T = object>(
  path: string,
): Promise<{status: number; body: T}> {
  const rsp = await fetch(`${serverURL}/${path}`)
  return {status: rsp.status, body: (await rsp.json()) as T}
}

export async function post<T = object>(
  path: string,
  body: unknown,
): Promise<{status: number; body: T}> {
  const rsp = await fetch(`${serverURL}/${path}`, {
    method: 'POST',
    headers: {'Content-Type': 'application/json'},
    body: JSON.stringify(body),
  })
  return {status: rsp.status, body: (await rsp.json()) as T}
}

export function ok<T extends object>(r: {
  status: number
  body: T | ErrorRsp
}): T {
  assert.equal(r.status, 200, JSON.stringify(r.body))
  return r.body as T
}

export function err(
  r: {status: number; body: unknown},
  status: number,
  code: string,
): void {
  assert.equal(r.status, status, JSON.stringify(r.body))
  assert.equal((r.body as ErrorRsp).code, code, JSON.stringify(r.body))
}
