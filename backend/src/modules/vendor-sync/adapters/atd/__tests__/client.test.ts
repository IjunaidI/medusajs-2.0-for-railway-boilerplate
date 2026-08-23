// WB-131 -- ATD is a REST API, not an SFTP+CSV feed, so this client is the
// one place credentials and vendor error shapes are handled. Two things here
// are non-obvious and are what these tests pin down:
//
//   1. `clientId` is a SEPARATE secret from the password, sent as its own
//      header. Omitting it fails identically to a wrong password (HTTP 401
//      "Unable to authenticate User's Credentials"), so a missing header is
//      indistinguishable from bad credentials during debugging.
//   2. ATD reports failures in TWO different JSON shapes -- `{error,message}`
//      for auth and `{errorMessage}` for location/validation problems. A
//      parser that knows only one turns half of all failures into "undefined".
import { createAtdClient, extractAtdErrorMessage, AtdApiError } from "../client"

const CONFIG = {
  baseUrl: "https://testws.atdconnect.com/rs/3_6/",
  username: "u",
  password: "p",
  clientId: "CID",
}

const okResponse = (body: unknown) => ({
  ok: true,
  status: 200,
  json: async () => body,
  text: async () => JSON.stringify(body),
})

const errResponse = (status: number, body: unknown) => ({
  ok: false,
  status,
  json: async () => body,
  text: async () => "",
})

describe("createAtdClient", () => {
  it("sends Basic auth, the clientId header and the documented Accept headers", async () => {
    const fetchImpl = jest.fn().mockResolvedValue(okResponse({ ok: 1 }))
    const client = createAtdClient(CONFIG, fetchImpl as any)

    await client.post("product/productcatalog", { pagenumber: 1 })

    const [url, init] = fetchImpl.mock.calls[0]
    expect(url).toBe("https://testws.atdconnect.com/rs/3_6/product/productcatalog")
    expect(init.method).toBe("POST")
    expect(init.headers.Authorization).toBe(
      "Basic " + Buffer.from("u:p").toString("base64")
    )
    expect(init.headers.clientId).toBe("CID")
    expect(init.headers["Content-Type"]).toBe("application/json")
    expect(init.headers.Accept).toBe("application/json")
    expect(init.headers["Accept-Language"]).toBe("en-US")
    expect(JSON.parse(init.body)).toEqual({ pagenumber: 1 })
  })

  it("returns the parsed body on success", async () => {
    const fetchImpl = jest
      .fn()
      .mockResolvedValue(okResponse({ page: 1, totalpages: 69, products: [] }))
    const client = createAtdClient(CONFIG, fetchImpl as any)

    await expect(client.post("product/productcatalog", {})).resolves.toEqual({
      page: 1,
      totalpages: 69,
      products: [],
    })
  })

  it("joins baseUrl and path without doubling or dropping the slash", async () => {
    const fetchImpl = jest.fn().mockResolvedValue(okResponse({}))
    // .env carries a TRAILING slash; a leading slash on the path is plausible too.
    for (const [base, path] of [
      ["https://x/rs/3_6/", "product/a"],
      ["https://x/rs/3_6", "product/a"],
      ["https://x/rs/3_6/", "/product/a"],
    ]) {
      await createAtdClient({ ...CONFIG, baseUrl: base }, fetchImpl as any).post(path, {})
    }
    for (const call of fetchImpl.mock.calls) {
      expect(call[0]).toBe("https://x/rs/3_6/product/a")
    }
  })

  it("throws AtdApiError carrying the vendor message on the {error,message} shape", async () => {
    const fetchImpl = jest.fn().mockResolvedValue(
      errResponse(401, {
        error: "401",
        message: "Unable to authenticate User's Credentials",
      })
    )
    const client = createAtdClient(CONFIG, fetchImpl as any)

    await expect(client.post("product/productcatalog", {})).rejects.toThrow(AtdApiError)
    await expect(client.post("product/productcatalog", {})).rejects.toThrow(
      /Unable to authenticate/
    )
  })

  it("also handles the OTHER documented error shape, {errorMessage}", async () => {
    const fetchImpl = jest
      .fn()
      .mockResolvedValue(errResponse(400, { errorMessage: "Please enter a valid location" }))
    const client = createAtdClient(CONFIG, fetchImpl as any)

    await expect(client.post("location/location-by-criteria", {})).rejects.toThrow(
      /valid location/
    )
  })

  it("names the failing path in the error, so a run log says WHICH call broke", async () => {
    const fetchImpl = jest.fn().mockResolvedValue(errResponse(500, { message: "boom" }))
    const client = createAtdClient(CONFIG, fetchImpl as any)
    const err: any = await client.post("product/productcatalog", {}).catch((e) => e)
    expect(err.message).toContain("product/productcatalog")
    expect(err.status).toBe(500)
    expect(err.vendorMessage).toBe("boom")
  })

  it("never lets a credential reach the error message or stack", async () => {
    // vendor-sync failures are logged loudly and persisted onto run records,
    // so a leaked Authorization header would be durable, not transient.
    const fetchImpl = jest.fn().mockResolvedValue(errResponse(401, { message: "denied" }))
    const client = createAtdClient(CONFIG, fetchImpl as any)
    const err: any = await client.post("product/x", {}).catch((e) => e)
    const blob = String(err.message) + String(err.stack ?? "")
    expect(blob).not.toContain(Buffer.from("u:p").toString("base64"))
    expect(blob).not.toContain("CID")
  })

  it("turns a network failure into AtdApiError rather than a raw TypeError", async () => {
    const fetchImpl = jest.fn().mockRejectedValue(new Error("ECONNRESET"))
    const client = createAtdClient(CONFIG, fetchImpl as any)
    const err: any = await client.post("product/x", {}).catch((e) => e)
    expect(err).toBeInstanceOf(AtdApiError)
    expect(err.message).toMatch(/network error/)
    expect(err.message).toMatch(/ECONNRESET/)
  })

  it("aborts and reports a timeout rather than hanging a sync run forever", async () => {
    const fetchImpl = jest.fn().mockImplementation((_url: string, init: any) => {
      return new Promise((_res, rej) => {
        init.signal.addEventListener("abort", () => {
          const e = new Error("aborted")
          e.name = "AbortError"
          rej(e)
        })
      })
    })
    const client = createAtdClient({ ...CONFIG, timeoutMs: 20 }, fetchImpl as any)
    const err: any = await client.post("product/x", {}).catch((e) => e)
    expect(err).toBeInstanceOf(AtdApiError)
    expect(err.message).toMatch(/timed out after 20ms/)
  })

  it("survives a success body that is not JSON", async () => {
    const fetchImpl = jest.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => {
        throw new Error("not json")
      },
      text: async () => "plain text",
    })
    const client = createAtdClient(CONFIG, fetchImpl as any)
    await expect(client.post("product/x", {})).resolves.toBe("plain text")
  })
})

describe("extractAtdErrorMessage", () => {
  it("prefers message, falls back to errorMessage, then to a generic", () => {
    expect(extractAtdErrorMessage(401, { message: "a" })).toBe("a")
    expect(extractAtdErrorMessage(400, { errorMessage: "b" })).toBe("b")
    expect(extractAtdErrorMessage(500, null)).toBe("ATD returned HTTP 500")
    expect(extractAtdErrorMessage(500, "raw text")).toBe("raw text")
  })

  it("ignores empty and whitespace-only vendor strings", () => {
    expect(extractAtdErrorMessage(500, { message: "   ", errorMessage: "real" })).toBe("real")
    expect(extractAtdErrorMessage(500, { message: "" })).toBe("ATD returned HTTP 500")
  })

  it("surfaces the raw stack leak ATD emits on bad pagination", () => {
    // Real observed body. It must not be swallowed into a generic message --
    // it is the only signal that the pagination arguments were wrong.
    const payload = { errorMessage: "java.lang.ArithmeticException: / by zero" }
    expect(extractAtdErrorMessage(500, payload)).toMatch(/ArithmeticException/)
  })

  it("surfaces the documented pagination bounds errors verbatim", () => {
    expect(
      extractAtdErrorMessage(400, {
        errorMessage:
          "Invalid Page Number. Page Number must not be greater than totalPageCount: 1000",
      })
    ).toMatch(/must not be greater than totalPageCount/)
  })
})
