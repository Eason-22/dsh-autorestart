/**
 * HOW THIS PLUGIN PROVES IT IS THE HOST (2026-12-14, t42 — verified, not guessed).
 *
 * THE PROBLEM: the recovery and the pause step call AgentTeams' own routes on the
 * host's loopback origin. Those routes are behind the host's session admission,
 * so an unauthenticated POST answers **401 unauthorized** — which is exactly what
 * the field reading showed (`{"via":"http","reason":"http-401","detail":"unauthorized"}`).
 *
 * THE WAY IN (measured on the real host, twice):
 *
 *     GET  http://127.0.0.1:<port>/?token=<token>      (redirect: 'manual')
 *     → 303, with `set-cookie: dsh-auth-…=…`
 *
 *     POST http://127.0.0.1:<port>/plugins/dsh-agent-teams/resume
 *          cookie: dsh-auth-…=…
 *     → 400 {"error":"sessionId and teamId are required"}
 *
 * The 400 is the proof that the admission PASSED: the route asked for parameters
 * instead of refusing us. So the door is "log in once, keep the cookie, send it".
 *
 * THE TOKEN comes from the host runtime when it is offered, and from this
 * plugin's own `access.json` when it is not (that file already carries both the
 * `token` and the full `url` with the token in the query).
 *
 * THE COOKIE IS CACHED PER PROCESS — a login on every three-second tick would be
 * absurd — and a 401 drops it and logs in one more time, once, so a host restart
 * does not weld the door shut for the rest of the session.
 *
 * ESM only, Node builtins only.
 */

import fs from 'node:fs'

/** The cookie the host hands out, and nothing else, from a `set-cookie` value. */
export function cookieFromSetCookie(value) {
  const text = Array.isArray(value) ? value.join('\n') : String(value ?? '')
  for (const line of text.split('\n')) {
    const pair = line.split(';')[0].trim()
    if (/^dsh-auth-[^=]+=/.test(pair)) return pair
  }
  // ANY cookie is better than none: the host may rename the prefix one day, and
  // a wrong name is visible in the 401 that follows.
  const first = String(text).split('\n')[0].split(';')[0].trim()
  return /^[^=\s]+=/.test(first) ? first : ''
}

/** The token out of an `access.json`-shaped object, or out of its `url`. */
export function tokenFromAccess(access) {
  if (!access || typeof access !== 'object') return ''
  if (typeof access.token === 'string' && access.token !== '') return access.token
  const url = typeof access.url === 'string' ? access.url : ''
  const match = url.match(/[?&]token=([^&#]+)/)
  return match ? decodeURIComponent(match[1]) : ''
}

/** `access.json` on disk → its token, or '' when it cannot be read. */
export function tokenFromAccessFile(file) {
  try {
    return tokenFromAccess(JSON.parse(fs.readFileSync(String(file), 'utf8')))
  } catch {
    return ''
  }
}

/**
 * A POST to the host that carries the admission cookie.
 *
 * @param {object} input
 * @param {string} input.origin            e.g. `http://127.0.0.1:5357`
 * @param {Function} [input.tokenOf]        () => token string ('' when unknown)
 * @param {Function} [input.fetchImpl]
 * @param {number} [input.timeoutMs]  the default budget of ONE POST (the login included);
 *   a call can ask for its own in the third argument of `post`.
 * @returns {{
 *   post: (path: string, body: object, options?: { timeoutMs?: number }) => Promise<{ok: boolean, status: number, reason: string, detail: string}>,
 *   state: () => {cookie: boolean, logins: number}
 * }}
 */
export function createHostAuth({ origin = '', tokenOf = () => '', fetchImpl = null, timeoutMs = 5000 } = {}) {
  const base = String(origin ?? '').replace(/\/+$/, '')
  const doFetch = typeof fetchImpl === 'function' ? fetchImpl : globalThis.fetch
  let cookie = ''
  let logins = 0

  const withTimeout = async (run, ms = timeoutMs) => {
    const controller = typeof AbortController === 'function' ? new AbortController() : null
    const timer = controller ? setTimeout(() => controller.abort(), ms) : null
    try {
      return await run(controller ? controller.signal : undefined)
    } finally {
      if (timer) clearTimeout(timer)
    }
  }

  /** THE LOGIN: ask for a session with the token and keep the cookie it hands out. */
  const login = async () => {
    if (base === '' || typeof doFetch !== 'function') return { ok: false, reason: 'no-host-origin', detail: 'the host has no origin or no fetch' }
    let token = ''
    try {
      token = String(tokenOf() ?? '')
    } catch {
      token = ''
    }
    if (token === '') {
      return { ok: false, reason: 'no-host-token', detail: 'no host token (runtime and access.json both empty)' }
    }
    try {
      const response = await withTimeout((signal) => doFetch(`${base}/?token=${encodeURIComponent(token)}`, {
        method: 'GET',
        redirect: 'manual',
        signal,
      }))
      const headers = response && response.headers
      const raw = headers && typeof headers.get === 'function' ? headers.get('set-cookie') : ''
      const found = cookieFromSetCookie(raw)
      if (found === '') {
        return {
          ok: false,
          reason: `login-${Number(response && response.status) || 0}`,
          detail: 'the host answered the login without a session cookie',
        }
      }
      cookie = found
      logins += 1
      return { ok: true, reason: 'logged-in', detail: '' }
    } catch (error) {
      return { ok: false, reason: 'login-threw', detail: String(error && error.message ? error.message : error) }
    }
  }

  const send = async (path, body, signal) => {
    const headers = { 'content-type': 'application/json' }
    if (cookie !== '') headers.cookie = cookie
    const response = await doFetch(`${base}${path}`, {
      method: 'POST',
      headers,
      body: JSON.stringify(body ?? {}),
      signal,
    })
    const status = Number(response && response.status) || 0
    let text = ''
    try {
      text = await response.text()
    } catch {
      text = ''
    }
    return { ok: response && response.ok === true, status, text }
  }

  // ONE DEFAULT BUDGET, ONE PER-CALL BUDGET (t59, B): the health/pause routes answer
  // in well under 5 s, but the host's resumeTeam for a paused team took longer
  // than that on 2026-12-17 and the client aborted a call the server completed.
  // A caller that waits on a slow route asks for its own budget here; the login
  // and every other route keep the default.
  const post = async (path, body, options = {}) => {
    if (base === '') return { ok: false, status: 0, reason: 'no-host-origin', detail: 'the host has no origin yet' }
    const budget = options !== null && typeof options === 'object' && Number.isFinite(Number(options.timeoutMs)) && Number(options.timeoutMs) > 0
      ? Number(options.timeoutMs)
      : timeoutMs;
    if (typeof doFetch !== 'function') return { ok: false, status: 0, reason: 'no-fetch', detail: 'this runtime has no fetch' }

    // LOG IN ONCE, UP FRONT: the first call of a boot has no cookie.
    if (cookie === '') {
      const attempt = await login()
      if (!attempt.ok) return { ok: false, status: 0, reason: attempt.reason, detail: attempt.detail }
    }

    try {
      let answer = await withTimeout((signal) => send(path, body, signal), budget)
      // A 401 MEANS THE COOKIE IS STALE (the host restarted), not that the route
      // is closed: log in again, ONCE, and retry ONCE.
      if (answer.status === 401) {
        cookie = ''
        const again = await login()
        if (again.ok) answer = await withTimeout((signal) => send(path, body, signal), budget)
      }
      if (answer.ok) return { ok: true, status: answer.status, reason: 'ok', detail: answer.text.slice(0, 200) }
      return {
        ok: false,
        status: answer.status,
        reason: `http-${answer.status || 'unknown'}`,
        detail: String(answer.text).slice(0, 200),
      }
    } catch (error) {
      const detail = String(error && error.message ? error.message : error)
      const aborted = error && (error.name === 'AbortError' || /abort/i.test(detail))
      return { ok: false, status: 0, reason: aborted ? 'timeout' : 'http-threw', detail }
    }
  }

  return {
    post,
    login,
    state: () => ({ cookie: cookie !== '', logins }),
  }
}
