import axios from "axios"
import { gotScraping } from "got-scraping"
import { parseImdbCsvText } from "./imdb-csv.js"
import type { WatchlistSource, WatchlistItem } from "./index.js"

// IMDb export system (as of 2026) is fully async and GraphQL-driven.
//
// Flow:
//   1. Warm up session cookies by visiting the IMDb homepage, the user's
//      watchlist page (to discover the list ID), and the /exports/ hub.
//   2. Trigger exports via GraphQL mutations:
//        - createListExport($listId)   — for the watchlist (requires list ID)
//        - createRatingsExport         — for user ratings
//   3. Poll `getExports` until each triggered export reaches status "READY".
//      READY exports include a pre-signed S3 URL for the CSV download.
//   4. Download the CSVs and parse with the existing parseImdbCsvText helper.
//
// The `at-main` session cookie (Amazon auth token) is the primary authenticator,
// but `session-id`, `session-token`, and `ubid-main` must also be present.
// These are obtained by doing a normal page request before hitting the GraphQL API.

const GQL_URL = "https://api.graphql.imdb.com/"

/** Captures an IMDb list ID (ls-number) from a string. */
const LIST_ID_RE = /ls\d{7,10}/

// GraphQL mutation to start a list (watchlist / custom list) export
const START_LIST_EXPORT = `
  mutation StartListExport($listId: ID!) {
    createListExport(input: { listId: $listId }) {
      status { id }
    }
  }
`

// GraphQL mutation to start a ratings export
const START_RATINGS_EXPORT = `
  mutation StartRatingsExport {
    createRatingsExport {
      status { id }
    }
  }
`

// GraphQL query to list pending/ready exports (sorted newest first)
const GET_EXPORTS = `
  query GetExports($first: Int!) {
    getExports(
      first: $first
      input: { exportTypes: [LIST, RATINGS] }
      sort: { by: STARTED_ON, order: DESC }
    ) {
      edges {
        node {
          startedOn
          status { id }
          resultUrl
        }
      }
    }
  }
`

export interface ImdbAutoStatus {
  userId: string
  lists: string[]
  lastFetchAt: string | null
  lastFetchStatus: "ok" | "error" | "never"
  lastFetchCount: number
  lastError: string | null
}

export class ImdbAutoSource implements WatchlistSource {
  private status: ImdbAutoStatus
  // Accumulated session cookies from IMDb page warm-up
  private sessionCookies: Map<string, string> = new Map()

  constructor(
    private readonly userId: string,
    private readonly cookie: string,
    private readonly lists: Array<"watchlist" | "ratings">,
    private readonly minRating: number,
    private readonly pollTimeoutMs: number = 120_000,
    private readonly pollIntervalMs: number = 4_000,
    private readonly watchlistListId?: string,
    private readonly extraCookies: Record<string, string> = {},
  ) {
    this.status = {
      userId,
      lists: [...lists],
      lastFetchAt: null,
      lastFetchStatus: "never",
      lastFetchCount: 0,
      lastError: null,
    }
    // Seed with the configured at-main cookie, then any extra cookies
    this.sessionCookies.set("at-main", cookie)
    for (const [k, v] of Object.entries(extraCookies)) this.sessionCookies.set(k, v)
  }

  getStatus(): Readonly<ImdbAutoStatus> {
    return { ...this.status }
  }

  /** Replace all cookies, discarding the configured ones and anything gathered during warm-up. */
  setSession(cookies: Record<string, string>): void {
    this.sessionCookies = new Map(Object.entries(cookies))
  }

  async refresh(): Promise<void> {
    await this.fetchWatchlist()
  }

  async fetchWatchlist(): Promise<WatchlistItem[]> {
    try {
      const items = await this.doFetch()
      this.status = {
        ...this.status,
        lastFetchAt: new Date().toISOString(),
        lastFetchStatus: "ok",
        lastFetchCount: items.length,
        lastError: null,
      }
      return items
    } catch (err) {
      this.status = {
        ...this.status,
        lastFetchAt: new Date().toISOString(),
        lastFetchStatus: "error",
        lastError: (err as Error).message,
      }
      throw err
    }
  }

  private cookieHeader(): string {
    return [...this.sessionCookies.entries()].map(([k, v]) => `${k}=${v}`).join("; ")
  }

  private collectSetCookies(headers: Record<string, string | string[]>): void {
    const raw = headers["set-cookie"]
    const cookies: string[] = Array.isArray(raw) ? raw : raw ? [raw] : []
    for (const c of cookies) {
      const pair = c.split(";")[0].trim()
      const idx = pair.indexOf("=")
      if (idx > 0) this.sessionCookies.set(pair.slice(0, idx), pair.slice(idx + 1))
    }
  }

  /** Visit an IMDb page to establish a full session cookie set. */
  private async warmPage(url: string): Promise<string> {
    const res = await gotScraping.get(url, {
      headerGeneratorOptions: {
        browsers: [{ name: "chrome" as const, minVersion: 120 }],
        operatingSystems: ["windows" as const],
      },
      headers: {
        Cookie: this.cookieHeader(),
      },
      followRedirect: true,
      timeout: { request: 15_000 },
      throwHttpErrors: false,
    })
    this.collectSetCookies(res.headers as Record<string, string | string[]>)
    return res.body
  }

  /** Discover the user's watchlist list ID (e.g. "ls056610540") from the page. */
  private async discoverWatchlistId(): Promise<string> {
    // Config override — skip page scraping entirely (useful when Cloudflare blocks the page)
    if (this.watchlistListId) return this.watchlistListId

    // Use gotScraping directly so we can inspect res.url — IMDb often issues a
    // server-side redirect from /user/{id}/watchlist/ to /list/{lsXXX}/ and
    // the list ID is embedded in that final URL.
    const res = await gotScraping.get(
      `https://www.imdb.com/user/${this.userId}/watchlist/`,
      {
        headerGeneratorOptions: {
          browsers: [{ name: "chrome" as const, minVersion: 120 }],
          operatingSystems: ["windows" as const],
        },
        headers: { Cookie: this.cookieHeader() },
        followRedirect: true,
        timeout: { request: 15_000 },
        throwHttpErrors: false,
      },
    )
    this.collectSetCookies(res.headers as Record<string, string | string[]>)
    const html = res.body

    // HTTP 202 with a minimal-HTML body is Cloudflare's managed challenge page.
    // No amount of retrying will help without a valid cf_clearance cookie.
    const isCfChallenge = res.statusCode === 202 || (res.statusCode !== 200 && /<title>\s*<\/title>/i.test(html))
    if (isCfChallenge) {
      throw new Error(
        `IMDb blocked the watchlist page with a bot-detection challenge (HTTP ${res.statusCode}). ` +
          `Two ways to fix this:\n` +
          `  1. Add watchlist_list_id to your imdb_auto config: find it in the IMDb watchlist ` +
          `page HTML (right-click → View Page Source, search for 'ls0').\n` +
          `  2. Add extra_cookies to your imdb_auto config with your full browser session: ` +
          `copy aws-waf-token, session-id, session-token and ubid-main from DevTools ` +
          `(Application → Cookies → https://www.imdb.com).`,
      )
    }

    // Strategy 0: list ID present in the final redirect URL
    const finalUrlMatch = LIST_ID_RE.exec(res.url)
    if (finalUrlMatch) return finalUrlMatch[0]

    const lsCapture = LIST_ID_RE.source // ls\d{7,10}

    // Strategy 1: search inside __NEXT_DATA__ JSON (older IMDb pages)
    const ndm = html.match(
      /<script[^>]+id="__NEXT_DATA__"[^>]*type="application\/json"[^>]*>([\s\S]*?)<\/script>|<script[^>]+type="application\/json"[^>]*id="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/,
    )
    if (ndm) {
      const str = ndm[1] ?? ndm[2]
      const hit =
        str.match(/"listId"\s*:\s*"(ls\d+)"/) ??
        str.match(new RegExp(`"(${lsCapture})"`))
      if (hit) return hit[1]
    }

    // Strategy 2: canonical <link> tag — IMDb often redirects to /list/ls######/
    const canonicalMatch =
      html.match(new RegExp(`<link[^>]+rel=["']canonical["'][^>]+href=["'][^"']*/(${lsCapture})[/"'][^>]*>`)) ??
      html.match(new RegExp(`<link[^>]+href=["'][^"']*/(${lsCapture})[/"'][^>]*rel=["']canonical["'][^>]*>`))
    if (canonicalMatch) return canonicalMatch[1]

    // Strategy 3: any <meta> tag whose content looks like a list ID
    const metaMatch = html.match(new RegExp(`<meta[^>]+content=["'](${lsCapture})["'][^>]*>`))
    if (metaMatch) return metaMatch[1]

    // Strategy 4: list ID in any URL path within the page (href/src/data-url attributes)
    const urlPathMatch = html.match(new RegExp(`/list/(${lsCapture})/`))
    if (urlPathMatch) return urlPathMatch[1]

    // Strategy 5: bare ls-number anywhere in the page (last resort)
    const bareMatch = html.match(new RegExp(`"(${lsCapture})"`))
    if (bareMatch) return bareMatch[1]

    throw new Error(
      `Could not find watchlist list ID for user ${this.userId}. ` +
        `Make sure the at-main cookie belongs to this user and the watchlist is not empty.`,
    )
  }

  /** Call the IMDb GraphQL API. */
  private async gql<T>(
    query: string,
    variables: Record<string, unknown> = {},
  ): Promise<T> {
    const res = await axios.post<{ data?: T; errors?: Array<{ message: string }> }>(
      GQL_URL,
      { query, variables },
      {
        headers: {
          Cookie: this.cookieHeader(),
          "User-Agent":
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36",
          "Content-Type": "application/json",
          Accept: "application/graphql+json, application/json",
          // Sent by IMDb's own web client; without these the API may answer 403
          "x-imdb-client-name": "imdb-web-next-localized",
          "x-imdb-user-country": "US",
          "x-imdb-user-language": "en-US",
          Origin: "https://www.imdb.com",
          Referer: "https://www.imdb.com/exports/",
        },
        timeout: 20_000,
        validateStatus: () => true,
      },
    )
    this.collectSetCookies(res.headers as Record<string, string | string[]>)
    const hint = ` If your IMDb session expired, paste a new one in the dashboard: Sources → Update IMDb session.`
    if (res.data.errors?.length) {
      throw new Error(`IMDb GraphQL: ${res.data.errors[0].message}.${hint}`)
    }
    if (res.status === 403 && !res.data.data) {
      throw new Error(
        `IMDb refused the API request (HTTP 403). This is likely bot protection rather than an expired session, ` +
          `so pasting new cookies may not help. Until it works again, export your lists from IMDb as CSV ` +
          `and use the imdb_csv source.`,
      )
    }
    if (!res.data.data) {
      throw new Error(`IMDb GraphQL: empty response (HTTP ${res.status}).${hint}`)
    }
    return res.data.data
  }

  private async doFetch(): Promise<WatchlistItem[]> {
    // Warm up the session (IMDb GraphQL requires more than just at-main)
    console.log(`  [imdb-auto] Warming session for ${this.userId}...`)
    await this.warmPage("https://www.imdb.com/")
    await this.warmPage("https://www.imdb.com/exports/")

    const wantWatchlist = this.lists.includes("watchlist")
    const wantRatings = this.lists.includes("ratings")

    let watchlistListId: string | null = null
    if (wantWatchlist) {
      watchlistListId = await this.discoverWatchlistId()
      console.log(`  [imdb-auto] Watchlist list ID: ${watchlistListId}`)
    }

    interface ExportNode {
      startedOn: string
      status: { id: string }
      resultUrl: string | null
    }
    interface GetExportsResult {
      getExports: { edges: Array<{ node: ExportNode }> }
    }
    const getExports = async (): Promise<ExportNode[]> => {
      const data = await this.gql<GetExportsResult>(GET_EXPORTS, { first: 20 })
      return data.getExports?.edges?.map((e) => e.node) ?? []
    }

    // Remember what already exists: older exports stay READY for weeks and
    // must not be mistaken for the ones requested below.
    const previous = new Set((await getExports()).map((e) => e.startedOn))

    // Trigger exports
    const triggerTime = Date.now()

    if (wantWatchlist && watchlistListId) {
      console.log(`  [imdb-auto] Triggering watchlist export...`)
      await this.gql(START_LIST_EXPORT, { listId: watchlistListId })
    }
    if (wantRatings) {
      console.log(`  [imdb-auto] Triggering ratings export...`)
      await this.gql(START_RATINGS_EXPORT)
    }

    // Poll for READY exports
    const deadline = triggerTime + this.pollTimeoutMs
    let watchlistUrl: string | null = null
    let ratingsUrl: string | null = null
    let olderRatings: ExportNode | undefined

    console.log(`  [imdb-auto] Polling for ready exports (up to ${this.pollTimeoutMs / 1000}s)...`)

    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, this.pollIntervalMs))

      for (const exp of await getExports()) {
        if (exp.status.id !== "READY" || !exp.resultUrl) continue
        if (previous.has(exp.startedOn)) {
          // Newest first, so the first one seen is the most recent
          if (!olderRatings && exp.resultUrl.includes("/RATINGS/")) olderRatings = exp
          continue
        }
        const url = exp.resultUrl
        // Distinguish by S3 key path segment (/LIST/ vs /RATINGS/)
        if (!ratingsUrl && wantRatings && url.includes("/RATINGS/")) {
          ratingsUrl = url
        }
        if (!watchlistUrl && wantWatchlist && url.includes("/LIST/")) {
          watchlistUrl = url
        }
      }

      const done =
        (!wantWatchlist || watchlistUrl !== null) &&
        (!wantRatings || ratingsUrl !== null)

      if (done) break

      const waiting = [
        wantWatchlist && !watchlistUrl ? "watchlist" : null,
        wantRatings && !ratingsUrl ? "ratings" : null,
      ]
        .filter(Boolean)
        .join(", ")
      console.log(`  [imdb-auto] Still waiting for: ${waiting}`)
    }

    if (wantWatchlist && !watchlistUrl) {
      throw new Error(
        `IMDb watchlist export timed out after ${this.pollTimeoutMs / 1000}s. ` +
          `This may happen if IMDb is slow — try again.`,
      )
    }
    // Ratings change slowly: an older export beats failing the whole fetch
    if (wantRatings && !ratingsUrl && olderRatings) {
      console.warn(
        `  [imdb-auto] New ratings export not ready after ${this.pollTimeoutMs / 1000}s — ` +
          `using the one from ${olderRatings.startedOn}.`,
      )
      ratingsUrl = olderRatings.resultUrl
    }
    if (wantRatings && !ratingsUrl) {
      throw new Error(
        `IMDb ratings export timed out after ${this.pollTimeoutMs / 1000}s. ` +
          `This may happen if IMDb is slow — try again.`,
      )
    }

    // Download the CSVs
    const all: WatchlistItem[] = []
    const seen = new Set<string>()

    for (const [name, url] of [
      ["watchlist", watchlistUrl],
      ["ratings", ratingsUrl],
    ] as const) {
      if (!url) continue
      console.log(`  [imdb-auto] Downloading ${name} CSV...`)
      const res = await axios.get<string>(url, {
        responseType: "text",
        timeout: 30_000,
        // S3 pre-signed URLs are time-limited; no auth headers needed
        validateStatus: (s: number) => s < 500,
      })
      if (res.status !== 200) {
        throw new Error(
          `IMDb ${name} CSV download failed (HTTP ${res.status}). ` +
            `The pre-signed URL may have expired — try re-fetching.`,
        )
      }
      const items = parseImdbCsvText(res.data, this.minRating).map((item) => ({
        ...item,
        listLabel: name === "watchlist" ? "IMDb Watchlist" : "IMDb Ratings",
      }))
      console.log(`  [imdb-auto] ${name}: ${items.length} items`)
      for (const item of items) {
        if (!seen.has(item.imdbId)) {
          seen.add(item.imdbId)
          all.push(item)
        }
      }
    }

    return all
  }
}

