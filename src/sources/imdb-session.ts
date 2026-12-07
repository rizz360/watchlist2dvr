import { createHash } from "node:crypto"
import type { Redis } from "ioredis"

// IMDb session cookies can be replaced at runtime from the dashboard. They are
// stored in Redis and take precedence over config.yaml until the configured
// `cookie` value changes, at which point config.yaml wins again.

/** The only cookies worth keeping from a pasted browser request. */
const COOKIE_NAMES = ["at-main", "sess-at-main", "session-id", "session-id-time", "session-token", "ubid-main", "x-main", "aws-waf-token"]

const QUOTED_ARG_RE = /(?:^|\s)(-H|--header|-b|--cookie)\s+\$?(['"])((?:\\[\s\S]|(?!\2)[^\\])*)\2/g

/** Pull the raw cookie string out of a cURL command, a header block, or a bare cookie string. */
function extractCookieString(input: string): string {
  // "Copy as cURL (cmd)" on Windows escapes characters with carets
  const text = input.includes('^"') ? input.replace(/\^([\s\S])/g, "$1") : input

  for (const [, flag, , value] of text.matchAll(QUOTED_ARG_RE)) {
    const isHeader = flag === "-H" || flag === "--header"
    if (isHeader && !/^cookie:/i.test(value)) continue
    return value
      .replace(/^cookie:/i, "")
      .replace(/\\u([0-9a-fA-F]{4})/g, (_m, hex: string) => String.fromCharCode(parseInt(hex, 16)))
      .replace(/\\(["'\\])/g, "$1")
  }

  const header = /^\s*cookie:(.*)$/im.exec(text)
  return header ? header[1] : text
}

export function parseImdbCookies(input: string): Record<string, string> {
  const cookies: Record<string, string> = {}
  for (const pair of extractCookieString(input).split(/[;\r\n]/)) {
    const idx = pair.indexOf("=")
    if (idx < 0) continue
    const name = pair.slice(0, idx).trim()
    const value = pair.slice(idx + 1).trim()
    if (value && COOKIE_NAMES.includes(name)) cookies[name] = value
  }

  if (!cookies["at-main"]) {
    throw new Error(
      `No "at-main" cookie found. Make sure you are signed in to imdb.com, reload the page, ` +
        `then in DevTools → Network right-click the first www.imdb.com request → Copy → Copy as cURL.`,
    )
  }
  return cookies
}

const key = (userId: string) => `imdb:session:${userId}`
const fingerprint = (value: string) => createHash("sha256").update(value).digest("hex")

export async function saveImdbSession(
  redis: Redis,
  userId: string,
  configCookie: string,
  cookies: Record<string, string>,
): Promise<void> {
  await redis.set(key(userId), JSON.stringify({ configHash: fingerprint(configCookie), cookies }))
}

/** Returns the saved session, or null if there is none or config.yaml has been updated since. */
export async function loadImdbSession(
  redis: Redis,
  userId: string,
  configCookie: string,
): Promise<Record<string, string> | null> {
  const raw = await redis.get(key(userId))
  if (!raw) return null
  const saved = JSON.parse(raw) as { configHash: string; cookies: Record<string, string> }
  return saved.configHash === fingerprint(configCookie) ? saved.cookies : null
}
