// Every Redis key Agora uses. Data is per installation (one subreddit), so no subreddit prefix.
export const K = {
  /** string: current live game-day number. */
  currentDay: 'agora:day',
  /** hash: day meta — fields prompt, promptId ('' for mod-queued), postId, startedAt, closesAt (epoch ms as strings). */
  dayMeta: (day: number) => `agora:day:${day}:meta`,
  /** hash: userId -> raw answer text for that day's prompt. Expires userDataTtlSeconds after rollover. */
  answers: (day: number) => `agora:day:${day}:answers`,
  /** string: set before rollover snapshots that day's answers; no answer is accepted or withdrawn after. */
  dayClosed: (day: number) => `agora:day:${day}:closed`,
  /** string: JSON StoredBoard built from that day's answers (played on day+1). */
  board: (day: number) => `agora:day:${day}:board`,
  /** string: JSON ModDecisions for that day's answers (applied at rollover). */
  modDecisions: (day: number) => `agora:day:${day}:mod`,
  /** hash: userId -> JSON StoredYourAnswer, written at rollover for that day's answers (expires with them). */
  yourAnswer: (day: number) => `agora:day:${day}:yours`,
  /** string: JSON StoredGuess for a player on the post of `postDay`. */
  guess: (postDay: number, userId: string) =>
    `agora:post:${postDay}:guess:${userId}`,
  /** zset: userId -> score for the guess game of `postDay`. Given a TTL when day `postDay` rolls over. */
  leaderboard: (postDay: number) => `agora:post:${postDay}:lb`,
  /** hash: userId -> username (legacy, global, no longer written; read as a fallback only). */
  usernames: 'agora:usernames',
  /** hash: userId -> username for the leaderboard of `postDay`. Expires with that leaderboard. */
  lbNames: (postDay: number) => `agora:post:${postDay}:lbnames`,
  /** hash: fields current, best, lastDay. Expires userDataTtlSeconds after the last finish. */
  streak: (userId: string) => `agora:streak:${userId}`,
  /** hash: postId -> day number. */
  postDay: 'agora:postday',
  /** zset: mod-queued prompt text -> enqueue time (lowest score pops first). */
  promptQueue: 'agora:prompts:queue',
  /** string: set NX when rollover of `day` has completed (idempotency). */
  rolloverDone: (day: number) => `agora:rollover:${day}:done`,
  /** hash: rollover hook progress for closing `day` (_started, try:<id>, ok:<id>, _complete). */
  rolloverHooks: (day: number) => `agora:rollover:${day}:hooks`,
  /** string: short lock while a rollover runs. */
  rolloverLock: 'agora:rollover:lock',
  /** string counter with TTL: rate limit bucket. */
  rateLimit: (kind: 'guess' | 'answer', userId: string, minute: number) =>
    `agora:rl:${kind}:${userId}:${minute}`,
} as const
