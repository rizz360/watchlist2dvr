import express from "express"
import { readFileSync } from "node:fs"
import type { Redis } from "ioredis"
import type { DvrAdapter } from "../dvr/index.js"
import type { HistoryStore } from "../state/history.js"
import type { ImdbAutoSource } from "../sources/imdb-auto.js"
import { parseImdbCookies, saveImdbSession } from "../sources/imdb-session.js"
import type { SourceConfig } from "../config.js"

export interface WebDeps {
  dvr: DvrAdapter
  history: HistoryStore
  redis: Redis
  imdbAutoSources?: ImdbAutoSource[]
  sourceConfigs?: SourceConfig[]
}

export function startWebServer(deps: WebDeps, port: number): void {
  const app = express()
  let buildDate = process.env.BUILD_DATE || null
  if (!buildDate) {
    try {
      buildDate = readFileSync("/app/BUILD_DATE", "utf-8").trim() || null
    } catch {
      buildDate = null
    }
  }

  app.get("/api/status", (_req, res) => {
    deps.history
      .getLastRun()
      .then((last) => {
        res.json({
          service: "watchlist2dvr",
          buildDate,
          lastRun: last
            ? {
                at: last.completedAt,
                startedAt: last.startedAt,
                scheduled: last.scheduled,
                matched: last.matchesFound,
                dryRun: last.dryRun,
                errors: last.errors ?? [],
              }
            : null,
        })
      })
      .catch((err: Error) => res.status(500).json({ error: err.message }))
  })

  // Flat stats endpoint designed for Homepage / Gethomepage custom API widget
  app.get("/api/stats", (_req, res) => {
    deps.history
      .getLastRun()
      .then((last) => {
        if (!last) {
          res.json({
            total: 0,
            matched: 0,
            scheduled: 0,
            inLibrary: 0,
            ambiguous: 0,
            unmatched: 0,
            lastRun: null,
            dryRun: false,
          })
          return
        }
        res.json({
          total: last.itemsTotal,
          matched: last.matches.length,
          scheduled: last.itemsAlreadyScheduled,
          inLibrary: last.itemsInLibrary,
          ambiguous: last.ambiguous,
          unmatched: last.unmatched,
          lastRun: last.completedAt,
          dryRun: last.dryRun,
        })
      })
      .catch((err: Error) => res.status(500).json({ error: err.message }))
  })

  app.get("/api/history", (_req, res) => {
    deps.history
      .getRuns(50)
      .then((runs) => res.json(runs))
      .catch((err: Error) => res.status(500).json({ error: err.message }))
  })

  app.get("/api/upcoming", (_req, res) => {
    deps.dvr
      .getScheduledEntries()
      .then((entries) => {
        const upcoming = entries
          .filter((e) => e.status === "scheduled" || e.status === "recording")
          .sort((a, b) => a.startTime.getTime() - b.startTime.getTime())
        res.json(upcoming)
      })
      .catch((err: Error) => res.status(503).json({ error: err.message }))
  })

  app.get("/api/watchlist", (_req, res) => {
    deps.history
      .getLastRun()
      .then(async (last) => {
        if (!last) {
          res.json({ items: [] })
          return
        }
        const rawItems = [
          ...(last.inLibraryItems ?? []).map((x) => ({ ...x, status: "in_library" as const })),
          ...(last.alreadyScheduledItems ?? []).map((x) => ({ ...x, status: "already_scheduled" as const })),
          ...last.matches.map((m) => ({
            imdbId: m.imdbId,
            originalTitle: m.originalTitle,
            localizedTitle: m.localizedTitle,
            source: m.source,
            listLabel: m.listLabel,
            userRating: m.userRating,
            year: m.year,
            status: "matched" as const,
            match: m,
          })),
          ...last.ambiguousItems.map((a) => ({
            imdbId: a.imdbId,
            originalTitle: a.originalTitle,
            localizedTitle: a.localizedTitle,
            source: a.source,
            listLabel: a.listLabel,
            userRating: a.userRating,
            year: a.year,
            status: "ambiguous" as const,
            reason: a.reason,
          })),
          ...last.unmatchedItems.map((u) => ({
            imdbId: u.imdbId,
            originalTitle: u.originalTitle,
            localizedTitle: u.localizedTitle,
            source: u.source,
            listLabel: u.listLabel,
            userRating: u.userRating,
            status: "unmatched" as const,
            year: u.year,
          })),
        ]
        // Batch rating lookups into a single MGET instead of one GET per item
        const ratings = rawItems.length
          ? await deps.redis.mget(rawItems.map((item) => `tmdb:rating:${item.imdbId}`))
          : []
        const items = rawItems.map((item, i) => {
          const cached = ratings[i]
          const tmdbRating = cached && cached !== "NOT_FOUND" ? parseFloat(cached) : null
          return { ...item, tmdbRating }
        })
        res.json({ items })
      })
      .catch((err: Error) => res.status(500).json({ error: err.message }))
  })

  const DEBUG_CACHES: Array<{ name: string; label: string; type: "prefix" | "blob"; key: string }> = [
    { name: "tmdb-ids",          label: "tmdb:id:",             type: "prefix", key: "tmdb:id:*" },
    { name: "tmdb-titles",       label: "tmdb:titles:",         type: "prefix", key: "tmdb:titles:*" },
    { name: "plex-library",      label: "plex:library:",        type: "blob",   key: "plex:library:all:v2" },
    { name: "jellyfin-library",  label: "jellyfin:library:",    type: "blob",   key: "jellyfin:library:all:v2" },
    { name: "scheduled",         label: "state:scheduled:",     type: "prefix", key: "state:scheduled:*" },
  ]

  app.get("/api/debug/cache", (_req, res) => {
    Promise.all(
      DEBUG_CACHES.map((c) =>
        c.type === "blob"
          ? deps.redis.get(c.key).then((raw) => (raw ? (JSON.parse(raw) as string[]).length : 0))
          : deps.redis.keys(c.key).then((keys) => keys.length),
      ),
    )
      .then((counts) => {
        const caches = DEBUG_CACHES.map((c, i) => ({ name: c.name, label: c.label, count: counts[i] }))
        res.json({ caches })
      })
      .catch((err: Error) => res.status(500).json({ error: err.message }))
  })

  app.post("/api/debug/cache/:name/clear", (req, res) => {
    const entry = DEBUG_CACHES.find((c) => c.name === req.params.name)
    if (!entry) {
      res.status(404).json({ error: "Unknown cache name" })
      return
    }
    const del = entry.type === "blob"
      ? deps.redis.del(entry.key).then(() => undefined)
      : deps.redis.keys(entry.key).then((keys) => keys.length > 0 ? deps.redis.del(...keys).then(() => undefined) : undefined)
    del
      .then(() => res.json({ ok: true }))
      .catch((err: Error) => res.status(500).json({ error: err.message }))
  })

  app.get("/api/debug/scheduled", (_req, res) => {
    deps.redis
      .keys("state:scheduled:*")
      .then(async (keys) => {
        if (keys.length === 0) {
          res.json({ entries: [] })
          return
        }
        const imdbIds = keys.map((k) => k.replace("state:scheduled:", ""))
        const ttls = await Promise.all(keys.map((k) => deps.redis.ttl(k)))

        // Build title map from last run history
        const last = await deps.history.getLastRun()
        const titleMap = new Map<string, string>()
        if (last) {
          for (const m of last.matches) titleMap.set(m.imdbId, m.originalTitle)
          for (const a of last.ambiguousItems) titleMap.set(a.imdbId, a.originalTitle)
          for (const u of last.unmatchedItems) titleMap.set(u.imdbId, u.originalTitle)
          for (const x of last.inLibraryItems ?? []) titleMap.set(x.imdbId, x.originalTitle)
          for (const x of last.alreadyScheduledItems ?? []) titleMap.set(x.imdbId, x.originalTitle)
        }

        const entries = imdbIds
          .map((id, i) => ({ imdbId: id, title: titleMap.get(id) ?? null, ttlSeconds: ttls[i] }))
          .sort((a, b) => (a.title ?? a.imdbId).localeCompare(b.title ?? b.imdbId))
        res.json({ entries })
      })
      .catch((err: Error) => res.status(500).json({ error: err.message }))
  })

  app.get("/api/debug/cache/:imdbId", (req, res) => {
    const { imdbId } = req.params
    if (!/^tt\d+$/.test(imdbId)) {
      res.status(400).json({ error: "Invalid IMDb ID" })
      return
    }
    Promise.all([
      deps.redis.get(`tmdb:id:${imdbId}`),
      deps.redis.get(`tmdb:titles:${imdbId}`),
    ])
      .then(([tmdbId, titlesRaw]) => {
        res.json({
          imdbId,
          tmdbId: tmdbId ? parseInt(tmdbId, 10) : null,
          titles: titlesRaw ? (JSON.parse(titlesRaw) as Record<string, string>) : null,
        })
      })
      .catch((err: Error) => res.status(500).json({ error: err.message }))
  })

  // --- IMDb Auto-download source status and refresh ---

  app.get("/api/sources", (_req, res) => {
    const autoByUserId = new Map(
      (deps.imdbAutoSources ?? []).map((s) => [s.getStatus().userId, s]),
    )
    const sources = (deps.sourceConfigs ?? []).map((cfg) => {
      if (cfg.type === "imdb_auto") {
        const live = autoByUserId.get(cfg.user_id)
        return live
          ? { type: "imdb_auto", ...live.getStatus() }
          : { type: "imdb_auto", userId: cfg.user_id, lists: cfg.lists }
      }
      if (cfg.type === "trakt") return { type: "trakt", username: cfg.username }
      if (cfg.type === "imdb_csv") return { type: "imdb_csv", path: cfg.path, minRating: cfg.min_rating }
      if (cfg.type === "imdb_public_lists") return { type: "imdb_public_lists", lists: cfg.lists }
      if (cfg.type === "tmdb_lists") return { type: "tmdb_lists", lists: cfg.lists, pages: cfg.pages }
      // Fallback for future source types: expose only the type, never the raw
      // config (which may contain cookies or API keys).
      return { type: (cfg as { type: string }).type }
    })
    res.json({ sources })
  })

  app.post("/api/sources/imdb/:userId/refresh", (req, res) => {
    const { userId } = req.params
    // Validate format to prevent misuse (userId is only used to look up a pre-configured source)
    if (!/^ur\d+$/.test(userId)) {
      res.status(400).json({ error: "Invalid IMDb user ID format" })
      return
    }
    const source = (deps.imdbAutoSources ?? []).find((s) => s.getStatus().userId === userId)
    if (!source) {
      res.status(404).json({ error: `No imdb_auto source configured for ${userId}` })
      return
    }
    source
      .refresh()
      .then(() => res.json({ ok: true, status: source.getStatus() }))
      .catch((err: Error) =>
        res.status(500).json({ error: err.message, status: source.getStatus() }),
      )
  })

  // Write-only: cookie values are never returned. Requiring a JSON body keeps
  // other websites from submitting this cross-origin without a preflight.
  app.post("/api/sources/imdb/:userId/session", express.json({ limit: "64kb" }), (req, res) => {
    const { userId } = req.params
    const source = (deps.imdbAutoSources ?? []).find((s) => s.getStatus().userId === userId)
    const cfg = (deps.sourceConfigs ?? []).find((c) => c.type === "imdb_auto" && c.user_id === userId)
    if (!source || cfg?.type !== "imdb_auto") {
      res.status(404).json({ error: "No imdb_auto source configured for this user ID" })
      return
    }
    const input = (req.body as { input?: unknown } | undefined)?.input
    if (typeof input !== "string") {
      res.status(400).json({ error: 'Expected a JSON body with an "input" string' })
      return
    }
    let cookies: Record<string, string>
    try {
      cookies = parseImdbCookies(input)
    } catch (err) {
      res.status(400).json({ error: (err as Error).message })
      return
    }
    saveImdbSession(deps.redis, userId, cfg.cookie, cookies)
      .then(() => {
        source.setSession(cookies)
        res.json({ ok: true, cookies: Object.keys(cookies) })
      })
      .catch((err: Error) => res.status(500).json({ error: err.message }))
  })

  app.get("/{*splat}",(_req, res) => {
    res.setHeader("Content-Type", "text/html; charset=utf-8")
    res.send(dashboardHtml())
  })

  app.listen(port, () => {
    console.log(`[web] Dashboard available at http://localhost:${port}`)
  })
}

function dashboardHtml(): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>watchlist2dvr</title>
<style>
*{box-sizing:border-box;margin:0;padding:0}
body{font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;background:#0f0f1a;color:#e0e0f0;min-height:100vh}
header{padding:1.2rem 2rem;border-bottom:1px solid #2a2a4a;display:flex;align-items:center;justify-content:space-between;background:#13132a}
header h1{font-size:1.3rem;font-weight:600;color:#a78bfa;letter-spacing:-.5px}
.last-run{font-size:.82rem;color:#6b6b8a}
nav{padding:0 2rem;border-bottom:1px solid #2a2a4a;background:#13132a;display:flex;gap:0}
nav button{background:none;border:none;color:#8888aa;padding:.85rem 1.4rem;cursor:pointer;font-size:.88rem;border-bottom:2px solid transparent;transition:color .15s,border-color .15s}
nav button:hover{color:#c0c0e0}
nav button.active{color:#a78bfa;border-bottom-color:#a78bfa}
main{padding:2rem;max-width:1280px;margin:0 auto}
@media (max-width:700px){main{padding:1rem}header{padding:1rem}nav{padding:0 1rem;overflow-x:auto}th,td{padding:.5rem .6rem}}
.tab{display:none}
.tab.active{display:block}
.stat-row{display:flex;gap:1rem;margin-bottom:1.75rem;flex-wrap:wrap}
.stat-card{background:#1a1a30;border:1px solid #2a2a4a;border-radius:8px;padding:.9rem 1.4rem;min-width:130px;cursor:pointer;transition:border-color .15s}
.stat-card:hover{border-color:#6060a0}
.stat-card .lbl{font-size:.72rem;color:#6b6b8a;text-transform:uppercase;letter-spacing:.05em}
.stat-card .val{font-size:1.9rem;font-weight:700;color:#a78bfa;margin-top:.2rem}
table{width:100%;border-collapse:collapse;font-size:.88rem}
th{text-align:left;padding:.65rem 1rem;color:#6b6b8a;font-size:.72rem;text-transform:uppercase;letter-spacing:.05em;border-bottom:1px solid #2a2a4a}
td{padding:.75rem 1rem;border-bottom:1px solid #1e1e38;color:#c0c0e0;vertical-align:middle}
tr:hover td{background:#1a1a30}
.tr-library td{background:#0e1f14}
.tr-library:hover td{background:#142a1c}
.badge{display:inline-block;padding:.18rem .55rem;border-radius:999px;font-size:.72rem;font-weight:500}
.badge-exact,.badge-scheduled{background:#1e3a5f;color:#60a5fa}
.badge-suffix{background:#1e3a4a;color:#7dd3fc}
.badge-recording{background:#14532d;color:#4ade80}
.badge-fuzzy{background:#713f12;color:#fbbf24}
.filter-bar{display:flex;gap:.6rem;align-items:center;flex-wrap:wrap;margin-bottom:1.2rem}
.filter-bar input{background:#1a1a30;border:1px solid #2a2a4a;color:#e0e0f0;padding:.45rem .8rem;border-radius:6px;font-size:.85rem;flex:1;min-width:180px;max-width:320px}
.filter-bar input::placeholder{color:#4a4a6a}
.filter-bar input:focus{outline:none;border-color:#6060a0}
.fbtn{background:none;border:1px solid #2a2a4a;color:#8888aa;padding:.35rem .85rem;border-radius:999px;cursor:pointer;font-size:.75rem;transition:color .15s,border-color .15s,background .15s}
.fbtn:hover{color:#c0c0e0;border-color:#5050a0}
.fbtn.active{background:#2a2a4a;color:#e0e0f0;border-color:#6060a0}
.badge-ambiguous{background:#2a2a1a;color:#fbbf24}
.badge-library{background:#162a1e;color:#4ade80}
.badge-noepg{background:#1e1e2a;color:#6b6b8a}
.badge-dryrun{background:#3a2a12;color:#fbbf24}
.badge-rating{background:#2e1e0a;color:#fbbf24}
.sec{font-size:.8rem;font-weight:600;color:#8888aa;text-transform:uppercase;letter-spacing:.08em;margin:1.5rem 0 .6rem}
.empty{color:#4a4a6a;font-size:.88rem;padding:2.5rem 0;text-align:center}
.run-card{background:#1a1a30;border:1px solid #2a2a4a;border-radius:6px;padding:.9rem 1.4rem;margin-bottom:.6rem}
.run-time{font-size:.78rem;color:#6b6b8a;margin-bottom:.45rem}
.run-stats{display:flex;gap:1.4rem;flex-wrap:wrap}
.run-stat{font-size:.82rem}.run-stat span{color:#a78bfa;font-weight:600}
.run-errors{margin-top:.5rem;color:#f87171;font-size:.78rem}
a{color:#818cf8;text-decoration:none}
a:hover{text-decoration:underline}
.err-box{color:#f87171;font-size:.85rem;padding:1rem;background:#2a1a1a;border-radius:6px;margin:.5rem 0}
.hdr-err{color:#f87171;cursor:pointer}
#wl-content,#up-content,#hi-content,#debug-content,#debug-scheduled{overflow-x:auto}
.title-year{color:#6b6b8a;font-size:.8rem}
.src-card{background:#1a1a30;border:1px solid #2a2a4a;border-radius:8px;padding:.9rem 1.4rem;margin-bottom:.7rem;display:flex;align-items:center;justify-content:space-between;gap:1rem;flex-wrap:wrap}
.src-info{flex:1;min-width:0}
.src-title{font-size:.92rem;font-weight:600;color:#c0c0e0;margin-bottom:.22rem}
.src-meta{font-size:.78rem;color:#6b6b8a}
.src-ok{color:#4ade80}.src-err{color:#f87171}.src-never{color:#6b6b8a}
.guide-box{background:#1a1a30;border:1px solid #2a2a4a;border-radius:8px;padding:1.2rem 1.6rem;margin-top:.8rem}
.guide-box ol{padding-left:1.3rem;color:#c0c0e0;font-size:.88rem;line-height:2}
.guide-box code{background:#0d0d1a;padding:.1rem .4rem;border-radius:3px;font-size:.82rem;color:#a78bfa}
.code-snip{background:#0d0d1a;border:1px solid #2a2a4a;border-radius:6px;padding:.85rem 1.1rem;font-family:monospace;font-size:.78rem;color:#86efac;margin-top:1rem;white-space:pre;line-height:1.7;overflow-x:auto}
.refresh-btn{background:#2a2a4a;border:none;color:#a78bfa;padding:.4rem 1rem;border-radius:6px;cursor:pointer;font-size:.82rem;transition:background .15s;white-space:nowrap;flex-shrink:0}
.refresh-btn:hover{background:#3a3a5a}
.badge-list-pill{display:inline-block;padding:.12rem .45rem;border-radius:4px;font-size:.68rem;font-weight:500;background:#1e1e38;color:#8888cc;margin-left:.3rem;vertical-align:middle}
</style>
</head>
<body>
<header>
  <h1>&#128250; watchlist2dvr</h1>
  <div style="display:flex;align-items:center;gap:.9rem">
    <div class="last-run" id="last-run-info">Loading&hellip;</div>
    <button class="refresh-btn" id="btn-refresh-all" onclick="refreshAll()" title="Reload all data">&#8635; Refresh</button>
  </div>
</header>
<nav>
  <button class="active" id="nav-watchlist" onclick="showTab('watchlist')">Watchlist</button>
  <button id="nav-upcoming" onclick="showTab('upcoming')">Upcoming</button>
  <button id="nav-history" onclick="showTab('history')">History</button>
  <button id="nav-debug" onclick="showTab('debug')">Debug</button>
  <button id="nav-sources" onclick="showTab('sources')">Sources</button>
</nav>
<main>
  <div id="tab-watchlist" class="tab active">
    <div class="stat-row" id="stat-row"></div>
    <div class="filter-bar">
      <input type="text" id="wl-search" placeholder="Search titles…" oninput="filterWatchlist()">
      <button class="fbtn active" id="fbtn-all" onclick="setFilter('all',this)">All</button>
      <button class="fbtn" id="fbtn-matched" onclick="setFilter('matched',this)">Matched</button>
      <button class="fbtn" id="fbtn-already_scheduled" onclick="setFilter('already_scheduled',this)">Scheduled</button>
      <button class="fbtn" id="fbtn-in_library" onclick="setFilter('in_library',this)">In Library</button>
      <button class="fbtn" id="fbtn-ambiguous" onclick="setFilter('ambiguous',this)">Ambiguous</button>
      <button class="fbtn" id="fbtn-unmatched" onclick="setFilter('unmatched',this)">No EPG</button>
    </div>
    <div class="filter-bar" id="list-filter-bar" style="display:none">
      <span style="font-size:.72rem;color:#6b6b8a;text-transform:uppercase;letter-spacing:.05em;white-space:nowrap">List:</span>
      <button class="fbtn active" id="lfbtn-all" onclick="setListFilter(null,this)">All lists</button>
    </div>
    <div id="wl-content"><p class="empty">Loading&hellip;</p></div>
  </div>
  <div id="tab-upcoming" class="tab">
    <div id="up-content"><p class="empty">Loading&hellip;</p></div>
  </div>
  <div id="tab-history" class="tab">
    <div id="hi-content"><p class="empty">Loading&hellip;</p></div>
  </div>
  <div id="tab-debug" class="tab">
    <div id="debug-content"><p class="empty">Loading&hellip;</p></div>
    <div style="margin-top:1.5rem">
      <p class="sec">Scheduled state</p>
      <p style="font-size:.78rem;color:#6b6b8a;margin-bottom:.7rem">Movies held in state from previous runs (skipped for 30 days after scheduling)</p>
      <div id="debug-scheduled"><p class="empty">Loading&hellip;</p></div>
    </div>
    <div style="margin-top:1.5rem">
      <p class="sec">Look up IMDb ID</p>
      <div style="display:flex;gap:.6rem;margin-top:.5rem">
        <input id="debug-id-input" type="text" placeholder="tt0088763" onkeydown="if(event.key==='Enter')lookupCache()" style="background:#1a1a30;border:1px solid #2a2a4a;color:#e0e0f0;padding:.5rem .8rem;border-radius:6px;font-size:.88rem;width:220px">
        <button onclick="lookupCache()" style="background:#2a2a4a;border:none;color:#a78bfa;padding:.5rem 1rem;border-radius:6px;cursor:pointer;font-size:.88rem">Look up</button>
      </div>
      <div id="debug-lookup-result" style="margin-top:.8rem"></div>
    </div>
  </div>
  <div id="tab-sources" class="tab">
    <div id="src-auto-status"><p class="empty">Loading&hellip;</p></div>
    <div id="imdb-session" style="display:none">
      <p class="sec" style="margin-top:2rem">Update IMDb session</p>
      <div class="guide-box">
        <ol>
          <li><a href="https://www.imdb.com" target="_blank" rel="noopener">Open imdb.com</a> and sign in</li>
          <li>Open DevTools (<code>F12</code> or <code>&#8984;+Option+I</code>) &rarr; <strong>Network</strong> tab, then reload the page</li>
          <li>Right-click the first <code>www.imdb.com</code> request &rarr; <strong>Copy</strong> &rarr; <strong>Copy as cURL</strong></li>
          <li>Paste it below</li>
        </ol>
        <select id="imdb-session-user" style="background:#0d0d1a;border:1px solid #2a2a4a;color:#e0e0f0;padding:.4rem;border-radius:6px;margin-top:.6rem"></select>
        <textarea id="imdb-session-input" rows="5" spellcheck="false" autocomplete="off" placeholder="curl &#39;https://www.imdb.com/&#39; ..." style="width:100%;margin-top:.6rem;background:#0d0d1a;border:1px solid #2a2a4a;color:#e0e0f0;padding:.6rem;border-radius:6px;font-family:monospace;font-size:.78rem"></textarea>
        <div style="display:flex;align-items:center;gap:.9rem;margin-top:.6rem">
          <button class="refresh-btn" id="imdb-session-save" onclick="saveImdbSession()">Save and test</button>
          <span id="imdb-session-result" style="font-size:.82rem"></span>
        </div>
      </div>
    </div>
    <p class="sec" style="margin-top:2rem">How to set up IMDb auto-download</p>
    <div class="guide-box">
      <ol>
        <li>Go to <a href="https://www.imdb.com" target="_blank" rel="noopener">imdb.com</a> and sign in to your account</li>
        <li>Open DevTools: <code>F12</code> on Windows/Linux &nbsp;&bull;&nbsp; <code>&#8984;+Option+I</code> on Mac</li>
        <li>Click the <strong>Application</strong> tab &rarr; <strong>Storage</strong> &rarr; <strong>Cookies</strong> &rarr; <code>https://www.imdb.com</code></li>
        <li>Find the row where <strong>Name</strong> = <code>at-main</code> and copy its entire <strong>Value</strong></li>
        <li>Your IMDb user ID is the <code>urXXXXXXX</code> part of your profile URL:<br><code>https://www.imdb.com/user/<strong>ur12345678</strong>/</code></li>
      </ol>
      <p style="margin-top:.9rem;font-size:.83rem;color:#c0c0e0">Add this block to <code>config.yaml</code> (under <code>sources:</code>), then restart the service. Your user ID is the <code>urXXXXXXX</code> from your IMDb profile URL: <code>imdb.com/user/<strong>ur12345678</strong>/</code></p>
      <div class="code-snip">- type: imdb_auto
  user_id: &quot;ur12345678&quot;   # replace with your IMDb user ID
  cookie: &quot;v%3D1%7C&hellip;&quot;  # replace with the at-main cookie value
  lists:
    - watchlist              # movies you&apos;ve marked &ldquo;Want to See&rdquo;
    - ratings                # movies you&apos;ve rated
  min_rating: 1             # skip rated movies below this score (1&ndash;10)</div>
      <p style="margin-top:.9rem;font-size:.79rem;color:#6b6b8a">The cookie expires when you log out of IMDb. If fetching stops working, use <strong>Update IMDb session</strong> above &mdash; no restart needed.</p>
    </div>
  </div>
</main>
<script>
var TAB_NAMES = ['watchlist','upcoming','history','debug','sources'];
function showTab(name) {
  document.querySelectorAll('.tab').forEach(function(t){t.classList.remove('active')});
  document.querySelectorAll('nav button').forEach(function(b){b.classList.remove('active')});
  document.getElementById('tab-'+name).classList.add('active');
  document.getElementById('nav-'+name).classList.add('active');
  if (location.hash !== '#'+name) history.replaceState(null, '', '#'+name);
}
function esc(s) {
  return String(s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;');
}
function fmtDate(iso) {
  if (!iso) return '&mdash;';
  return new Date(iso).toLocaleString();
}
function timeAgo(iso) {
  var s = Math.floor((Date.now() - new Date(iso).getTime()) / 1000);
  if (s < 0) s = 0;
  if (s < 60) return 'just now';
  if (s < 3600) return Math.floor(s/60) + ' min ago';
  if (s < 86400) return Math.floor(s/3600) + ' h ago';
  return Math.floor(s/86400) + ' d ago';
}
function fmtDuration(ms) {
  if (ms == null || isNaN(ms) || ms < 0) return '&mdash;';
  var min = Math.round(ms / 60000);
  if (min < 1) return Math.round(ms/1000) + 's';
  if (min < 60) return min + ' min';
  var h = Math.floor(min/60);
  return h + 'h ' + (min % 60) + 'm';
}

function loadStatus() {
  fetch('/api/status').then(function(r){return r.json()}).then(function(d) {
    var el = document.getElementById('last-run-info');
    var buildPart = d.buildDate ? ' &nbsp;&bull;&nbsp; built ' + new Date(d.buildDate).toLocaleDateString() : '';
    if (d.lastRun) {
      var when = '<span title="' + esc(new Date(d.lastRun.at).toLocaleString()) + '">' + timeAgo(d.lastRun.at) + '</span>';
      var errPart = (d.lastRun.errors && d.lastRun.errors.length)
        ? ' &nbsp;&bull;&nbsp; <span class="hdr-err" onclick="showTab(&quot;history&quot;)" title="Open history for details">&#9888; ' + d.lastRun.errors.length + ' error' + (d.lastRun.errors.length !== 1 ? 's' : '') + '</span>'
        : '';
      var dryPart = d.lastRun.dryRun ? ' <span class="badge badge-dryrun">dry run</span>' : '';
      el.innerHTML = 'Last run: ' + when + ' \u2014 ' + d.lastRun.scheduled + ' scheduled' + dryPart + errPart + buildPart;
    } else {
      el.innerHTML = 'No runs recorded yet' + buildPart;
    }
  }).catch(function(){});
}

var wlAllItems = [];
var wlActiveFilter = 'all';
var wlActiveList = null; // null = all lists

function setFilter(status, btn) {
  wlActiveFilter = status;
  document.querySelectorAll('#tab-watchlist .fbtn:not([data-list])').forEach(function(b){b.classList.remove('active')});
  btn.classList.add('active');
  renderWatchlist();
}

function setListFilter(label, btn) {
  wlActiveList = label;
  document.querySelectorAll('[data-list]').forEach(function(b){b.classList.remove('active')});
  btn.classList.add('active');
  renderWatchlist();
}

function filterWatchlist() {
  renderWatchlist();
}

function statClick(filter) {
  var btn = document.getElementById('fbtn-'+filter);
  if (btn) setFilter(filter, btn);
}

function buildListFilterBar(items) {
  var labels = [];
  var seen = {};
  items.forEach(function(item) {
    var l = item.listLabel || null;
    if (l && !seen[l]) { seen[l] = true; labels.push(l); }
  });
  var bar = document.getElementById('list-filter-bar');
  if (labels.length < 2) { bar.style.display = 'none'; return; }
  bar.style.display = 'flex';
  var html = '<span style="font-size:.72rem;color:#6b6b8a;text-transform:uppercase;letter-spacing:.05em;white-space:nowrap">List:</span>';
  html += '<button class="fbtn'+(wlActiveList===null?' active':'')+'" data-list="__all__" onclick="setListFilter(null,this)">All lists</button>';
  labels.forEach(function(l) {
    html += '<button class="fbtn'+(wlActiveList===l?' active':'')+'" data-list="'+esc(l)+'" onclick="setListFilter(this.dataset.list,this)">'+esc(l)+'</button>';
  });
  bar.innerHTML = html;
}

function itemRow(item) {
  var listPill = item.listLabel ? '<span class="badge-list-pill">'+esc(item.listLabel)+'</span>' : '';
  var yearStr = item.year ? ' <span class="title-year">('+item.year+')</span>' : '';
  var displayTitle = (item.localizedTitle && item.localizedTitle !== item.originalTitle)
    ? esc(item.localizedTitle) + yearStr + listPill + '<br><small style="color:#6b6b8a">' + esc(item.originalTitle) + '</small>'
    : esc(item.originalTitle) + yearStr + listPill;
  var id = item.imdbId;
  var extLink = id.startsWith('tmdb:')
    ? ' <a href="https://www.themoviedb.org/movie/'+esc(id.slice(5))+'" target="_blank" rel="noopener">&#x2197;</a>'
    : ' <a href="https://www.imdb.com/title/'+esc(id)+'/" target="_blank" rel="noopener">&#x2197;</a>';
  var ratingHtml = '';
  if (item.userRating) ratingHtml += '<span class="badge badge-rating">&#9733; '+item.userRating+'</span>';
  if (item.tmdbRating != null) ratingHtml += (ratingHtml ? '<br>' : '')+'<span style="color:#6b6b8a;font-size:.76rem">TMDB '+item.tmdbRating.toFixed(1)+'</span>';
  if (!ratingHtml) ratingHtml = '&mdash;';
  var badge='', epg='&mdash;', airtime='&mdash;';
  var rowClass = item.status === 'in_library' ? ' class="tr-library"' : '';
  if (item.status==='matched') {
    badge = '<span class="badge badge-'+esc(item.match.confidence)+'">'+esc(item.match.confidence)+'</span>'
          + (item.match.matchedLanguage ? ' <small style="color:#6b6b8a">'+esc(item.match.matchedLanguage)+'</small>' : '');
    epg = esc(item.match.epgTitle)+'<br><small style="color:#6b6b8a">'+esc(item.match.channelName)+'</small>';
    airtime = fmtDate(item.match.startTime);
  } else if (item.status==='in_library') {
    badge = '<span class="badge badge-library">&#10003; in library</span>';
  } else if (item.status==='already_scheduled') {
    badge = '<span class="badge badge-scheduled">scheduled</span>';
  } else if (item.status==='ambiguous') {
    badge = '<span class="badge badge-ambiguous">ambiguous</span>';
    epg = '<small style="color:#8888aa">'+esc(item.reason)+'</small>';
  } else {
    badge = '<span class="badge badge-noepg">no EPG</span>';
  }
  return '<tr'+rowClass+'><td>'+displayTitle+extLink+'</td><td>'+ratingHtml+'</td><td>'+badge+'</td><td>'+epg+'</td><td>'+airtime+'</td></tr>';
}

function renderWatchlist() {
  var query = (document.getElementById('wl-search').value || '').toLowerCase().trim();
  var items = wlAllItems.filter(function(item) {
    if (wlActiveFilter !== 'all' && item.status !== wlActiveFilter) return false;
    if (wlActiveList !== null && item.listLabel !== wlActiveList) return false;
    if (query) {
      var haystack = (item.originalTitle + ' ' + (item.localizedTitle || '')).toLowerCase();
      return haystack.indexOf(query) !== -1;
    }
    return true;
  });
  if (!items.length) {
    document.getElementById('wl-content').innerHTML = '<p class="empty">No items match.</p>';
    return;
  }
  var html = '<table><thead><tr><th>Title</th><th>Rating</th><th>Status</th><th>EPG / Channel</th><th>Airtime</th></tr></thead><tbody>';
  items.forEach(function(item) { html += itemRow(item); });
  html += '</tbody></table>';
  document.getElementById('wl-content').innerHTML = html;
}

function loadWatchlist() {
  fetch('/api/watchlist').then(function(r){return r.json()}).then(function(data) {
    var items = data.items || [];
    var counts = {matched:0,in_library:0,already_scheduled:0,ambiguous:0,unmatched:0};
    items.forEach(function(i){ if(counts[i.status]!==undefined) counts[i.status]++; });
    var stats = [
      ['Total', items.length, 'all'],
      ['Matched', counts.matched, 'matched'],
      ['In Library', counts.in_library, 'in_library'],
      ['Scheduled', counts.already_scheduled, 'already_scheduled'],
      ['Ambiguous', counts.ambiguous, 'ambiguous'],
      ['No EPG', counts.unmatched, 'unmatched']
    ];
    document.getElementById('stat-row').innerHTML = stats.map(function(s) {
      return '<div class="stat-card" onclick="statClick(&quot;'+s[2]+'&quot;)" title="Filter: '+s[0]+'"><div class="lbl">'+s[0]+'</div><div class="val">'+s[1]+'</div></div>';
    }).join('');
    if (!items.length) {
      document.getElementById('wl-content').innerHTML = '<p class="empty">No data yet &mdash; run the scheduler to populate.</p>';
      return;
    }
    var order = {matched:0,ambiguous:1,unmatched:2,in_library:3,already_scheduled:4};
    items.sort(function(a,b){
      var ra = order[a.status] !== undefined ? order[a.status] : 99;
      var rb = order[b.status] !== undefined ? order[b.status] : 99;
      return ra-rb || a.originalTitle.localeCompare(b.originalTitle);
    });
    wlAllItems = items;
    buildListFilterBar(items);
    renderWatchlist();
  }).catch(function(e) {
    document.getElementById('wl-content').innerHTML = '<p class="err-box">'+esc(String(e))+'</p>';
  });
}

function loadUpcoming() {
  fetch('/api/upcoming').then(function(r){return r.json()}).then(function(entries) {
    var el = document.getElementById('up-content');
    if (!entries.length) { el.innerHTML = '<p class="empty">No upcoming recordings scheduled.</p>'; return; }
    var html = '<table><thead><tr><th>Title</th><th>Channel</th><th>Start</th><th>Duration</th><th>Status</th></tr></thead><tbody>';
    entries.forEach(function(e) {
      var dur = (e.startTime && e.endTime)
        ? fmtDuration(new Date(e.endTime).getTime() - new Date(e.startTime).getTime())
        : '&mdash;';
      html += '<tr><td>'+esc(e.title)+'</td>';
      html += '<td>'+(e.channelName ? esc(e.channelName) : esc(e.channelId))+'</td>';
      html += '<td>'+fmtDate(e.startTime)+'</td>';
      html += '<td>'+dur+'</td>';
      html += '<td><span class="badge badge-'+esc(e.status)+'">'+esc(e.status)+'</span></td></tr>';
    });
    html += '</tbody></table>';
    el.innerHTML = html;
  }).catch(function(e) {
    document.getElementById('up-content').innerHTML = '<p class="err-box">'+esc(String(e))+'</p>';
  });
}

function loadHistory() {
  fetch('/api/history').then(function(r){return r.json()}).then(function(runs) {
    var el = document.getElementById('hi-content');
    if (!runs.length) { el.innerHTML = '<p class="empty">No run history yet.</p>'; return; }
    var html = '';
    runs.forEach(function(run) {
      html += '<div class="run-card">';
      var took = (run.startedAt && run.completedAt)
        ? ' &nbsp;&bull;&nbsp; took '+fmtDuration(new Date(run.completedAt).getTime() - new Date(run.startedAt).getTime())
        : '';
      html += '<div class="run-time">'+fmtDate(run.startedAt)+took+(run.dryRun ? ' <span class="badge badge-dryrun">dry run</span>' : '')+'</div>';
      html += '<div class="run-stats">';
      [['Total',run.itemsTotal],['Matched',run.matchesFound],['Scheduled',run.scheduled],
       ['Ambiguous',run.ambiguous],['Unmatched',run.unmatched],['In library',run.itemsInLibrary]
      ].forEach(function(s){ html += '<div class="run-stat">'+s[0]+': <span>'+s[1]+'</span></div>'; });
      html += '</div>';
      if (run.errors && run.errors.length) {
        html += '<div class="run-errors">'+run.errors.map(esc).join('<br>')+'</div>';
      }
      if (run.matches && run.matches.length) {
        html += '<details style="margin-top:.7rem"><summary style="cursor:pointer;font-size:.78rem;color:#8888aa;user-select:none">'+run.matches.length+' matched movie'+(run.matches.length!==1?'s':'')+'</summary>';
        html += '<table style="margin-top:.5rem"><thead><tr><th>Title</th><th>List</th><th>EPG / Channel</th><th>Airtime</th><th>Match</th></tr></thead><tbody>';
        run.matches.forEach(function(m) {
          var yearStr = m.year ? ' <span class="title-year">('+m.year+')</span>' : '';
          var displayTitle = (m.localizedTitle && m.localizedTitle !== m.originalTitle)
            ? esc(m.localizedTitle)+yearStr+'<br><small style="color:#6b6b8a">'+esc(m.originalTitle)+'</small>'
            : esc(m.originalTitle)+yearStr;
          var listCell = m.listLabel
            ? '<span class="badge-list-pill">'+esc(m.listLabel)+'</span>'
            : '<span style="color:#6b6b8a">'+esc(m.source)+'</span>';
          html += '<tr><td>'+displayTitle+'</td>';
          html += '<td>'+listCell+'</td>';
          html += '<td>'+esc(m.epgTitle)+'<br><small style="color:#6b6b8a">'+esc(m.channelName)+'</small></td>';
          html += '<td>'+fmtDate(m.startTime)+'</td>';
          html += '<td><span class="badge badge-'+esc(m.confidence)+'">'+esc(m.confidence)+'</span>'+(m.matchedLanguage ? ' <small style="color:#6b6b8a">'+esc(m.matchedLanguage)+'</small>' : '')+'</td></tr>';
        });
        html += '</tbody></table></details>';
      }
      html += '</div>';
    });
    el.innerHTML = html;
  }).catch(function(e) {
    document.getElementById('hi-content').innerHTML = '<p class="err-box">'+esc(String(e))+'</p>';
  });
}

function loadDebug() {
  fetch('/api/debug/cache').then(function(r){return r.json()}).then(function(data) {
    var html = '<p class="sec">Redis cache</p>';
    html += '<table><thead><tr><th>Cache</th><th>Entries</th><th></th></tr></thead><tbody>';
    (data.caches || []).forEach(function(c) {
      html += '<tr><td><code>'+esc(c.label)+'</code></td><td>'+c.count+'</td>';
      html += '<td><button class="refresh-btn" style="padding:.25rem .7rem;font-size:.75rem" onclick="clearCache(&quot;'+esc(c.name)+'&quot;,this)">Clear</button></td></tr>';
    });
    html += '</tbody></table>';
    document.getElementById('debug-content').innerHTML = html;
  }).catch(function(e) {
    document.getElementById('debug-content').innerHTML = '<p class="err-box">'+esc(String(e))+'</p>';
  });
}

function clearCache(name, btn) {
  btn.disabled = true;
  btn.textContent = '\u2026';
  fetch('/api/debug/cache/'+encodeURIComponent(name)+'/clear', {method:'POST'})
    .then(function(r){return r.json();})
    .then(function(d){
      if (d.error) { btn.disabled = false; btn.textContent = 'Clear'; alert('Clear failed: ' + d.error); return; }
      loadDebug();
    })
    .catch(function(e){ btn.disabled = false; btn.textContent = 'Clear'; alert('Clear failed: ' + String(e)); });
}

function loadScheduledState() {
  fetch('/api/debug/scheduled').then(function(r){return r.json()}).then(function(data) {
    var el = document.getElementById('debug-scheduled');
    var entries = data.entries || [];
    if (!entries.length) { el.innerHTML = '<p class="empty">No scheduled state entries.</p>'; return; }
    var html = '<table><thead><tr><th>Title</th><th>IMDb ID</th><th>Expires in</th></tr></thead><tbody>';
    entries.forEach(function(e) {
      var days = e.ttlSeconds > 0 ? Math.ceil(e.ttlSeconds / 86400) + 'd' : '&mdash;';
      var titleCell = e.title
        ? esc(e.title)+' <a href="https://www.imdb.com/title/'+esc(e.imdbId)+'/" target="_blank" rel="noopener">&#x2197;</a>'
        : '<span style="color:#6b6b8a">'+esc(e.imdbId)+'</span>';
      html += '<tr><td>'+titleCell+'</td><td><code style="color:#6b6b8a">'+esc(e.imdbId)+'</code></td><td>'+days+'</td></tr>';
    });
    html += '</tbody></table>';
    el.innerHTML = html;
  }).catch(function(e) {
    document.getElementById('debug-scheduled').innerHTML = '<p class="err-box">'+esc(String(e))+'</p>';
  });
}

function lookupCache() {
  var id = document.getElementById('debug-id-input').value.trim();
  if (!id) return;
  var el = document.getElementById('debug-lookup-result');
  el.innerHTML = '<p style="color:#6b6b8a;font-size:.85rem">Loading\u2026</p>';
  fetch('/api/debug/cache/'+encodeURIComponent(id)).then(function(r){return r.json()}).then(function(d) {
    if (d.error) { el.innerHTML = '<p class="err-box">'+esc(d.error)+'</p>'; return; }
    var html = '<table><thead><tr><th>Field</th><th>Value</th></tr></thead><tbody>';
    html += '<tr><td>IMDb ID</td><td>'+esc(d.imdbId)+'</td></tr>';
    html += '<tr><td>TMDB ID</td><td>'+(d.tmdbId || '<span style="color:#6b6b8a">not cached</span>')+'</td></tr>';
    if (d.titles) {
      Object.keys(d.titles).sort().forEach(function(lang) {
        html += '<tr><td><code>'+esc(lang)+'</code></td><td>'+esc(d.titles[lang])+'</td></tr>';
      });
    } else {
      html += '<tr><td>Titles</td><td><span style="color:#6b6b8a">not cached</span></td></tr>';
    }
    html += '</tbody></table>';
    el.innerHTML = html;
  }).catch(function(e) {
    el.innerHTML = '<p class="err-box">'+esc(String(e))+'</p>';
  });
}

function loadSources() {
  fetch('/api/sources').then(function(r){return r.json()}).then(function(data) {
    var sources = data.sources || [];
    var el = document.getElementById('src-auto-status');
    var userIds = sources.filter(function(s){ return s.type === 'imdb_auto'; }).map(function(s){ return s.userId; });
    var select = document.getElementById('imdb-session-user');
    var selected = select.value;
    select.innerHTML = userIds.map(function(id){ return '<option>'+esc(id)+'</option>'; }).join('');
    if (userIds.indexOf(selected) >= 0) select.value = selected;
    select.style.display = userIds.length > 1 ? '' : 'none';
    document.getElementById('imdb-session').style.display = userIds.length ? '' : 'none';
    if (!sources.length) {
      el.innerHTML = '<p class="sec">Sources</p><p style="color:#6b6b8a;font-size:.85rem;padding:.4rem 0">No sources configured.</p>';
      return;
    }
    var html = '<p class="sec">Sources</p>';
    sources.forEach(function(s) {
      html += '<div class="src-card">';
      html += '<div class="src-info">';
      if (s.type === 'imdb_auto') {
        var icon = s.lastFetchStatus === 'ok'    ? '<span class="src-ok">&#10003;</span>'
                 : s.lastFetchStatus === 'error' ? '<span class="src-err">&#10007;</span>'
                 :                                 '<span class="src-never">&mdash;</span>';
        var when = s.lastFetchAt ? new Date(s.lastFetchAt).toLocaleString() : 'Never fetched';
        var count = s.lastFetchStatus === 'ok' ? ' &mdash; ' + s.lastFetchCount + ' items' : '';
        var errLine = s.lastFetchStatus === 'error' && s.lastError
          ? '<div style="color:#f87171;font-size:.76rem;margin-top:.3rem">'+esc(s.lastError)+'</div>' : '';
        html += '<div class="src-title">IMDb auto &mdash; '+esc(s.userId)+'</div>';
        html += '<div class="src-meta">'+esc(s.lists.join(', '))+'</div>';
        html += '<div class="src-meta">'+icon+' '+esc(when)+count+'</div>';
        html += errLine;
        html += '</div>';
        html += '<button class="refresh-btn" id="refresh-btn-'+esc(s.userId)+'" data-user-id="'+esc(s.userId)+'" onclick="refreshImdbSource(this.dataset.userId)">Refresh</button>';
      } else if (s.type === 'trakt') {
        html += '<div class="src-title">Trakt</div>';
        html += '<div class="src-meta">'+esc(s.username)+'</div>';
        html += '</div>';
      } else if (s.type === 'imdb_csv') {
        html += '<div class="src-title">IMDb CSV</div>';
        html += '<div class="src-meta">'+esc(s.path)+(s.minRating ? ' &mdash; min rating: '+s.minRating : '')+'</div>';
        html += '</div>';
      } else if (s.type === 'imdb_public_lists') {
        html += '<div class="src-title">IMDb public lists</div>';
        html += '<div class="src-meta">'+s.lists.map(function(l){ return '<a href="'+esc(l)+'" target="_blank" rel="noopener">'+esc(l)+'</a>'; }).join('<br>')+'</div>';
        html += '</div>';
      } else if (s.type === 'tmdb_lists') {
        html += '<div class="src-title">TMDB lists</div>';
        html += '<div class="src-meta">'+esc(s.lists.join(', '))+(s.pages > 1 ? ' &mdash; '+s.pages+' pages' : '')+'</div>';
        html += '</div>';
      } else {
        html += '<div class="src-title">'+esc(s.type)+'</div></div>';
      }
      html += '</div>';
    });
    el.innerHTML = html;
  }).catch(function(e){
    document.getElementById('src-auto-status').innerHTML = '<p class="err-box">'+esc(String(e))+'</p>';
  });
}

function refreshImdbSource(userId) {
  var btn = document.getElementById('refresh-btn-' + userId);
  if (btn) { btn.disabled = true; btn.textContent = 'Refreshing\u2026'; }
  fetch('/api/sources/imdb/' + encodeURIComponent(userId) + '/refresh', {method:'POST'})
    .then(function(r){return r.json();})
    .then(function(d){
      if (btn) { btn.disabled = false; btn.textContent = 'Refresh'; }
      if (d.error) { alert('Refresh failed: ' + d.error); }
      loadSources();
    })
    .catch(function(e){
      if (btn) { btn.disabled = false; btn.textContent = 'Refresh'; }
      alert('Refresh failed: ' + String(e));
    });
}

function saveImdbSession() {
  var userId = document.getElementById('imdb-session-user').value;
  var input = document.getElementById('imdb-session-input');
  var btn = document.getElementById('imdb-session-save');
  var out = document.getElementById('imdb-session-result');
  function show(cls, text) { out.className = cls; out.textContent = text; }
  function post(path, body) {
    return fetch('/api/sources/imdb/' + encodeURIComponent(userId) + path, {method:'POST', headers:{'Content-Type':'application/json'}, body:body})
      .then(function(r){return r.json();})
      .then(function(d){ if (d.error) throw new Error(d.error); return d; });
  }
  btn.disabled = true;
  show('src-never', 'Saving…');
  post('/session', JSON.stringify({input: input.value}))
    .then(function(){
      input.value = '';
      show('src-never', 'Saved. Testing against IMDb, this can take a couple of minutes…');
      return post('/refresh');
    })
    .then(function(d){ show('src-ok', 'Working: ' + d.status.lastFetchCount + ' items fetched.'); })
    .catch(function(e){ show('src-err', e.message); })
    .then(function(){ btn.disabled = false; loadSources(); });
}

function refreshAll() {
  loadStatus(); loadWatchlist(); loadUpcoming(); loadHistory(); loadDebug(); loadScheduledState(); loadSources();
}

// Restore active tab from URL hash so a reload keeps the current view
var initTab = location.hash.slice(1);
if (TAB_NAMES.indexOf(initTab) >= 0) showTab(initTab);
window.addEventListener('hashchange', function() {
  var t = location.hash.slice(1);
  if (TAB_NAMES.indexOf(t) >= 0) showTab(t);
});

refreshAll();
setInterval(refreshAll, 5*60*1000);
</script>
</body>
</html>`
}
