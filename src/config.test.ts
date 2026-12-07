import { mkdtempSync, rmSync, writeFileSync } from "fs"
import { tmpdir } from "os"
import { join } from "path"
import { afterAll, describe, expect, it } from "vitest"
import { loadConfig } from "./config.js"

const dir = mkdtempSync(join(tmpdir(), "config-test-"))
afterAll(() => rmSync(dir, { recursive: true, force: true }))

describe("loadConfig", () => {
  it("fills in nested defaults when optional blocks are omitted", () => {
    const path = join(dir, "config.yaml")
    writeFileSync(
      path,
      [
        "sources: [{ type: imdb_csv, path: a.csv }]",
        "tmdb: { api_key: k }",
        "dvr: { type: tvheadend, url: 'http://tv:9981/' }",
      ].join("\n"),
    )

    const config = loadConfig(path)

    expect(config.matching).toEqual({
      preferred_language: "en",
      fallback_languages: [],
      strict_year_match: false,
      year_tolerance: 1,
      fuzzy_enabled: false,
      fuzzy_threshold: 0.85,
    })
    expect(config.state).toEqual({ redis_url: "redis://localhost:6379" })
    expect(config.scheduler).toEqual({ mode: "polling", interval_minutes: 60, dry_run: false })
    expect(config.web).toEqual({ enabled: true, port: 3000 })
  })
})
