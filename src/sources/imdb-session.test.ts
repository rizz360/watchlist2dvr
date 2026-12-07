import { describe, it, expect } from "vitest"
import { parseImdbCookies } from "./imdb-session.js"

const expected = { "at-main": "Atza|abc", "session-id": "1-2-3" }

describe("parseImdbCookies", () => {
  it("reads Chrome's bash cURL (-b) and drops unrelated cookies", () => {
    const input = `curl 'https://www.imdb.com/' \\\n  -H 'accept: text/html' \\\n  -b 'at-main=Atza|abc; session-id=1-2-3; tracking=zzz'`
    expect(parseImdbCookies(input)).toEqual(expected)
  })

  it("reads a Cookie header from cURL", () => {
    const input = `curl 'https://www.imdb.com/' -H 'Cookie: at-main=Atza|abc; session-id=1-2-3'`
    expect(parseImdbCookies(input)).toEqual(expected)
  })

  it("decodes bash $'...' quoting", () => {
    const input = `curl 'https://www.imdb.com/' -b $'at-main=Atza|abc\\u0021; session-id=1-2-3'`
    expect(parseImdbCookies(input)["at-main"]).toBe("Atza|abc!")
  })

  it("reads Windows cmd cURL", () => {
    const input = `curl ^"https://www.imdb.com/^" ^\r\n  -b ^"at-main=Atza^|abc; session-id=1-2-3^"`
    expect(parseImdbCookies(input)).toEqual(expected)
  })

  it("reads a bare cookie string or header block", () => {
    expect(parseImdbCookies("at-main=Atza|abc; session-id=1-2-3")).toEqual(expected)
    expect(parseImdbCookies("accept: */*\ncookie: at-main=Atza|abc; session-id=1-2-3")).toEqual(expected)
  })

  it("rejects input without at-main", () => {
    expect(() => parseImdbCookies("session-id=1-2-3")).toThrow(/at-main/)
  })
})
