import { describe, it, expect, vi } from "vitest"
import axios from "axios"
import { ImdbAutoSource } from "./imdb-auto.js"

vi.mock("got-scraping", () => ({
  gotScraping: { get: vi.fn(async () => ({ headers: {}, body: "", statusCode: 200 })) },
}))
vi.mock("axios", () => ({ default: { post: vi.fn(), get: vi.fn() } }))

const node = (startedOn: string, status: string, name: string) => ({
  node: { startedOn, status: { id: status }, resultUrl: status === "READY" ? `https://s3/RATINGS/${name}` : null },
})
const exportsReply = (...edges: unknown[]) => ({ status: 200, headers: {}, data: { data: { getExports: { edges } } } })

describe("ImdbAutoSource", () => {
  it("waits for the newly requested export instead of using an older ready one", async () => {
    const old = node("2026-01-01T00:00:00Z", "READY", "old")
    vi.mocked(axios.post)
      .mockResolvedValueOnce(exportsReply(old))
      .mockResolvedValueOnce({ status: 200, headers: {}, data: { data: {} } })
      .mockResolvedValueOnce(exportsReply(node("2026-02-01T00:00:00Z", "PROCESSING", "new"), old))
      .mockResolvedValueOnce(exportsReply(node("2026-02-01T00:00:00Z", "READY", "new"), old))
    vi.mocked(axios.get).mockResolvedValue({ status: 200, data: "Const,Title\ntt0000001,Example\n" })

    await new ImdbAutoSource("ur1", "cookie", ["ratings"], 1, 5_000, 1).fetchWatchlist()

    expect(vi.mocked(axios.get).mock.calls.map((c) => c[0])).toEqual(["https://s3/RATINGS/new"])
  })

  it("falls back to the newest older ratings export when the new one times out", async () => {
    vi.mocked(axios.get).mockClear()
    vi.mocked(axios.post)
      .mockReset()
      .mockResolvedValue(
        exportsReply(node("2026-02-01T00:00:00Z", "READY", "newer"), node("2026-01-01T00:00:00Z", "READY", "oldest")),
      )

    await new ImdbAutoSource("ur1", "cookie", ["ratings"], 1, 20, 1).fetchWatchlist()

    expect(vi.mocked(axios.get).mock.calls.map((c) => c[0])).toEqual(["https://s3/RATINGS/newer"])
  })
})
