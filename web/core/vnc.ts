// Pure RFB 3.8 protocol core (security type None only; Raw + CopyRect).
// The browser mount owns the WebSocket, canvas and input listeners; this module
// turns bytes into events and new states, with no DOM or Effect dependency.

export interface VncPixelFormat {
  readonly bpp: number
  readonly depth: number
  readonly bigEndian: boolean
  readonly trueColour: boolean
  readonly rmax: number
  readonly gmax: number
  readonly bmax: number
  readonly rshift: number
  readonly gshift: number
  readonly bshift: number
}

export interface VncFrameBuffer {
  readonly width: number
  readonly height: number
  readonly format: VncPixelFormat
}

export type VncDecoderState =
  | { readonly phase: "version"; readonly buffer: Uint8Array }
  | { readonly phase: "security"; readonly buffer: Uint8Array }
  | { readonly phase: "init"; readonly buffer: Uint8Array }
  | { readonly phase: "stream"; readonly buffer: Uint8Array; readonly fb: VncFrameBuffer }
  | { readonly phase: "failed"; readonly error: string }

export type VncEvent =
  | { readonly _tag: "Send"; readonly bytes: Uint8Array }
  | { readonly _tag: "Framebuffer"; readonly fb: VncFrameBuffer }
  | {
      readonly _tag: "RawRect"
      readonly x: number
      readonly y: number
      readonly width: number
      readonly height: number
      readonly rgba: Uint8Array
    }
  | {
      readonly _tag: "CopyRect"
      readonly x: number
      readonly y: number
      readonly width: number
      readonly height: number
      readonly srcX: number
      readonly srcY: number
    }

export interface VncDecodeResult {
  readonly state: VncDecoderState
  readonly events: ReadonlyArray<VncEvent>
}

export const initialVncState = (): VncDecoderState => ({ phase: "version", buffer: new Uint8Array(0) })

export const concatBytes = (a: Uint8Array, b: Uint8Array): Uint8Array => {
  if (a.length === 0) return b.slice()
  if (b.length === 0) return a.slice()
  const out = new Uint8Array(a.length + b.length)
  out.set(a, 0)
  out.set(b, a.length)
  return out
}

const need = (b: Uint8Array, n: number): boolean => b.length >= n

export const framebufferUpdateRequest = (width: number, height: number, incremental: boolean): Uint8Array => {
  const b = new Uint8Array(10)
  b[0] = 3 // FramebufferUpdateRequest
  b[1] = incremental ? 1 : 0
  b[6] = (width >> 8) & 0xff
  b[7] = width & 0xff
  b[8] = (height >> 8) & 0xff
  b[9] = height & 0xff
  return b
}

export const setEncodingsRawCopyRect = (): Uint8Array => {
  const enc = new Uint8Array(12)
  enc[0] = 2 // SetEncodings
  enc[1] = 0
  enc[3] = 2 // two encodings
  // Raw (0), CopyRect (1) — big-endian int32 each
  enc[7] = 0
  enc[11] = 1
  return enc
}

export const pointerEvent = (mask: number, x: number, y: number): Uint8Array => {
  const b = new Uint8Array(6)
  b[0] = 5
  b[1] = mask & 0xff
  b[2] = (x >> 8) & 0xff
  b[3] = x & 0xff
  b[4] = (y >> 8) & 0xff
  b[5] = y & 0xff
  return b
}

export const keyEvent = (down: boolean, keysym: number): Uint8Array => {
  const b = new Uint8Array(8)
  b[0] = 4
  b[1] = down ? 1 : 0
  b[4] = (keysym >>> 24) & 0xff
  b[5] = (keysym >>> 16) & 0xff
  b[6] = (keysym >>> 8) & 0xff
  b[7] = keysym & 0xff
  return b
}

export const VNC_KEYSYMS: Readonly<Record<string, number>> = {
  Backspace: 0xff08,
  Tab: 0xff09,
  Enter: 0xff0d,
  Escape: 0xff1b,
  Home: 0xff50,
  ArrowLeft: 0xff51,
  ArrowUp: 0xff52,
  ArrowRight: 0xff53,
  ArrowDown: 0xff54,
  PageUp: 0xff55,
  PageDown: 0xff56,
  End: 0xff57,
  Delete: 0xffff,
  Insert: 0xff63,
  F1: 0xffbe,
  F2: 0xffbf,
  F3: 0xffc0,
  F4: 0xffc1,
  F5: 0xffc2,
  F6: 0xffc3,
  F7: 0xffc4,
  F8: 0xffc5,
  F9: 0xffc6,
  F10: 0xffc7,
  F11: 0xffc8,
  F12: 0xffc9,
}

export const keysymFor = (key: string): number => {
  const special = VNC_KEYSYMS[key]
  if (special !== undefined) return special
  return key.length === 1 ? key.charCodeAt(0) : 0
}

/** Convert one Raw rectangle (32bpp little-endian BGRX) into RGBA pixels. */
export const decodeRawRect = (
  data: Uint8Array,
  width: number,
  height: number,
  pf: VncPixelFormat,
): Uint8Array => {
  const out = new Uint8Array(width * height * 4)
  const rmax = pf.rmax || 255
  const gmax = pf.gmax || 255
  const bmax = pf.bmax || 255
  const rshift = pf.rshift
  const gshift = pf.gshift
  const bshift = pf.bshift
  let src = 0
  for (let i = 0; i < width * height; i++, src += 4) {
    // 32bpp little-endian: B,G,R,X in memory
    const px =
      (data[src] ?? 0) |
      ((data[src + 1] ?? 0) << 8) |
      ((data[src + 2] ?? 0) << 16) |
      ((data[src + 3] ?? 0) << 24)
    out[i * 4] = (((px >> rshift) & rmax) * 255) / rmax
    out[i * 4 + 1] = (((px >> gshift) & gmax) * 255) / gmax
    out[i * 4 + 2] = (((px >> bshift) & bmax) * 255) / bmax
    out[i * 4 + 3] = 255
  }
  return out
}

const failed = (error: string, events: VncEvent[]): VncDecodeResult => ({
  state: { phase: "failed", error },
  events,
})

export const decodeVnc = (state: VncDecoderState, chunk: Uint8Array): VncDecodeResult => {
  if (state.phase === "failed") return { state, events: [] }
  const events: VncEvent[] = []
  let phase: VncDecoderState["phase"] = state.phase
  let buffer = concatBytes(state.buffer, chunk)
  let fb: VncFrameBuffer | null = state.phase === "stream" ? state.fb : null

  for (;;) {
    if (phase === "version") {
      if (!need(buffer, 12)) return { state: { phase: "version", buffer }, events }
      const ver = new TextDecoder().decode(buffer.subarray(0, 12))
      if (!ver.startsWith("RFB ")) return failed(`vnc: bad version ${JSON.stringify(ver)}`, events)
      buffer = buffer.slice(12)
      events.push({ _tag: "Send", bytes: new TextEncoder().encode("RFB 003.008\n") })
      phase = "security"
      continue
    }
    if (phase === "security") {
      if (!need(buffer, 2)) return { state: { phase: "security", buffer }, events }
      const n = buffer[0] ?? 0
      if (!need(buffer, 1 + n)) return { state: { phase: "security", buffer }, events }
      const types = Array.from(buffer.subarray(1, 1 + n))
      if (!types.includes(1)) return failed(`vnc: no None auth (${types.join(",")})`, events)
      buffer = buffer.slice(1 + n)
      events.push({ _tag: "Send", bytes: new Uint8Array([1]) })
      events.push({ _tag: "Send", bytes: new Uint8Array([1]) })
      phase = "init"
      continue
    }
    if (phase === "init") {
      if (!need(buffer, 24)) return { state: { phase: "init", buffer }, events }
      const width = ((buffer[0] ?? 0) << 8) | (buffer[1] ?? 0)
      const height = ((buffer[2] ?? 0) << 8) | (buffer[3] ?? 0)
      const pf: VncPixelFormat = {
        bpp: buffer[4] ?? 32,
        depth: buffer[5] ?? 24,
        bigEndian: (buffer[6] ?? 0) !== 0,
        trueColour: (buffer[7] ?? 0) !== 0,
        rmax: ((buffer[8] ?? 0) << 8) | (buffer[9] ?? 0),
        gmax: ((buffer[10] ?? 0) << 8) | (buffer[11] ?? 0),
        bmax: ((buffer[12] ?? 0) << 8) | (buffer[13] ?? 0),
        rshift: buffer[14] ?? 0,
        gshift: buffer[15] ?? 0,
        bshift: buffer[16] ?? 0,
      }
      const nameLen =
        (((buffer[20] ?? 0) << 24) >>> 0) +
        ((buffer[21] ?? 0) << 16) +
        ((buffer[22] ?? 0) << 8) +
        (buffer[23] ?? 0)
      if (!need(buffer, 24 + nameLen)) return { state: { phase: "init", buffer }, events }
      buffer = buffer.slice(24 + nameLen)
      fb = { width, height, format: pf }
      events.push({ _tag: "Framebuffer", fb })
      events.push({ _tag: "Send", bytes: setEncodingsRawCopyRect() })
      events.push({ _tag: "Send", bytes: framebufferUpdateRequest(width, height, false) })
      phase = "stream"
      continue
    }
    if (phase !== "stream" || fb === null) return failed("vnc: invalid decoder state", events)

    // Stream phase: consume as many complete messages as are buffered.
    while (buffer.length > 0) {
      const type = buffer[0] ?? 0
      if (type === 0) {
        if (!need(buffer, 4)) break
        const nrects = ((buffer[2] ?? 0) << 8) | (buffer[3] ?? 0)
        let off = 4
        let incomplete = false
        const frameEvents: VncEvent[] = []
        for (let i = 0; i < nrects; i++) {
          if (!need(buffer, off + 12)) { incomplete = true; break }
          const x = ((buffer[off] ?? 0) << 8) | (buffer[off + 1] ?? 0)
          const y = ((buffer[off + 2] ?? 0) << 8) | (buffer[off + 3] ?? 0)
          const w = ((buffer[off + 4] ?? 0) << 8) | (buffer[off + 5] ?? 0)
          const h = ((buffer[off + 6] ?? 0) << 8) | (buffer[off + 7] ?? 0)
          const enc =
            ((buffer[off + 8] ?? 0) << 24) |
            ((buffer[off + 9] ?? 0) << 16) |
            ((buffer[off + 10] ?? 0) << 8) |
            (buffer[off + 11] ?? 0)
          off += 12
          if (enc === 0) {
            const bytes = w * h * 4
            if (!need(buffer, off + bytes)) { incomplete = true; break }
            const rgba = decodeRawRect(buffer.subarray(off, off + bytes), w, h, fb.format)
            off += bytes
            frameEvents.push({ _tag: "RawRect", x, y, width: w, height: h, rgba })
          } else if (enc === 1) {
            if (!need(buffer, off + 4)) { incomplete = true; break }
            const sx = ((buffer[off] ?? 0) << 8) | (buffer[off + 1] ?? 0)
            const sy = ((buffer[off + 2] ?? 0) << 8) | (buffer[off + 3] ?? 0)
            off += 4
            frameEvents.push({ _tag: "CopyRect", x, y, width: w, height: h, srcX: sx, srcY: sy })
          } else {
            return failed(`vnc: unexpected encoding ${enc}`, events)
          }
        }
        if (incomplete) break
        buffer = buffer.slice(off)
        events.push(...frameEvents)
        events.push({ _tag: "Send", bytes: framebufferUpdateRequest(fb.width, fb.height, true) })
      } else if (type === 1) {
        if (!need(buffer, 6)) break
        const n = ((buffer[4] ?? 0) << 8) | (buffer[5] ?? 0)
        const needBytes = 6 + n * 6
        if (!need(buffer, needBytes)) break
        buffer = buffer.slice(needBytes)
      } else if (type === 2) {
        buffer = buffer.slice(1)
      } else if (type === 3) {
        if (!need(buffer, 8)) break
        const len =
          ((buffer[4] ?? 0) << 24) |
          ((buffer[5] ?? 0) << 16) |
          ((buffer[6] ?? 0) << 8) |
          (buffer[7] ?? 0)
        if (!need(buffer, 8 + len)) break
        buffer = buffer.slice(8 + len)
      } else {
        return failed(`vnc: unknown server message ${type}`, events)
      }
    }
    if (buffer.length === 0) return { state: { phase: "stream", buffer, fb }, events }
    return { state: { phase: "stream", buffer, fb }, events }
  }
}
