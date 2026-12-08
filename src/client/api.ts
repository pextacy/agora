import {
  type AnswerReq,
  type AnswerRsp,
  Endpoint,
  type ErrorCode,
  type ErrorRsp,
  type GuessReq,
  type GuessRsp,
  type LeaderboardRsp,
  type StateRsp,
  type WithdrawAnswerRsp,
} from '../shared/api.ts'

export type ApiResult<T> = {ok: true; data: T} | {ok: false; error: ErrorRsp}

const networkError: ErrorRsp = {
  error: 'Network error. Check your connection.',
  status: 0,
  code: 'server',
}

const errorCodes: readonly string[] = [
  'not_found',
  'login_required',
  'empty',
  'too_long',
  'blocked',
  'closed',
  'already_answered',
  'rate_limited',
  'game_over',
  'no_board',
  'server',
]

/** `view: 'splash'` asks for the lightweight feed-preview state (no feature extras). */
export function getState(view?: 'splash'): Promise<ApiResult<StateRsp>> {
  const path = view ? `${Endpoint.State}?view=${view}` : Endpoint.State
  return request<StateRsp>(path, 'GET')
}

export function postGuess(guess: string): Promise<ApiResult<GuessRsp>> {
  const req: GuessReq = {guess}
  return request<GuessRsp>(Endpoint.Guess, 'POST', req)
}

export function postAnswer(answer: string): Promise<ApiResult<AnswerRsp>> {
  const req: AnswerReq = {answer}
  return request<AnswerRsp>(Endpoint.Answer, 'POST', req)
}

export function withdrawAnswer(): Promise<ApiResult<WithdrawAnswerRsp>> {
  return request<WithdrawAnswerRsp>(Endpoint.AnswerWithdraw, 'POST', {})
}

export function getLeaderboard(): Promise<ApiResult<LeaderboardRsp>> {
  return request<LeaderboardRsp>(Endpoint.Leaderboard, 'GET')
}

/** Generic JSON call, used by feature modules for their own api/f/<id>/ endpoints. */
export async function request<T>(
  path: string,
  method: 'GET' | 'POST',
  body?: unknown,
): Promise<ApiResult<T>> {
  const init: RequestInit = {
    method,
    headers:
      method === 'POST'
        ? {Accept: 'application/json', 'Content-Type': 'application/json'}
        : {Accept: 'application/json'},
  }
  if (body !== undefined) init.body = JSON.stringify(body)

  let rsp: Response
  try {
    rsp = await fetch(path, init)
  } catch (err) {
    console.error(`HTTP error (${path}):`, err)
    if (method !== 'GET') return {ok: false, error: networkError}
    try {
      rsp = await fetch(path, init)
    } catch (retryErr) {
      console.error(`HTTP retry error (${path}):`, retryErr)
      return {ok: false, error: networkError}
    }
  }

  if (!rsp.ok) return {ok: false, error: await readError(rsp)}

  try {
    return {ok: true, data: (await rsp.json()) as T}
  } catch (err) {
    console.error(`Bad JSON (${path}):`, err)
    return {
      ok: false,
      error: {
        error: 'Unexpected server response.',
        status: rsp.status,
        code: 'server',
      },
    }
  }
}

async function readError(rsp: Response): Promise<ErrorRsp> {
  const fallback: ErrorRsp = {
    error: rsp.statusText || `Request failed (${rsp.status}).`,
    status: rsp.status,
    code:
      rsp.status === 401
        ? 'login_required'
        : rsp.status === 404
          ? 'not_found'
          : 'server',
  }
  let parsed: unknown
  try {
    parsed = await rsp.json()
  } catch {
    return fallback
  }
  if (!parsed || typeof parsed !== 'object') return fallback
  const obj = parsed as {error?: unknown; code?: unknown}
  const error =
    typeof obj.error === 'string' && obj.error ? obj.error : fallback.error
  const code =
    typeof obj.code === 'string' && errorCodes.includes(obj.code)
      ? (obj.code as ErrorCode)
      : fallback.code
  return code === undefined
    ? {error, status: rsp.status}
    : {error, status: rsp.status, code}
}
