import { normalize } from "./normalizer.js"

// "Franchise: Title", "Franchise - Title", "Franchise | Title"
const SEPARATOR = /:\s+|\s+[-–—|]\s+/g

// A prefix ending in a sequel number ("The Marine 3", "Rocky IV") means the text
// after the separator is that sequel's subtitle, not a standalone film.
// Three-digit brandings such as "James Bond 007" are not sequel numbers.
const SEQUEL_PREFIX = /(?:^|\s)(?:\d{1,2}|[ivx]+)$/

/** True when `epgTitle` is a franchise name, a separator, then the target title. */
export function isFranchiseSuffix(epgTitle: string, normalizedTarget: string): boolean {
  return [...epgTitle.matchAll(SEPARATOR)].some((m) => {
    const prefix = normalize(epgTitle.slice(0, m.index))
    const rest = normalize(epgTitle.slice(m.index + m[0].length))
    return rest === normalizedTarget && !SEQUEL_PREFIX.test(prefix)
  })
}

/** Whole-string similarity from 0 to 1, based on Levenshtein distance. */
export function similarity(a: string, b: string): number {
  const longest = Math.max(a.length, b.length)
  if (longest === 0) return 0

  let previous = Array.from({ length: b.length + 1 }, (_, i) => i)
  for (let i = 1; i <= a.length; i++) {
    const current = [i]
    for (let j = 1; j <= b.length; j++) {
      const substitution = previous[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1)
      current[j] = Math.min(substitution, previous[j] + 1, current[j - 1] + 1)
    }
    previous = current
  }

  return 1 - previous[b.length] / longest
}

/** Sequels differ by a character or two, so their numbers must agree exactly. */
export function sameNumbering(a: string, b: string): boolean {
  const numbers = (s: string) => s.split(" ").filter((w) => /\d|^[ivx]+$/.test(w)).join(" ")
  return numbers(a) === numbers(b)
}
