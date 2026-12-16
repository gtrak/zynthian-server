import { describe, expect, test } from "bun:test"
import {
  decodeRawRect,
  decodeVnc,
  framebufferUpdateRequest,
  initialVncState,
  keyEvent,
  keysymFor,
  pointerEvent,
  setEncodingsRawCopyRect,
  type VncEvent,
  type VncPixelFormat,
} from "../core/vnc.js"

const utf8 = (s: string): Uint8Array => new TextEncoder().encode(s)
const bytes = (...xs: number[]): Uint8Array => new Uint8Array(xs)
const concat = (...parts: Uint8Array[]): Uint8Array => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0))
  let off = 0
  for (const p of parts) {
    out.set(p, off)
    off += p.length
  }
  return out
}
const be16 = (n: number): Uint8Array => bytes((n >> 8) & 0xff, n & 0xff)
const be32 = (n: number): Uint8Array => bytes((n >>> 24) & 0xff, (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff)

const pf: VncPixelFormat = {
  bpp: 32,
  depth: 24,
  bigEndian: false,
  trueColour: true,
  rmax: 255,
  gmax: 255,
  bmax: 255,
  rshift: 16,
  gshift: 8,
  bshift: 0,
}

const pixel = (r: number, g: number, b: number): Uint8Array => bytes(b, g, r, 0)

// Small helper: run bytes through the decoder and collect all emitted events.
const feed = (chunks: ReadonlyArray<Uint8Array>) => {
  let state = initialVncState()
  const events: VncEvent[] = []
  for (const chunk of chunks) {
    const result = decodeVnc(state, chunk)
    state = result.state
    events.push(...result.events)
  }
  return { state, events }
}

const versionChunk = utf8("RFB 003.008\n")
const securityChunk = bytes(1, 1)
const initChunk = concat(
  be16(320),
  be16(200),
  bytes(32, 24, 0, 1),
  be16(255),
  be16(255),
  be16(255),
  bytes(16, 8, 0, 0, 0, 0),
  be32(4),
  utf8("test"),
)

describe("VNC pure protocol", () => {
  test("handshake works byte-by-byte and emits client responses", () => {
    const all = concat(versionChunk, securityChunk, initChunk)
    const oneByOne = Array.from(all, (b) => bytes(b))
    const { state, events } = feed(oneByOne)
    expect(state.phase).toBe("stream")
    const sends = events.filter((e) => e._tag === "Send").map((e) => new TextDecoder().decode(e.bytes))
    expect(sends).toContain("RFB 003.008\n")
    expect(events.some((e) => e._tag === "Framebuffer")).toBe(true)
    expect(events.filter((e) => e._tag === "Send").map((e) => Array.from(e.bytes))).toEqual([
      Array.from(utf8("RFB 003.008\n")),
      [1],
      [1],
      Array.from(setEncodingsRawCopyRect()),
      Array.from(framebufferUpdateRequest(320, 200, false)),
    ])
  })

  test("handshake chunks can carry multiple stages", () => {
    const { state } = feed([concat(versionChunk, securityChunk, initChunk)])
    expect(state.phase).toBe("stream")
  })

  test("stream raw and copyrect rects decode with incremental update request", () => {
    const header = concat(versionChunk, securityChunk, initChunk)
    const rawData = concat(pixel(255, 0, 0), pixel(0, 255, 0), pixel(0, 0, 255), pixel(255, 255, 255))
    const update = concat(
      bytes(0, 0),
      be16(2),
      // Raw 2x2 at (4,5)
      be16(4), be16(5), be16(2), be16(2), bytes(0, 0, 0, 0),
      rawData,
      // CopyRect 1x1 from (0,0) to (10,10)
      be16(10), be16(10), be16(1), be16(1), bytes(0, 0, 0, 1),
      be16(0), be16(0),
    )
    const { state, events } = feed([header, update])
    expect(state.phase).toBe("stream")
    const raw = events.find((e) => e._tag === "RawRect")
    expect(raw).toMatchObject({ _tag: "RawRect", x: 4, y: 5, width: 2, height: 2 })
    if (raw?._tag === "RawRect") {
      expect(Array.from(raw.rgba.slice(0, 4))).toEqual([255, 0, 0, 255])
      expect(Array.from(raw.rgba.slice(4, 8))).toEqual([0, 255, 0, 255])
      expect(Array.from(raw.rgba.slice(8, 12))).toEqual([0, 0, 255, 255])
    }
    expect(events.find((e) => e._tag === "CopyRect")).toMatchObject({ x: 10, y: 10, width: 1, height: 1, srcX: 0, srcY: 0 })
    const requests = events.filter((e) => e._tag === "Send").map((e) => Array.from(e.bytes))
    expect(requests[requests.length - 1]).toEqual(Array.from(framebufferUpdateRequest(320, 200, true)))
  })

  test("split framebuffer update emits nothing until complete and handles other messages", () => {
    const header = concat(versionChunk, securityChunk, initChunk)
    const update = concat(
      bytes(0, 0), be16(1),
      be16(0), be16(0), be16(1), be16(1), bytes(0, 0, 0, 0),
      pixel(10, 20, 30),
    )
    const part1 = concat(header, update.slice(0, update.length - 2))
    const r1 = feed([part1])
    expect(r1.events.some((e) => e._tag === "RawRect")).toBe(false)
    const r2 = decodeVnc(r1.state, update.slice(update.length - 2))
    expect(r2.events.some((e) => e._tag === "RawRect")).toBe(true)

    const misc = concat(
      bytes(1), be16(0), be16(1), bytes(0), be16(0), be16(0), bytes(1, 2, 3, 4, 5, 6),
      bytes(2),
      bytes(3, 0, 0, 0), be32(3), utf8("abc"),
    )
    const r3 = decodeVnc(r2.state, misc)
    expect(r3.state.phase).toBe("stream")
    expect(r3.events).toEqual([])
  })

  test("errors are reported as failed states", () => {
    const badVersion = feed([utf8("NOPE 003.008")])
    expect(badVersion.state.phase).toBe("failed")
    const noNone = feed([versionChunk, bytes(1, 2)])
    expect(noNone.state).toMatchObject({ phase: "failed" })
    const header = concat(versionChunk, securityChunk, initChunk)
    const badEnc = feed([header, concat(bytes(0, 0), be16(1), be16(0), be16(0), be16(1), be16(1), bytes(0, 0, 0, 9))])
    expect(badEnc.state.phase).toBe("failed")
    const unknown = feed([header, bytes(99)])
    expect(unknown.state.phase).toBe("failed")
  })

  test("pixel conversion respects shifts and max values, plus input helpers", () => {
    const rgba = decodeRawRect(concat(bytes(200, 100, 50, 0)), 1, 1, { ...pf, rshift: 0, gshift: 8, bshift: 16, rmax: 255, gmax: 127, bmax: 255 })
    expect(Array.from(rgba)).toEqual([200, 200, 50, 255])
    expect(Array.from(pointerEvent(5, 258, 513))).toEqual([5, 5, 1, 2, 2, 1])
    expect(Array.from(keyEvent(true, 0x61))).toEqual([4, 1, 0, 0, 0, 0, 0, 0x61])
    expect(keysymFor("Enter")).toBe(0xff0d)
    expect(keysymFor("a")).toBe(97)
    expect(keysymFor("F13")).toBe(0)
    expect(Array.from(framebufferUpdateRequest(1, 2, true))).toEqual([3, 1, 0, 0, 0, 0, 0, 1, 0, 2])
  })
})
