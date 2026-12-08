// Daily reminders (feature "reminders"): contract for GET api/f/reminders/status,
// POST api/f/reminders/set and the extras payload in StateRsp.extras.reminders.
// Opted-in players get a Reddit private message linking the new daily post at rollover.

export const RemindersEndpoint = {
  Status: 'api/f/reminders/status',
  Set: 'api/f/reminders/set',
} as const

/** Most reminder messages sent per rollover (the most recently active subscribers first). */
export const REMINDERS_MAX_PER_ROLLOVER = 200
/** A subscription lapses after this many days without opening Agora (Reddit data rules). */
export const REMINDERS_LAPSE_DAYS = 30

/** StateRsp.extras.reminders, GET status and POST set responses. */
export type RemindersView = {
  /** True when the requesting player is opted in. */
  enabled: boolean
  /** False when the subreddit's mods turned reminder messages off. */
  available: boolean
  /** False for logged-out viewers (the toggle then asks them to log in). */
  loggedIn: boolean
  /** UTC hour at which the new question drops (rollover hour). */
  hourUtc: number
}

export type RemindersSetReq = {enabled: boolean}
export type RemindersSetRsp = {view: RemindersView; changed: boolean}

export function isRemindersView(v: unknown): v is RemindersView {
  if (!v || typeof v !== 'object') return false
  const x = v as Partial<RemindersView>
  return (
    typeof x.enabled === 'boolean' &&
    typeof x.available === 'boolean' &&
    typeof x.loggedIn === 'boolean' &&
    typeof x.hourUtc === 'number'
  )
}
