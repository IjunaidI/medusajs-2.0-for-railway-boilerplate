/**
 * Southern Tire Mart / Tirewire Connections Center -- credential probe.
 *
 * STM has no API of its own; it is reached through Tirewire's Connections
 * Center, a SOAP (.asmx) service that Tireweb fronts. Three credentials are
 * involved and they do DIFFERENT jobs -- they are not alternatives:
 *
 *   AccessKey     who your application is          (issued by Tirewire)
 *   GroupToken    which connections it may reach   (you mint it in the UI)
 *   ConnectionID  which supplier this call is for  (an INTEGER)
 *
 * This probe runs a LADDER: each rung uses a different subset of the three,
 * so a failure names the credential at fault instead of returning one
 * ambiguous "unauthorized".
 *
 *   1. GetSupplierSystems(AccessKey)               -> AccessKey alone
 *   2. ValidateGroupToken(GroupToken)              -> GroupToken alone
 *   3. GetConnectionsByGroup(AccessKey, GroupToken) -> both, and LISTS your
 *                                                     connections so you can
 *                                                     confirm the ConnectionID
 *   4. GetMasterList(all three, Take=1)            -> the real data path
 *
 * Everything is read-only. Nothing is written anywhere.
 *
 * Built against the live WSDLs (fetched 2026-08-25), not the prose docs.
 * Three things the WSDL corrected, each of which would have failed silently:
 *   - The namespace is PER SERVICE
 *     (http://ws.tirewire.com/connectionscenter/commonservice), not a shared
 *     http://tirewire.com/.
 *   - elementFormDefault="qualified", so child elements carry the namespace
 *     too -- unqualified children are ignored and every argument arrives null.
 *   - GetMasterList takes ONE wrapper element (`options`), not flat args.
 *
 * Run:  npx medusa exec ./src/scripts/stm-probe.ts
 * Note: ws.tirewire.com is US-fenced -- from elsewhere it times out at TCP.
 */

const DEFAULT_BASE = "https://ws.tirewire.com/connectionscenter"

type Service = "commonservice" | "productsservice"

const nsFor = (service: Service) => `http://ws.tirewire.com/connectionscenter/${service}`

/**
 * Build a SOAP 1.1 envelope. `inner` is rendered inside the method element;
 * children are emitted in the service namespace because the schema is
 * elementFormDefault="qualified".
 */
function envelope(service: Service, method: string, inner: string): string {
  return `<?xml version="1.0" encoding="utf-8"?>
<soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/" xmlns:t="${nsFor(service)}">
  <soap:Body>
    <t:${method}>${inner}</t:${method}>
  </soap:Body>
</soap:Envelope>`
}

const esc = (v: string | number): string =>
  String(v).replace(/[<>&'"]/g, (c) =>
    ({ "<": "&lt;", ">": "&gt;", "&": "&amp;", "'": "&apos;", '"': "&quot;" }[c] as string)
  )

/** Flat arguments, each namespace-qualified. */
const args = (o: Record<string, string | number>) =>
  Object.entries(o).map(([k, v]) => `<t:${k}>${esc(v)}</t:${k}>`).join("")

/** A single wrapper element containing namespace-qualified fields. */
const wrapper = (name: string, o: Record<string, string | number>) =>
  `<t:${name}>${args(o)}</t:${name}>`

async function call(
  base: string,
  service: Service,
  method: string,
  inner: string,
  timeoutMs = 60_000
): Promise<{ status: number; body: string }> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const res = await fetch(`${base}/${service}.asmx`, {
      method: "POST",
      headers: {
        "Content-Type": "text/xml; charset=utf-8",
        // .asmx dispatches on SOAPAction; it is namespace + "/" + method.
        SOAPAction: `${nsFor(service)}/${method}`,
      },
      body: envelope(service, method, inner),
      signal: controller.signal,
    })
    return { status: res.status, body: await res.text() }
  } finally {
    clearTimeout(timer)
  }
}

/**
 * Why this is not just a faultstring check.
 *
 * Tirewire answers bad credentials with HTTP 200 and a SOAP *success*
 * envelope whose body carries <ErrorCode>121</ErrorCode><ErrorMessage>Invalid
 * Key or Trusted Application</ErrorMessage>. Verified by running this probe
 * with deliberately wrong keys: checking only status + faultstring reported
 * 4/4 PASSED against garbage. An in-band error code has to be read as a
 * failure or this whole script is decorative.
 */
const problem = (xml: string): string | null => {
  const f = xml.match(/<faultstring[^>]*>([\s\S]*?)<\/faultstring>/i)
  if (f) return f[1].replace(/\s+/g, " ").trim()

  const code = xml.match(/<(?:\w+:)?ErrorCode>([^<]*)</i)?.[1]?.trim()
  if (code && code !== "0") {
    const msg = xml.match(/<(?:\w+:)?ErrorMessage>([^<]*)</i)?.[1]?.trim()
    return `ErrorCode ${code}${msg ? `: ${msg}` : ""}`
  }
  // ValidateGroupToken reports a plain boolean rather than an error code.
  if (/<(?:\w+:)?ValidateGroupTokenResult>false</i.test(xml)) return "group token rejected"
  // GetMasterList uses -1 to mean "could not read the catalogue".
  if (/<(?:\w+:)?TotalCount>-1</.test(xml)) return "TotalCount -1 (catalogue unreadable)"
  return null
}

/** Repeated <Tag>value</Tag>, namespace prefix tolerated. */
const pluck = (xml: string, tag: string): string[] =>
  [...xml.matchAll(new RegExp(`<(?:\\w+:)?${tag}>([^<]*)</(?:\\w+:)?${tag}>`, "g"))].map((m) => m[1])

export default async function stmProbe() {
  const accessKey = (process.env.STM_ACCESS_KEY ?? "").trim()
  const groupToken = (process.env.STM_GROUP_TOKEN ?? "").trim()
  const connectionId = (process.env.STM_CONNECTION_ID ?? "").trim()
  const base = (process.env.STM_BASE_URL ?? DEFAULT_BASE).replace(/\/+$/, "")

  const missing = [
    ["STM_ACCESS_KEY", accessKey],
    ["STM_GROUP_TOKEN", groupToken],
    ["STM_CONNECTION_ID", connectionId],
  ].filter(([, v]) => !v).map(([k]) => k)

  if (missing.length) {
    console.error(`[stm] missing env: ${missing.join(", ")}`)
    console.error(`[stm] add them to backend/.env (gitignored) -- see .env.template`)
    return
  }
  if (!/^\d+$/.test(connectionId)) {
    // The WSDL types ConnectionID as s:int, so a non-numeric value here is
    // almost certainly one of the other two credentials pasted by mistake.
    console.warn(
      `[stm] ⚠ STM_CONNECTION_ID="${connectionId}" is not an integer, but the WSDL ` +
        `types it as int. Check you have not swapped it with the access key.`
    )
  }

  console.log(`[stm] base ${base}`)
  let passed = 0
  const total = 4

  const step = async (
    label: string,
    service: Service,
    method: string,
    inner: string
  ): Promise<string | null> => {
    try {
      const r = await call(base, service, method, inner)
      const f = problem(r.body)
      if (r.status !== 200 || f) {
        console.log(`[stm] ${label.padEnd(34)} FAIL  ${f ?? `HTTP ${r.status}`}`)
        return null
      }
      console.log(`[stm] ${label.padEnd(34)} OK`)
      passed++
      return r.body
    } catch (err: any) {
      const msg =
        err?.name === "AbortError"
          ? "timed out"
          : `${err?.cause?.code ?? err?.message ?? err}`
      console.log(`[stm] ${label.padEnd(34)} ERROR ${msg}`)
      console.log(`[stm]   (ws.tirewire.com is US-fenced -- connect a US VPN or run on Railway)`)
      return null
    }
  }

  // 1. AccessKey alone.
  const systems = await step("1 AccessKey   GetSupplierSystems", "commonservice",
    "GetSupplierSystems", args({ key: accessKey }))
  if (systems) {
    const names = [...new Set(pluck(systems, "Name"))].slice(0, 10)
    if (names.length) console.log(`[stm]   supplier systems: ${names.join(", ")}`)
  }

  // 2. GroupToken alone.
  const valid = await step("2 GroupToken  ValidateGroupToken", "commonservice",
    "ValidateGroupToken", args({ groupToken }))
  if (valid) console.log(`[stm]   group token accepted`)

  // 3. Both -- and this is what proves the ConnectionID is real.
  const conns = await step("3 Key+Token   GetConnectionsByGroup", "commonservice",
    "GetConnectionsByGroup", args({ key: accessKey, groupToken }))
  if (conns) {
    const ids = pluck(conns, "ID")
    const names = pluck(conns, "Name")
    for (let i = 0; i < Math.max(ids.length, names.length); i++)
      console.log(`[stm]   connection ${String(ids[i] ?? "?").padEnd(8)} ${names[i] ?? ""}`)
    if (ids.length) {
      console.log(
        ids.includes(connectionId)
          ? `[stm]   ✓ STM_CONNECTION_ID=${connectionId} matches a real connection`
          : `[stm]   ⚠ STM_CONNECTION_ID=${connectionId} is NOT in the list above`
      )
    }
  }

  // 4. The real data path: the bulk catalogue method, one item only.
  const master = await step("4 All three   GetMasterList(Take=1)", "productsservice",
    "GetMasterList",
    wrapper("options", {
      AccessKey: accessKey,
      GroupToken: groupToken,
      ConnectionID: connectionId,
      Skip: 0,
      Take: 1,
    }))
  if (master) {
    const totalCount = pluck(master, "TotalCount")[0]
    console.log(`[stm]   catalogue TotalCount: ${totalCount ?? "(not parsed)"}`)
    const sample = master.replace(/\s+/g, " ").slice(0, 400)
    console.log(`[stm]   first item (raw, truncated): ${sample}`)
  }

  console.log(`[stm] ${passed}/${total} checks passed -- nothing was written`)
}
