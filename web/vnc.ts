// Minimal RFB 3.8 client over /ws/vnc (our Rust proxy authenticates against
// x11vnc, so this side only speaks security type None).
//
// Encodings: Raw (0) and CopyRect (1) - enough for the Zynthian UI on a LAN.
// Renders into a <canvas> and sends pointer / wheel / keyboard events.

const KEYSYMS: Record<string, number> = {
  Backspace: 0xff08, Tab: 0xff09, Enter: 0xff0d, Escape: 0xff1b,
  Home: 0xff50, ArrowLeft: 0xff51, ArrowUp: 0xff52, ArrowRight: 0xff53,
  ArrowDown: 0xff54, PageUp: 0xff55, PageDown: 0xff56, End: 0xff57,
  Delete: 0xffff, Insert: 0xff63, F1: 0xffbe, F2: 0xffbf, F3: 0xffc0,
  F4: 0xffc1, F5: 0xffc2, F6: 0xffc3, F7: 0xffc4, F8: 0xffc5,
  F9: 0xffc6, F10: 0xffc7, F11: 0xffc8, F12: 0xffc9,
};

interface PixelFormat {
  bpp: number; depth: number; bigendian: number; truecolour: number;
  rmax: number; gmax: number; bmax: number;
  rshift: number; gshift: number; bshift: number;
}

type VncState = "security" | "init" | "stream";

export class VncView {
  private container: HTMLElement;
  private ws: WebSocket | null = null;
  private canvas!: HTMLCanvasElement;
  private ctx!: CanvasRenderingContext2D;
  private fb = { w: 0, h: 0 };
  private pf: PixelFormat | null = null;
  private img: ImageData | null = null;
  private pending: Uint8Array | null = null;
  private state: VncState | null = null;
  active = false;
  private _keyHandler: ((e: KeyboardEvent) => void) | null = null;

  constructor(container: HTMLElement) {
    this.container = container;
  }

  open() {
    if (this.active) return;
    this.active = true;
    this.container.innerHTML = "";
    this.canvas = document.createElement("canvas");
    this.canvas.className = "vnc-canvas";
    this.container.append(this.canvas);
    this.ctx = this.canvas.getContext("2d")!;
    this._wireInput();

    const proto = location.protocol === "https:" ? "wss:" : "ws:";
    this.ws = new WebSocket(`${proto}//${location.host}/ws/vnc`);
    this.ws.binaryType = "arraybuffer";
    this.ws.onclose = () => { this.active = false; };
    this.ws.onmessage = (ev) => {
      if (typeof ev.data === "string") return;
      const chunk = new Uint8Array(ev.data);
      this.pending = this.pending ? concat(this.pending, chunk) : chunk;
      this._pump();
    };
  }

  close() {
    this.active = false;
    if (this.ws) { try { this.ws.close(); } catch {} this.ws = null; }
    this.container.innerHTML = "";
  }

  _send(bytes: Uint8Array): void {
    if (this.ws && this.ws.readyState === 1) this.ws.send(bytes);
  }

  // --- protocol state machine (handshake, then message stream) -----------
  _pump(): void {
    while (this.pending) {
      if (this.state !== "stream") {
        if (!this._handshake()) return;
        continue;
      }
      const b = this.pending;
      if (b.length < 1) return;
      const type = b[0];
      if (type === 0) {            // FramebufferUpdate
        if (b.length < 4) return;
        const nrects = (b[2] << 8) | b[3];
        let off = 4;
        for (let i = 0; i < nrects; i++) {
          if (b.length < off + 12) return;
          const x = (b[off] << 8) | b[off + 1];
          const y = (b[off + 2] << 8) | b[off + 3];
          const w = (b[off + 4] << 8) | b[off + 5];
          const h = (b[off + 6] << 8) | b[off + 7];
          const enc = (b[off + 8] << 24) | (b[off + 9] << 16) | (b[off + 10] << 8) | b[off + 11];
          off += 12;
          if (enc === 0) {           // Raw
            const bytes = w * h * 4;
            if (b.length < off + bytes) return;
            this._blitRaw(x, y, w, h, b.subarray(off, off + bytes));
            off += bytes;
          } else if (enc === 1) {    // CopyRect
            if (b.length < off + 4) return;
            const sx = (b[off] << 8) | b[off + 1];
            const sy = (b[off + 2] << 8) | b[off + 3];
            off += 4;
            this.ctx.drawImage(this.canvas, sx, sy, w, h, x, y, w, h);
            this.img = null;         // invalidate readback cache
          } else {
            console.warn("vnc: unexpected encoding", enc);
            this.pending = null;
            return;
          }
        }
        this.pending = b.subarray(off);
        this._requestUpdate(true);
      } else if (type === 1) {      // SetColourMapEntries
        if (b.length < 6) return;
        const n = (b[4] << 8) | b[5];
        const need = 6 + n * 6;
        if (b.length < need) return;
        this.pending = b.subarray(need);
      } else if (type === 2) {      // Bell
        this.pending = b.subarray(1);
      } else if (type === 3) {      // ServerCutText
        if (b.length < 8) return;
        const len = (b[4] << 24) | (b[5] << 16) | (b[6] << 8) | b[7];
        if (b.length < 8 + len) return;
        this.pending = b.subarray(8 + len);
      } else {
        console.warn("vnc: unknown server message", type);
        this.pending = null;
        return;
      }
    }
  }

  _handshake(): boolean {
    const b = this.pending!;
    if (!this.state) {
      if (b.length < 12) return false;
      const ver = new TextDecoder().decode(b.subarray(0, 12));
      if (!ver.startsWith("RFB ")) { console.warn("vnc: bad version", ver); return false; }
      this.pending = b.subarray(12);
      this._send(new TextEncoder().encode("RFB 003.008\n"));
      this.state = "security";
      return true;
    }
    if (this.state === "security") {
      if (b.length < 2) return false;
      const n = b[0];
      const types = Array.from(b.subarray(1, 1 + n));
      if (!types.includes(1)) { console.warn("vnc: no None auth", types); return false; }
      this.pending = b.subarray(1 + n);
      this._send(new Uint8Array([1]));        // choose None
      this._send(new Uint8Array([1]));        // ClientInit: shared
      this.state = "init";
      return true;
    }
    if (this.state === "init") {
      if (b.length < 24) return false;
      const w = (b[0] << 8) | b[1];
      const h = (b[2] << 8) | b[3];
      const pf: PixelFormat = {
        bpp: b[4], depth: b[5], bigendian: b[6], truecolour: b[7],
        rmax: (b[8] << 8) | b[9], gmax: (b[10] << 8) | b[11], bmax: (b[12] << 8) | b[13],
        rshift: b[14], gshift: b[15], bshift: b[16],
      };
      const nameLen = (b[20] << 24) | (b[21] << 16) | (b[22] << 8) | b[23];
      if (b.length < 24 + nameLen) return false;
      this.pending = b.subarray(24 + nameLen);
      this.pf = pf;
      this.fb = { w, h };
      this.canvas.width = w;
      this.canvas.height = h;
      this.img = this.ctx.createImageData(w, h);
      // pixel format known => switch to stream state, then announce encodings
      this.state = "stream";
      const enc = new Uint8Array(1 + 1 + 2 + 8);
      enc[0] = 2;                               // SetEncodings
      enc[1] = 0;
      enc[3] = 2;                               // 2 encodings
      // Raw (0), CopyRect (1) — big-endian int32 each
      enc[4] = 0; enc[5] = 0; enc[6] = 0; enc[7] = 0;
      enc[8] = 0; enc[9] = 0; enc[10] = 0; enc[11] = 1;
      this._send(enc);
      this._requestUpdate(false);
      return true;
    }
    return false;
  }

  _requestUpdate(incremental: boolean): void {
    const b = new Uint8Array(10);
    b[0] = 3;                                   // FramebufferUpdateRequest
    b[1] = incremental ? 1 : 0;
    b[2] = 0; b[3] = 0; b[4] = 0; b[5] = 0;
    b[6] = (this.fb.w >> 8) & 0xff; b[7] = this.fb.w & 0xff;
    b[8] = (this.fb.h >> 8) & 0xff; b[9] = this.fb.h & 0xff;
    this._send(b);
  }

  _blitRaw(x: number, y: number, w: number, h: number, data: Uint8Array): void {
    const fw = this.fb.w;
    const pf = this.pf!;
    const out = this.img!.data;
    const rshift = pf.rshift, gshift = pf.gshift, bshift = pf.bshift;
    const rmax = pf.rmax || 255, gmax = pf.gmax || 255, bmax = pf.bmax || 255;
    for (let row = 0; row < h; row++) {
      let src = row * w * 4;
      let dst = ((y + row) * fw + x) * 4;
      for (let col = 0; col < w; col++, src += 4, dst += 4) {
        // 32bpp little-endian: B,G,R,X in memory
        const px = data[src] | (data[src + 1] << 8) | (data[src + 2] << 16) | (data[src + 3] << 24);
        out[dst] = ((px >> rshift) & rmax) * 255 / rmax;
        out[dst + 1] = ((px >> gshift) & gmax) * 255 / gmax;
        out[dst + 2] = ((px >> bshift) & bmax) * 255 / bmax;
        out[dst + 3] = 255;
      }
    }
    this.ctx.putImageData(this.img!, 0, 0, x, y, w, h);
  }

  // --- input -------------------------------------------------------------
  _wireInput(): void {
    const c = this.canvas;
    const pos = (e: PointerEvent | WheelEvent) => {
      const r = c.getBoundingClientRect();
      const x = Math.max(0, Math.min(this.fb.w - 1, Math.round((e.clientX - r.left) * this.fb.w / r.width)));
      const y = Math.max(0, Math.min(this.fb.h - 1, Math.round((e.clientY - r.top) * this.fb.h / r.height)));
      return { x, y };
    };
    let mask = 0;
    const sendPointer = (x: number, y: number): void => {
      const b = new Uint8Array(6);
      b[0] = 5; b[1] = mask;
      b[2] = (x >> 8) & 0xff; b[3] = x & 0xff;
      b[4] = (y >> 8) & 0xff; b[5] = y & 0xff;
      this._send(b);
    };
    const bmask = (e: PointerEvent): number => (e.button === 0 ? 1 : e.button === 1 ? 2 : e.button === 2 ? 4 : 0);

    c.addEventListener("pointerdown", (e: PointerEvent) => {
      c.setPointerCapture(e.pointerId);
      const { x, y } = pos(e);
      mask = bmask(e);
      sendPointer(x, y);
      e.preventDefault();
    });
    c.addEventListener("pointermove", (e: PointerEvent) => {
      if (!this.active) return;
      const { x, y } = pos(e);
      sendPointer(x, y);
    });
    const up = (e: PointerEvent): void => {
      const { x, y } = pos(e);
      mask = 0;
      sendPointer(x, y);
    };
    c.addEventListener("pointerup", up);
    c.addEventListener("pointercancel", up);
    c.addEventListener("contextmenu", (e) => e.preventDefault());
    c.addEventListener("wheel", (e: WheelEvent) => {
      const { x, y } = pos(e);
      mask = e.deltaY < 0 ? 8 : 16;
      sendPointer(x, y);
      mask = 0;
      e.preventDefault();
    }, { passive: false });

    // keyboard: only while the pane has focus/hover - we attach to document
    // and forward when the VNC pane is open and the user is not typing in a
    // form control.
    this._keyHandler = (e: KeyboardEvent) => {
      if (!this.active) return;
      const t = e.target;
      if (t instanceof Element && t.matches("input, textarea")) return;
      const sym = KEYSYMS[e.key] ?? (e.key.length === 1 ? e.key.charCodeAt(0) : 0);
      if (!sym) return;
      const b = new Uint8Array(8);
      b[0] = 4;
      b[1] = e.type === "keydown" ? 1 : 0;
      b[4] = (sym >>> 24) & 0xff;
      b[5] = (sym >>> 16) & 0xff;
      b[6] = (sym >>> 8) & 0xff;
      b[7] = sym & 0xff;
      this._send(b);
      e.preventDefault();
    };
    if (this._keyHandler) {
      document.addEventListener("keydown", this._keyHandler);
      document.addEventListener("keyup", this._keyHandler);
    }
  }

  destroy(): void {
    if (this._keyHandler) {
      document.removeEventListener("keydown", this._keyHandler);
      document.removeEventListener("keyup", this._keyHandler);
    }
    this.close();
  }
}

function concat(a: Uint8Array, b: Uint8Array): Uint8Array {
  const out = new Uint8Array(a.length + b.length);
  out.set(a, 0);
  out.set(b, a.length);
  return out;
}
