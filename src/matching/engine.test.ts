import { describe, it, expect } from "vitest"
import { MatchingEngine } from "./engine.js"
import type { WatchlistItem } from "../sources/index.js"
import type { EpgEvent } from "../epg/index.js"

const cfg = {
  preferredLanguage: "de",
  fallbackLanguages: ["en"],
  strictYearMatch: false,
  yearTolerance: 1,
  fuzzyEnabled: false,
  fuzzyThreshold: 0.85,
}

function makeItem(overrides: Partial<WatchlistItem> = {}): WatchlistItem {
  return {
    imdbId: "tt0095016",
    originalTitle: "Die Hard",
    localizedTitles: { de: "Stirb langsam", en: "Die Hard" },
    year: 1988,
    addedAt: new Date(),
    source: "watchlist",
    ...overrides,
  }
}

function makeEvent(overrides: Partial<EpgEvent> = {}): EpgEvent {
  return {
    eventId: "evt-1",
    title: "Stirb langsam",
    startTime: new Date("2026-03-01T20:15:00Z"),
    endTime: new Date("2026-03-01T22:30:00Z"),
    channelId: "ch-1",
    channelName: "ARD",
    description: "Action film (1988)",
    ...overrides,
  }
}

describe("MatchingEngine", () => {
  const engine = new MatchingEngine(cfg)

  it("matches on preferred language (exact)", () => {
    const { matches, unmatched } = engine.match([makeItem()], [makeEvent()])
    expect(matches).toHaveLength(1)
    expect(matches[0].matchedLanguage).toBe("de")
    expect(matches[0].confidence).toBe("exact")
    expect(unmatched).toHaveLength(0)
  })

  it("falls back to English when German title not found in EPG", () => {
    const { matches } = engine.match(
      [makeItem()],
      [makeEvent({ title: "Die Hard" })],
    )
    expect(matches).toHaveLength(1)
    expect(matches[0].matchedLanguage).toBe("en")
  })

  it("returns unmatched when no EPG event found", () => {
    const { unmatched } = engine.match(
      [makeItem()],
      [makeEvent({ title: "Totally Unrelated Film" })],
    )
    expect(unmatched).toHaveLength(1)
  })

  it("filters by year when EPG description contains year", () => {
    const events = [
      makeEvent({ eventId: "e1", title: "Stirb langsam", description: "(1988)" }),
      makeEvent({ eventId: "e2", title: "Stirb langsam", description: "(2013)" }), // remake year
    ]
    const { matches } = engine.match([makeItem()], events)
    expect(matches).toHaveLength(1)
    expect(matches[0].event.eventId).toBe("e1")
  })

  it("strips edition markers before matching", () => {
    const { matches } = engine.match(
      [makeItem({ localizedTitles: { de: "Stirb langsam - Extended Edition", en: "Die Hard" } })],
      [makeEvent({ title: "Stirb langsam" })],
    )
    expect(matches).toHaveLength(1)
  })

  it("matches on original title when no localized titles are available", () => {
    const item = makeItem({ originalTitle: "Die Hard", localizedTitles: {} })
    const { matches, unmatched } = engine.match([item], [makeEvent({ title: "Die Hard" })])
    expect(unmatched).toHaveLength(0)
    expect(matches).toHaveLength(1)
    expect(matches[0].matchedLanguage).toBe("original")
    expect(matches[0].confidence).toBe("exact")
  })

  it("reports ambiguous when the title matches but the year does not", () => {
    const events = [
      makeEvent({ eventId: "e-remake", title: "Stirb langsam", description: "(2013)" }),
    ]
    const { matches, ambiguous, unmatched } = engine.match([makeItem()], events)
    expect(matches).toHaveLength(0)
    expect(unmatched).toHaveLength(0)
    expect(ambiguous).toHaveLength(1)
    expect(ambiguous[0].reason).toContain("year differs")
    expect(ambiguous[0].candidates).toHaveLength(1)
  })

  it("prefers a fallback-language match over a year-rejected preferred-language hit", () => {
    const events = [
      makeEvent({ eventId: "e-wrong-year", title: "Stirb langsam", description: "(2013)" }),
      makeEvent({ eventId: "e-right", title: "Die Hard", description: "(1988)" }),
    ]
    const { matches, ambiguous } = engine.match([makeItem()], events)
    expect(ambiguous).toHaveLength(0)
    expect(matches).toHaveLength(1)
    expect(matches[0].event.eventId).toBe("e-right")
  })

  it("picks earliest airing when same movie appears multiple times in EPG", () => {
    const events = [
      makeEvent({ eventId: "e-later", title: "Stirb langsam", startTime: new Date("2026-03-10T20:00:00Z") }),
      makeEvent({ eventId: "e-earliest", title: "Stirb langsam", startTime: new Date("2026-03-01T20:00:00Z") }),
      makeEvent({ eventId: "e-middle", title: "Stirb langsam", startTime: new Date("2026-03-05T20:00:00Z") }),
    ]
    const { matches, ambiguous } = engine.match([makeItem()], events)
    expect(matches).toHaveLength(1)
    expect(matches[0].event.eventId).toBe("e-earliest")
    expect(ambiguous).toHaveLength(0)
  })

  it.each([
    ["Michael", "Michael Mittermeier live! Flashback - Die Rückkehr der Zukunft"],
    ["Homefront", "The Marine 3: Homefront (2013)"],
    ["Rocky", "The Rocky Horror Picture Show"],
    ["Mother", "Stage Mother"],
    ["Fast & Furious 6", "Fast & Furious 7"],
    ["Rocky II", "Rocky III"],
  ])("does not match %s to %s", (wanted, aired) => {
    const fuzzy = new MatchingEngine({ ...cfg, fuzzyEnabled: true })
    const item = makeItem({ originalTitle: wanted, localizedTitles: {}, year: 2013 })
    const { matches } = fuzzy.match([item], [makeEvent({ title: aired, description: undefined })])
    expect(matches).toHaveLength(0)
  })

  it.each([
    "James Bond 007 - Man lebt nur zweimal",
    "James Bond 007: Man lebt nur zweimal (1967)",
  ])("matches a franchise-prefixed title: %s", (aired) => {
    const item = makeItem({ originalTitle: "Man lebt nur zweimal", localizedTitles: {}, year: 1967 })
    const { matches } = engine.match([item], [makeEvent({ title: aired, description: undefined })])
    expect(matches[0]?.confidence).toBe("suffix")
  })

  it("fuzzy matches a small spelling difference", () => {
    const fuzzy = new MatchingEngine({ ...cfg, fuzzyEnabled: true })
    const item = makeItem({ originalTitle: "Ghostbusters", localizedTitles: {}, year: 1984 })
    const events = [makeEvent({ title: "Ghost Busters", description: "(1984)" })]
    expect(fuzzy.match([item], events).matches[0]?.confidence).toBe("fuzzy")
  })
})
