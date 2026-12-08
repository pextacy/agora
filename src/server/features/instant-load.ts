// Feature "instant-load": almost entirely client side (a per-post "last seen" preview cached in
// localStorage + offline detection, see src/client/features/instant-load.ts). The server part is
// deliberately tiny and stateless:
// - GET api/f/instant-load/ping: a connectivity probe the client calls when the device reports
//   it is back online, before re-fetching the full state (navigator.onLine can be optimistic).
//   It reads and writes nothing in Redis, needs no login and exposes nothing user specific, so
//   it is cheap enough to need no rate limit.
// - StateRsp.extras['instant-load']: the cache schema version + max age, so a server deploy can
//   invalidate every client's cached previews.
import {
  CACHE_MAX_AGE_MS,
  CACHE_VERSION,
  INSTANT_LOAD_ID,
  InstantLoadEndpoint,
  type InstantLoadExtras,
  type PingRsp,
} from '../../shared/features/instant-load.ts'
import {type FeatureReq, onStateExtras, registerRoute} from '../hooks.ts'

/** Builds the ping response; exported for tests. */
export function pingResponse(
  req: Pick<FeatureReq, 'currentDay'>,
  now: number,
): PingRsp {
  const currentDay =
    Number.isSafeInteger(req.currentDay) && req.currentDay >= 0
      ? req.currentDay
      : 0
  return {ok: true, now, currentDay}
}

/** The extras payload (constant today; one place to tune the client cache from the server). */
export function instantLoadExtras(): InstantLoadExtras {
  return {v: CACHE_VERSION, maxAgeMs: CACHE_MAX_AGE_MS}
}

registerRoute(InstantLoadEndpoint.Ping, 'GET', async req =>
  pingResponse(req, Date.now()),
)

onStateExtras(INSTANT_LOAD_ID, async () => {
  try {
    return instantLoadExtras()
  } catch (err) {
    console.error('instant-load extras failed', err)
    return undefined
  }
})
