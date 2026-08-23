import { AtdClient, AtdClientConfig } from "./types"

const DEFAULT_TIMEOUT_MS = 60_000

/**
 * WB-131 -- ATD reports failures in two different shapes: `{error, message}`
 * for authentication and `{errorMessage}` for location and validation
 * problems. A parser that knows only one of them turns half of all failures
 * into "undefined", which is the difference between "bad credentials" and a
 * silent mystery at 3am.
 *
 * A non-object body is returned verbatim because ATD leaks raw text on some
 * 5xx responses, and that text can be the only diagnostic there is -- e.g.
 * "java.lang.ArithmeticException: / by zero", which is what bad pagination
 * arguments actually look like from the outside.
 */
export function extractAtdErrorMessage(status: number, payload: unknown): string {
  if (typeof payload === "string" && payload.trim()) return payload.trim()

  if (payload && typeof payload === "object") {
    const p = payload as Record<string, unknown>
    // Order matters: `error` is last because on the auth shape it holds the
    // status code ("401"), not a message -- `message` is the useful half.
    for (const key of ["message", "errorMessage", "error_description", "error"]) {
      const v = p[key]
      if (typeof v === "string" && v.trim()) return v.trim()
    }
  }

  return `ATD returned HTTP ${status}`
}

/**
 * Carries the vendor's own message and the failing path, so a vendor-sync run
 * record says which call broke and why rather than just "request failed".
 */
export class AtdApiError extends Error {
  readonly status: number
  readonly vendorMessage: string
  readonly path: string

  constructor(status: number, vendorMessage: string, path: string) {
    super(`[atd] ${path} failed (HTTP ${status}): ${vendorMessage}`)
    this.name = "AtdApiError"
    this.status = status
    this.vendorMessage = vendorMessage
    this.path = path
  }
}

function joinUrl(baseUrl: string, path: string): string {
  return `${baseUrl.replace(/\/+$/, "")}/${path.replace(/^\/+/, "")}`
}

/**
 * `fetchImpl` is injected so tests never touch the network. Node 22 ships a
 * global fetch, so this adds no dependency.
 *
 * Credentials are assembled per request and never interpolated into an error
 * message or a thrown stack: vendor-sync failures are logged loudly and
 * persisted onto run records, so a leaked Authorization header would be
 * durable rather than transient.
 */
export function createAtdClient(
  config: AtdClientConfig,
  fetchImpl: typeof fetch = fetch
): AtdClient {
  const timeoutMs = config.timeoutMs ?? DEFAULT_TIMEOUT_MS

  return {
    async post<T>(path: string, body: unknown): Promise<T> {
      const url = joinUrl(config.baseUrl, path)
      const auth = Buffer.from(`${config.username}:${config.password}`).toString("base64")

      // Without this a hung vendor request would stall a sync run until the
      // process is killed, holding the per-vendor in-progress guard open.
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), timeoutMs)

      let res: any
      try {
        res = await fetchImpl(url, {
          method: "POST",
          headers: {
            Authorization: `Basic ${auth}`,
            // A SEPARATE secret from the password. Omitting it fails
            // identically to a wrong password, so it is easy to lose.
            clientId: config.clientId,
            "Content-Type": "application/json",
            Accept: "application/json",
            "Accept-Language": "en-US",
          },
          body: JSON.stringify(body),
          signal: controller.signal,
        } as any)
      } catch (err: any) {
        throw new AtdApiError(
          0,
          err?.name === "AbortError"
            ? `request timed out after ${timeoutMs}ms`
            : `network error: ${err?.message ?? err}`,
          path
        )
      } finally {
        clearTimeout(timer)
      }

      let payload: unknown = null
      try {
        payload = await res.json()
      } catch {
        try {
          payload = await res.text()
        } catch {
          payload = null
        }
      }

      if (!res.ok) {
        throw new AtdApiError(res.status, extractAtdErrorMessage(res.status, payload), path)
      }

      return payload as T
    },
  }
}
