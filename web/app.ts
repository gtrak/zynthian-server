// zynthian-webui — canvas instrument UI for a headless Zynthian box.
// TypeScript (strict) source; compiled to public/*.js by `ops/build-web.sh`
// (`tsc -p web/tsconfig.json`). State lives in Zynthian; we render its state
// snapshot and send commands through /api/cmd.

import { VncView } from "./vnc.js";
import { Sequencer, SEQ_HINT, type SeqRow } from "./seq.js";
import type { PcmStats } from "./audio-worklet.js";

// ---------------------------------------------------------------------------
// Tiny DOM helpers

type Kid = Node | string | number | null | undefined | false;
interface Attrs {
  [k: string]: unknown;
}

const $ = (sel: string, root: ParentNode = document): HTMLElement =>
  root.querySelector(sel) as HTMLElement;

/** Like $ but nullable (for optional DOM that may not exist in old markup). */
const $opt = (sel: string, root: ParentNode = document): HTMLElement | null =>
  root.querySelector(sel);

/** Compact (phone/small-screen) shell breakpoint; mirrors docs/UX.md. */
const mqCompact = window.matchMedia("(max-width: 899px), (max-width: 1099px) and (max-height: 520px)");
const isCompact = (): boolean => mqCompact.matches;

function flattenKids(xs: readonly unknown[], out: Kid[] = []): Kid[] {
  for (const x of xs) {
    if (Array.isArray(x)) flattenKids(x, out);
    else out.push(x as Kid);
  }
  return out;
}

const h = (tag: string, attrs: Attrs = {}, ...kids: unknown[]): HTMLElement => {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === null || v === undefined || v === false) continue;
    if (k === "class") el.className = String(v);
    else if (k.startsWith("on") && typeof v === "function") el.addEventListener(k.slice(2), v as EventListener);
    else el.setAttribute(k, String(v));
  }
  for (const kid of flattenKids(kids)) {
    if (kid == null || kid === false) continue;
    el.append(kid instanceof Node ? kid : document.createTextNode(String(kid)));
  }
  return el;
};

// ---------------------------------------------------------------------------
// Server data shapes (mirrors /api/state, /api/catalog/*; see ctrldev driver)

export interface MixerState {
  chan?: number;
  level?: number;
  balance?: number;
  mute?: boolean;
  solo?: boolean;
}

export interface Controller {
  symbol: string;
  name?: string;
  value: number;
  min?: number;
  max?: number;
  default?: number;
  toggle?: boolean;
  labels?: string[];
  group?: string;
}

export interface Processor {
  id: number;
  kind: string;
  name: string;
  slot?: number;
  eng_code?: string;
  preset?: string | null;
  bypassed?: boolean;
  controllers?: Controller[];
}

export interface Deck {
  id: number;
  midi_chan?: number | null;
  title?: string | null;
  processors?: Processor[];
  mixer?: MixerState;
}

export interface ZynthDevice {
  zmip: number;
  name?: string;
  uid?: string;
}

export interface ZynthState {
  chains: Deck[];
  devices: ZynthDevice[];
}

export interface BridgeDevice {
  index: number;
  name: string;
}

export interface ApiState {
  devices?: BridgeDevice[];
  zynthian?: ZynthState;
  id?: number;
  [k: string]: unknown;
}

export interface Catalog {
  engines?: EngineInfo[];
  banks?: BankInfo[];
  presets?: PresetInfo[];
}
export interface EngineInfo { code: string; name?: string; cat?: string; type?: string }
export interface BankInfo { index: number; name: string }
export interface PresetInfo { index: number; name: string }

export interface PhysicalDevice {
  name: string;
  zmips: number[];
  uids: (string | undefined)[];
  caps: number[];
}

export type Surface = "keys" | "pads";
export type PadMode = "stepper" | "notes" | "roll";
export type MixFn = "none" | "volume" | "pan" | "sendA" | "sendB" | "stop" | "mute" | "solo" | "arm";
export type MTab = "play" | "sound" | "seq" | "mix" | "more";
export type SoundTab = "presets" | "params" | "fx";

/** Mirror of the Rust Launchpad surface (`GET /api/lp/state`). */
export interface LpLeds { grid: number[]; top: number[]; right: number[] }
export interface LpDeviceState { name: string; capture: number; zmip: number | null; kind: string }
export interface LpDeckState {
  id: number; title: string; chan: number | null;
  level: number; balance: number; mute: boolean; solo: boolean;
}
export interface LpState {
  ok: boolean;
  padMode: PadMode;
  mixFn: MixFn;
  armedDeck: number | null;
  armedChan: number;
  armedTitle: string | null;
  padPage: number;
  rollBase: number;
  octave: number;
  root: number;
  scale: string;
  playing: boolean;
  step: number;
  devices: LpDeviceState[];
  decks: LpDeckState[];
  leds: LpLeds;
  programmer: boolean;
}

const EMPTY_LP: LpState = {
  ok: false, padMode: "stepper", mixFn: "none", armedDeck: null, armedChan: 0,
  armedTitle: null, padPage: 0, rollBase: 48, octave: 48, root: 0,
  scale: "minor pentatonic", playing: false, step: 0, devices: [], decks: [],
  leds: { grid: [], top: [], right: [] }, programmer: false,
};

/** Launchpad X physical layout (docs/reference/Launchpad-X-User-Guide). */
// Top row, left → right: ▲ ▼ ◄ ► | Session | Note | Custom | ● Capture MIDI
const TOP_LABEL = ["▲", "▼", "◄", "►", "Ses", "Note", "Cust", "●"];
const TOP_CAPTION = ["", "", "", "", "Session", "Note", "Custom", "Capture"];
// Right column, q = 0 bottom … 7 top (printed labels top→bottom:
// Volume, Pan, Send A, Send B, Stop Clip, Mute, Solo, Record Arm).
const RIGHT_FN: MixFn[] = ["arm", "solo", "mute", "stop", "sendB", "sendA", "pan", "volume"];
const RIGHT_CAPTION = ["Record Arm", "Solo", "Mute", "Stop Clip", "Send B", "Send A", "Pan", "Volume"];
const RIGHT_LABEL = ["›", "›", "›", "›", "›", "›", "›", "›"];   // hardware prints a chevron + subtext

/** Track colours (mirrors Launchpad Session columns) + palette codes. */
const DECK_COLOURS: { pal: number; hex: string }[] = [
  { pal: 13, hex: "#ffff61" }, // yellow
  { pal: 5, hex: "#ff6161" },  // red
  { pal: 45, hex: "#6161ff" }, // blue
  { pal: 53, hex: "#ff61ff" }, // magenta
  { pal: 37, hex: "#61eeff" }, // cyan
  { pal: 21, hex: "#61ff61" }, // green
  { pal: 9, hex: "#ffb361" },  // orange
  { pal: 49, hex: "#a161ff" }, // purple
];
const deckCol = (i: number): { pal: number; hex: string } =>
  DECK_COLOURS[((i % 8) + 8) % 8]!;
/** Canvas fill per Launchpad palette code (semantic subset we use). */
const PAL_HEX: Record<number, string> = {
  0: "#141a25", 1: "#232b3a", 3: "#ffffff", 5: "#ff6161", 9: "#ffb361",
  13: "#ffff61", 19: "#81b361", 21: "#61ff61", 37: "#61eeff", 45: "#6161ff",
  49: "#a161ff", 53: "#ff61ff",
};
/** Palette → original-Launchpad brightness level (0 off,1 low,2 full,3 amber). */
const PAL_MK1: Record<number, number> = {
  0: 0, 1: 1, 3: 2, 5: 2, 9: 3, 13: 3, 19: 2, 21: 2, 37: 2, 45: 2, 49: 2, 53: 2,
};

// ---------------------------------------------------------------------------
// MIDI link

type TapHandler = (dev: number, bytes: Uint8Array) => void;

class MidiLink {
  ws: WebSocket | null = null;
  open = false;
  onTap: TapHandler | null = null;

  constructor() {
    this.connect();
  }
  connect(): void {
    const proto = location.protocol === "https:" ? "wss:" : "ws:";
    const ws = new WebSocket(`${proto}//${location.host}/ws/midi`);
    this.ws = ws;
    ws.binaryType = "arraybuffer";
    ws.onopen = () => { this.open = true; setStatus("ready", "ok"); };
    ws.onclose = () => {
      this.open = false;
      setStatus("midi lost — reconnecting", "err");
      setTimeout(() => this.connect(), 1000);
    };
    ws.onmessage = (ev: MessageEvent) => {
      if (!(ev.data instanceof ArrayBuffer)) return;
      const b = new Uint8Array(ev.data);
      if (b[0] === 0x10 && this.onTap) this.onTap(b[1], b.slice(2));
    };
  }
  private _send(type: number, bytes: ArrayLike<number>): boolean {
    if (!this.open || !this.ws || this.ws.readyState !== 1) return false;
    const msg = new Uint8Array(1 + bytes.length);
    msg[0] = type;
    msg.set(bytes, 1);
    this.ws.send(msg);
    return true;
  }
  synth(bytes: number[]): boolean { return this._send(0x01, bytes); }
  dev(bytes: number[]): boolean { return this._send(0x02, bytes); }
  panic(): boolean { return this._send(0x03, []); }
}

function setStatus(text: string, cls?: string): void {
  const el = $opt("#status");
  if (el) {
    el.textContent = text;
    el.className = "status " + (cls ?? "");
  }
  const dot = $opt("#m-conn-dot");
  if (dot) {
    dot.classList.toggle("ok", cls === "ok");
    dot.classList.toggle("err", cls === "err");
    dot.title = text;
  }
}

// ---------------------------------------------------------------------------
// Monitor (low-latency audio from the box)

// start (ms) for each mode; "auto" walks down to ~10.5 ms while healthy
type MonitorMode = "auto" | "low" | "balanced" | "safe";
const MONITOR_MODES: Record<string, number> = { auto: 20, low: 20, balanced: 40, safe: 80 };
const DEFAULT_MODE: MonitorMode = "auto";
const MODE_FLOOR: Record<string, number> = { auto: 10.5, low: 13, balanced: 30, safe: 60 };

interface Stats {
  bufferMs: number;
  targetMs: number;
  underruns: number;
  dropped: number;
  peak: number;
}

const EMPTY_STATS: Stats = { bufferMs: 0, targetMs: 0, underruns: 0, dropped: 0, peak: 0 };

class Monitor {
  mode: MonitorMode;
  on = false;
  ctx: AudioContext | null = null;
  node: AudioNode | null = null;
  ws: WebSocket | null = null;
  stats: Stats = { ...EMPTY_STATS };
  onStats: ((s: Stats) => void) | null = null;
  /** Notified whenever the on/off state changes, including failures/drops. */
  onChange: (() => void) | null = null;
  sinkId: string;
  private pcm: ((i16: Int16Array) => void) | null = null;
  private setTarget: ((f: number, floor: number, auto: boolean) => void) | null = null;
  /** Monotonic id; stale async start() continuations must not touch new state. */
  private generation = 0;

  constructor() {
    const saved = localStorage.getItem("monitorMode") as MonitorMode | null;
    this.mode = saved && saved in MONITOR_MODES ? saved : DEFAULT_MODE;
    this.sinkId = localStorage.getItem("monitorSink") ?? "";
  }
  targetFrames(): number { return Math.round(((MONITOR_MODES[this.mode] ?? 20) / 1000) * 48000); }
  floorFrames(): number { return Math.round(((MODE_FLOOR[this.mode] ?? 10.5) / 1000) * 48000); }
  isAuto(): boolean { return this.mode === "auto"; }
  /** browser-side output latency (AudioContext base + output), in ms */
  outLatencyMs(): number {
    if (!this.ctx) return 0;
    // outputLatency is not in older TS DOM libs
    const c = this.ctx as AudioContext & { outputLatency?: number };
    return ((c.baseLatency || 0) + (c.outputLatency || 0)) * 1000;
  }

  async start(): Promise<void> {
    if (this.on) return;
    // Flip intent synchronously, before any await.  A second click (or an
    // impatient double-tap while addModule/resume is pending) must toggle OFF
    // instead of starting a second AudioContext + WebSocket that stop() can
    // never close.
    this.on = true;
    this.stats = { ...EMPTY_STATS };
    const gen = ++this.generation;
    let ctx: AudioContext | null = null;
    try {
      ctx = new AudioContext({ sampleRate: 48000, latencyHint: 0.01 });
      this.ctx = ctx;
      this.onChange?.();
      const current = (): boolean => gen === this.generation && this.ctx === ctx && this.on;

      // AudioWorklet needs a secure context (https or localhost).  On plain
      // HTTP we fall back to a ScriptProcessorNode, which works everywhere and
      // is plenty for a 512-frame jitter buffer.
      if (ctx.audioWorklet) {
        await ctx.audioWorklet.addModule("/audio-worklet.js");
        if (!current()) return;
        const node = new AudioWorkletNode(ctx, "pcm-player", {
          numberOfInputs: 0, numberOfOutputs: 1, outputChannelCount: [2],
          processorOptions: {
            targetFrames: this.targetFrames(),
            floorFrames: this.floorFrames(),
            auto: this.isAuto(),
          },
        });
        node.port.onmessage = (e: MessageEvent<unknown>) => {
          if (this.node !== node || gen !== this.generation) return;
          const d = e.data as { type?: string } & Stats;
          if (d.type === "stats") {
            this.stats = d;
            this.onStats?.(this.stats);
          }
        };
        node.connect(ctx.destination);
        this.pcm = (i16: Int16Array) => {
          if (this.node === node) node.port.postMessage({ type: "pcm", data: i16 }, [i16.buffer]);
        };
        this.setTarget = (f: number, floor: number, auto: boolean) => {
          if (this.node === node) node.port.postMessage({ type: "target", frames: f, floorFrames: floor, auto });
        };
        this.node = node;
      } else {
        const sp = ctx.createScriptProcessor(1024, 0, 2);
        const ring = new PcmRing(ctx.sampleRate, this.targetFrames(), this.floorFrames(), this.isAuto(), (st) => {
          if (this.node !== sp || gen !== this.generation) return;
          this.stats = st;
          this.onStats?.(st);
        });
        sp.onaudioprocess = (e: AudioProcessingEvent) =>
          ring.pull(e.outputBuffer.getChannelData(0), e.outputBuffer.getChannelData(1));
        sp.connect(ctx.destination);
        this.node = sp;
        this.pcm = (i16: Int16Array) => {
          if (this.node === sp) ring.push(i16);
        };
        this.setTarget = (f: number, floor: number, auto: boolean) => {
          if (this.node === sp) ring.setTarget(f, floor, auto);
        };
      }
      await ctx.resume();
      if (!current()) return;
      // Route the monitor to a chosen output device (Chromium supports
      // AudioContext.setSinkId; other browsers just use the default device).
      const sinkable = ctx as AudioContext & { setSinkId?: (id: string) => Promise<void> };
      if (this.sinkId && sinkable.setSinkId) {
        try { await sinkable.setSinkId(this.sinkId); } catch (e) { console.warn("setSinkId", e); }
        if (!current()) return;
      }

      const proto = location.protocol === "https:" ? "wss:" : "ws:";
      const ws = new WebSocket(`${proto}//${location.host}/ws/audio`);
      this.ws = ws;
      ws.binaryType = "arraybuffer";
      ws.onmessage = (ev: MessageEvent) => {
        if (this.ws !== ws || gen !== this.generation) return;
        if (!(ev.data instanceof ArrayBuffer)) return;
        const dv = new DataView(ev.data);
        const frames = dv.getUint16(4, true);
        if (!frames) return;
        this.pcm?.(new Int16Array(ev.data.slice(8, 8 + frames * 4)));
      };
      ws.onclose = () => {
        if (this.ws !== ws || gen !== this.generation) return;
        // The server closed the stream: release the context/worklet too and
        // let the UI reflect that monitoring stopped.
        this.stop();
      };
      ws.onerror = () => {
        if (this.ws === ws && gen === this.generation) console.warn("monitor socket error");
      };
    } catch (e) {
      console.warn("monitor start failed", e);
      if (gen === this.generation) {
        this.stop();
      } else if (ctx && this.ctx !== ctx) {
        // stop() already ran for this attempt; make sure a detached context is closed.
        try { void ctx.close().catch(() => { /* already closed */ }); } catch { /* already closed */ }
      }
    }
  }

  stop(): void {
    const had = this.on || this.ws !== null || this.ctx !== null || this.node !== null;
    this.on = false;
    this.generation++;
    const ws = this.ws;
    this.ws = null;
    if (ws) {
      ws.onmessage = null;
      ws.onclose = null;
      ws.onerror = null;
      try { ws.close(); } catch { /* already closed */ }
    }
    const node = this.node;
    this.node = null;
    if (node) { try { node.disconnect(); } catch { /* already disconnected */ } }
    const ctx = this.ctx;
    this.ctx = null;
    if (ctx) { try { void ctx.close().catch(() => { /* already closed */ }); } catch { /* already closed */ } }
    this.pcm = null;
    this.setTarget = null;
    this.stats = { ...EMPTY_STATS };
    if (had) this.onChange?.();
  }
  async toggle(): Promise<boolean> {
    if (this.on) this.stop(); else await this.start();
    return this.on;
  }
  setMode(mode: MonitorMode): void {
    this.mode = mode;
    localStorage.setItem("monitorMode", mode);
    this.setTarget?.(this.targetFrames(), this.floorFrames(), this.isAuto());
  }
  async setSink(id: string): Promise<void> {
    this.sinkId = id;
    localStorage.setItem("monitorSink", id);
    const sinkable = this.ctx as (AudioContext & { setSinkId?: (id: string) => Promise<void> }) | null;
    if (sinkable?.setSinkId) {
      try { await sinkable.setSinkId(id); } catch (e) { console.warn("setSinkId", e); }
    }
  }
}

// Jitter buffer for the ScriptProcessor fallback (same policy as the worklet:
// keep the fill at target; trim excess = drift correction; grow by 3 ms on a
// starve, bounded to 40 ms).
class PcmRing {
  private sr: number;
  private floor: number;
  private auto: boolean;
  private max: number;
  private stableTicks = 0;
  private downPause = 0;
  private cap: number;
  private buf: Float32Array;
  private rd = 0;
  private wr = 0;
  private avail = 0;
  private running = false;
  private target: number;
  private targetMin: number;
  private underruns = 0;
  private dropped = 0;
  private peak = 0;
  private sent = 0;
  private onStats: (s: Stats) => void;

  constructor(sampleRate: number, target: number, floor: number, auto: boolean, onStats: (s: Stats) => void) {
    this.sr = sampleRate;
    this.floor = floor;
    this.auto = auto;
    this.max = Math.round(sampleRate * 0.04);
    this.cap = Math.ceil(sampleRate * 0.5);
    this.buf = new Float32Array(this.cap * 2);
    this.target = target;
    this.targetMin = floor;
    this.onStats = onStats;
  }
  setTarget(f: number, floor?: number, auto?: boolean): void {
    this.target = f;
    this.targetMin = floor ?? f;
    this.auto = !!auto;
    this.trim();
  }
  private skip(n: number): void {
    const drop = Math.min(n, this.avail);
    if (drop <= 0) return;
    this.rd = (this.rd + drop) % this.cap;
    this.avail -= drop;
    this.dropped += drop;
  }
  private trim(): void {
    const slack = Math.round(this.sr * 0.012);
    if (this.avail > this.target + slack) this.skip(this.avail - this.target);
  }
  push(i16: Int16Array): void {
    const frames = i16.length >> 1;
    if (frames <= 0) return;
    if (this.avail + frames > this.cap) this.skip(this.avail + frames - this.cap);
    for (let i = 0; i < frames; i++) {
      const dst = ((this.wr + i) % this.cap) * 2;
      this.buf[dst] = i16[i * 2] / 32768;
      this.buf[dst + 1] = i16[i * 2 + 1] / 32768;
    }
    this.wr = (this.wr + frames) % this.cap;
    this.avail += frames;
  }
  pull(L: Float32Array, R: Float32Array): void {
    const n = L.length;
    if (!this.running) {
      if (this.avail >= this.target) this.running = true;
      else { L.fill(0); R.fill(0); return; }
    }
    if (this.avail < n) {
      this.underruns++;
      this.target = Math.min(this.target + Math.round(this.sr * 0.003), this.max);
      this.downPause = 64;
      this.stableTicks = 0;
      L.fill(0); R.fill(0);
    } else {
      for (let i = 0; i < n; i++) {
        const src = ((this.rd + i) % this.cap) * 2;
        const l = this.buf[src], r = this.buf[src + 1];
        L[i] = l; R[i] = r;
        const a = Math.abs(l) > Math.abs(r) ? Math.abs(l) : Math.abs(r);
        if (a > this.peak) this.peak = a;
      }
      this.rd = (this.rd + n) % this.cap;
      this.avail -= n;
      this.trim();
    }
    this.sent += n;
    if (this.sent >= this.sr / 8) {
      this.sent = 0;
      if (this.auto) {
        if (this.downPause > 0) this.downPause--;
        else if (++this.stableTicks >= 32) {
          this.stableTicks = 0;
          const step = Math.round(this.sr * 0.001);
          if (this.target - step >= this.targetMin) this.target -= step;
        }
      }
      this.onStats({
        targetMs: (this.target / this.sr) * 1000,
        bufferMs: (this.avail / this.sr) * 1000,
        underruns: this.underruns, dropped: this.dropped, peak: this.peak,
      });
      this.peak = 0;
    }
  }
}

// ---------------------------------------------------------------------------
// Server API

async function apiState(): Promise<ApiState> {
  const r = await fetch("/api/state");
  return (await r.json()) as ApiState;
}
async function apiCmd(cmd: Record<string, unknown>): Promise<ApiState> {
  const r = await fetch("/api/cmd", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(cmd),
  });
  return (await r.json()) as ApiState;
}
async function apiCatalog(kind: string): Promise<Catalog> {
  const r = await fetch(`/api/catalog/${kind}`);
  return (await r.json()) as Catalog;
}

// ---------------------------------------------------------------------------
// App state

export interface AppState {
  midi: MidiLink;
  monitor: Monitor;
  z: ZynthState;
  bridge: { devices: BridgeDevice[] };
  focus: number | null;
  selectedProc: number | null;
  rackPage: string;
  octave: number;
  catalog: Catalog;
  held: Set<number>;
  activity: Record<number, number>;
  surface: Surface;
  seqView: "steps" | "roll";
  padMode: PadMode;
  mixFn: MixFn;
  padPage: number;
  rollBase: number;
  scale: { root: number; type: string };
  follow: boolean;
  devFollow: Record<string, boolean>;
  /** Compact shell navigation state (mobile IA in docs/UX.md). */
  mtab: MTab;
  soundTab: SoundTab;
  soundEngineMode: "presets" | "engines";
  morePage: string;
  /** Rust Launchpad surface state (the pads view is a mirror/remote). */
  lp: LpState;
}

const app: AppState = {
  midi: new MidiLink(),
  monitor: new Monitor(),
  z: { chains: [], devices: [] },   // zynthian state snapshot
  bridge: { devices: [] },
  focus: Number(localStorage.getItem("focusDeck")) || null,
  selectedProc: null,               // processor id in the rack
  rackPage: localStorage.getItem("rackPage") ?? "Main",
  octave: Number(localStorage.getItem("octave")) || 48,
  catalog: { engines: [], banks: [], presets: [] },
  held: new Set(),
  activity: {},                     // device index -> timestamp
  surface: (localStorage.getItem("surface") as Surface | null) ?? "keys",
  seqView: (localStorage.getItem("seqView") as "steps" | "roll" | null) ?? "steps",
  padMode: "stepper",
  mixFn: "none",
  padPage: 0,
  rollBase: 48,
  scale: { root: 0, type: "minor pentatonic" },
  follow: localStorage.getItem("followFocus") === "1",
  devFollow: JSON.parse(localStorage.getItem("devFollow") ?? "{}") as Record<string, boolean>,
  mtab: "play",
  soundTab: "presets",
  soundEngineMode: "presets",
  morePage: "root",
  lp: EMPTY_LP,
};

const SCALE_ORDER = ["minor pentatonic", "major pentatonic", "minor", "major", "dorian", "chromatic"];
const SCALE_SHORT: Record<string, string> = { "minor pentatonic": "mP", "major pentatonic": "MP", "minor": "m", "major": "M", "dorian": "D", "chromatic": "C" };
const SCALES: Record<string, number[]> = {
  "minor pentatonic": [0, 3, 5, 7, 10],
  "major pentatonic": [0, 2, 4, 7, 9],
  "minor": [0, 2, 3, 5, 7, 8, 10],
  "major": [0, 2, 4, 5, 7, 9, 11],
  "dorian": [0, 2, 3, 5, 7, 9, 10],
  "chromatic": [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11],
};
const NOTE_NAMES = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"];

// Launchpad X colour palette indices — see docs/launchpad-x.md (official
// Novation Programmer's Reference Manual, "Colour palette").
const LPX: Record<string, number> = {
  off: 0, dim: 1, grey: 2, white: 3,
  red: 5, orange: 9, amber: 13, yellow: 13, lime: 17,
  green: 19, greenBright: 21, greenDark: 23,
  cyan: 37, sky: 41, blue: 45, violet: 49, magenta: 53, pink: 57,
};

const decks = (): Deck[] => (app.z.chains ?? []).filter((c) => c.id !== 0).sort((a, b) => a.id - b.id);
const focusedDeck = (): Deck | null => decks().find((d) => d.id === app.focus) ?? decks()[0] ?? null;
/** The Launchpad's armed deck (independent of the browser's focused deck). */
const armedDeck = (): Deck | null => decks().find((d) => d.id === app.lp.armedDeck) ?? null;
const synthOf = (deck: Deck | null): Processor | null =>
  !deck ? null : (deck.processors ?? []).find((p) => p.kind === "synth") ?? null;
const fxOf = (deck: Deck | null): Processor[] =>
  !deck ? [] : (deck.processors ?? []).filter((p) => p.kind === "fx" && p.eng_code !== "MI");

function setFocus(id: number): void {
  app.focus = id;
  app.selectedProc = null;
  app.soundEngineMode = "presets";
  localStorage.setItem("focusDeck", String(id));
  invalidateSoundPresets();
  invalidateSoundFx();
  void apiCmd({ cmd: "focus", chain_id: id });
  render();
  if (app.surface === "pads") { keyboard.draw(); }
}

async function refresh(): Promise<void> {
  try {
    const s = await apiState();
    app.bridge = { devices: s.devices ?? [] };
    if (s.zynthian && s.zynthian.chains) app.z = s.zynthian;
    if (app.focus == null || !focusedDeck()) app.focus = decks()[0]?.id ?? null;
  } catch {
    setStatus("box unreachable", "err");
  }
  render();
}

// ---------------------------------------------------------------------------
// Canvas surface (piano keyboard)

const WHITE_PCS = new Set([0, 2, 4, 5, 7, 9, 11]);
const isWhite = (n: number): boolean => WHITE_PCS.has(n % 12);

interface KeyGeom { x: number; w: number; black: boolean }
interface PadGeom { p: number; ox: number; oy: number; r: number; gridY: number }
interface PadLit { on: boolean; tone: number; play?: boolean }

class Keyboard {
  canvas: HTMLCanvasElement;
  ctx: CanvasRenderingContext2D;
  octaves = 2.5;
  held = new Map<number, number>();
  active = new Set<string>(); // "ui:60" / "hw:60"
  w = 0;
  h = 0;

  constructor(canvas: HTMLCanvasElement) {
    this.canvas = canvas;
    this.ctx = canvas.getContext("2d")!;
    this._bind();
    new ResizeObserver(() => this.resize()).observe(canvas);
  }
  get base(): number { return app.octave; }
  get end(): number { return this.base + Math.round(this.octaves * 12); }
  get channel(): number {
    const d = focusedDeck();
    return d && d.midi_chan != null ? d.midi_chan : 0;
  }
  resize(): void {
    const r = this.canvas.getBoundingClientRect();
    const dpr = window.devicePixelRatio || 1;
    this.w = Math.max(240, Math.round(r.width));
    this.h = Math.max(120, Math.round(r.height));
    this.canvas.width = Math.round(this.w * dpr);
    this.canvas.height = Math.round(this.h * dpr);
    this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    this.draw();
  }
  geometry(): Map<number, KeyGeom> {
    const whites: number[] = [];
    for (let n = this.base; n <= this.end; n++) if (isWhite(n)) whites.push(n);
    const kw = this.w / whites.length;
    const pos = new Map<number, KeyGeom>();
    whites.forEach((n, i) => pos.set(n, { x: i * kw, w: kw, black: false }));
    for (let n = this.base; n <= this.end; n++) {
      if (isWhite(n)) continue;
      const left = pos.get(n - 1);
      if (!left) continue;
      const bw = kw * 0.62;
      pos.set(n, { x: left.x + left.w - bw / 2, w: bw, black: true });
    }
    return pos;
  }
  noteAt(x: number, y: number): number | null {
    const pos = this.geometry();
    for (const [n, g] of pos) {
      if (g.black && x >= g.x && x <= g.x + g.w && y <= this.h * 0.62) return n;
    }
    for (const [n, g] of pos) {
      if (!g.black && x >= g.x && x <= g.x + g.w) return n;
    }
    return null;
  }
  velAt(y: number): number { return Math.max(24, Math.round(38 + Math.min(1, Math.max(0, y / this.h)) * 89)); }
  noteOn(note: number, vel: number): void {
    const key = `ui:${note}`;
    if (this.active.has(key)) return;
    this.active.add(key);
    app.midi.synth([0x90 | this.channel, note, vel]);
    this.draw();
  }
  noteOff(note: number): void {
    const key = `ui:${note}`;
    if (!this.active.delete(key)) return;
    app.midi.synth([0x80 | this.channel, note, 0]);
    this.draw();
  }
  // ---- Launchpad mirror ---------------------------------------------------
  // Geometry: 8x8 pad grid + top row of 8 round buttons + right column of 8
  // round buttons — same layout as the hardware.
  padGeom(): PadGeom {
    const head = 34, foot = 30, m = 6, sideL = 16, sideR = 62;
    const availW = this.w - m - sideL - sideR;
    const p = Math.max(14, Math.min(availW / 9, (this.h - head - foot - 2 * m) / 9));
    const gw = p * 9;
    const ox = Math.max(m + sideL, Math.round((this.w - gw - sideR + sideL) / 2));
    const oy = Math.round(head + (this.h - head - foot - gw) / 2);
    return { p, ox, oy, r: p * 0.32, gridY: oy + p };
  }
  padCenter(i: number): { x: number; y: number; s: number } {
    const { p, ox, gridY } = this.padGeom();
    return { x: ox + (i % 8) * p, y: gridY + (7 - Math.floor(i / 8)) * p, s: p };
  }
  topCenter(t: number): { cx: number; cy: number } {
    const { p, ox, oy } = this.padGeom();
    return { cx: ox + t * p + p / 2, cy: oy + p / 2 };
  }
  rightCenter(q: number): { cx: number; cy: number } {   // q: 0 = bottom, 7 = top
    const { p, ox, gridY } = this.padGeom();
    return { cx: ox + 8.5 * p, cy: gridY + (7 - q) * p + p / 2 };
  }
  padAt(x: number, y: number): number | null {
    const { p, ox, gridY } = this.padGeom();
    const col = Math.floor((x - ox) / p), row = Math.floor((y - gridY) / p);
    if (col < 0 || col > 7 || row < 0 || row > 7) return null;
    return (7 - row) * 8 + col;            // 0 = bottom-left
  }
  borderAt(x: number, y: number): { kind: "top" | "right"; i: number } | null {
    const { r } = this.padGeom();
    const rr = r * 1.45;
    for (let t = 0; t < 8; t++) {
      const c = this.topCenter(t);
      if (Math.hypot(x - c.cx, y - c.cy) <= rr) return { kind: "top", i: t };
    }
    for (let q = 0; q < 8; q++) {
      const c = this.rightCenter(q);
      if (Math.hypot(x - c.cx, y - c.cy) <= rr) return { kind: "right", i: q };
    }
    return null;
  }
  rollPitch(row: number): number { return Math.max(0, Math.min(127, app.rollBase + row)); }
  bottomOverlay(): boolean {
    const f = app.mixFn;
    return f === "stop" || f === "mute" || f === "solo" || f === "arm";
  }
  /** Playhead cell (the Rust service reports the engine step in `/api/lp/state`). */
  isPlayheadCell(i: number): boolean {
    if (!app.lp.playing || app.lp.mixFn !== "none" || app.lp.padMode === "notes") return false;
    const base = app.lp.padPage * 8, st = app.lp.step;
    if (st < base || st >= base + 8) return false;
    const k = st - base;
    return app.lp.padMode === "stepper" ? Math.floor(i / 8) === k : i % 8 === k;
  }
  /** LED mirror of the Rust Launchpad surface (the browser never drives LEDs). */
  ledState(): { grid: number[]; top: number[]; right: number[] } {
    const fill = (src: number[] | undefined, n: number): number[] =>
      Array.from({ length: n }, (_, i) => src?.[i] ?? 0);
    return {
      grid: fill(app.lp.leds.grid, 64),
      top: fill(app.lp.leds.top, 8),
      right: fill(app.lp.leds.right, 8),
    };
  }
  /// Hardware LEDs are owned by the Rust Launchpad service; the browser pads
  /// view only mirrors `/api/lp/state` (no LED SysEx from here).
  syncLeds(): void {}

  /** Pad press -> Rust Launchpad surface action (also the browser test hook). */
  padOn(i: number, vel: number): void { void lpAction({ action: "pad", i, on: true, vel }); }
  padOff(i: number): void { void lpAction({ action: "pad", i, on: false }); }
  /** Top row: ▲▼◄► navigation + Session/Note/Custom modes + Capture. */
  pressTop(t: number): void { void lpAction({ action: "top", t }); }
  /** Right column: hardware Mixer Mode function selectors. */
  pressRight(q: number): void { void lpAction({ action: "right", q }); }
  releaseAll(): void {
    for (const k of [...this.active]) {
      if (k.startsWith("ui:")) this.noteOff(+k.slice(3));
    }
  }
  _local(e: PointerEvent): { x: number; y: number } {
    const r = this.canvas.getBoundingClientRect();
    return { x: e.clientX - r.left, y: e.clientY - r.top };
  }
  _bind(): void {
    const c = this.canvas;
    c.addEventListener("pointerdown", (e: PointerEvent) => {
      c.setPointerCapture(e.pointerId);
      const { x, y } = this._local(e);
      if (app.surface === "pads") {
        const b = this.borderAt(x, y);
        if (b) {
          if (b.kind === "top") this.pressTop(b.i); else this.pressRight(b.i);
          e.preventDefault();
          return;
        }
        const i = this.padAt(x, y);
        if (i == null) return;
        this.held.set(e.pointerId, i);
        this.padOn(i, 100);
        e.preventDefault();
        return;
      }
      const n = this.noteAt(x, y);
      if (n == null) return;
      this.held.set(e.pointerId, n);
      this.noteOn(n, this.velAt(y));
      e.preventDefault();
    });
    c.addEventListener("pointermove", (e: PointerEvent) => {
      if (!this.held.has(e.pointerId)) return;
      if (app.surface === "pads") return;
      const { x, y } = this._local(e);
      const prev = this.held.get(e.pointerId);
      const n = this.noteAt(x, y);
      if (n === prev) return;
      if (prev != null) this.noteOff(prev);
      if (n != null) { this.noteOn(n, this.velAt(y)); this.held.set(e.pointerId, n); }
      else this.held.delete(e.pointerId);
    });
    const up = (e: PointerEvent): void => {
      const n = this.held.get(e.pointerId);
      if (n != null) {
        if (app.surface === "pads") this.padOff(n);
        else this.noteOff(n);
      }
      this.held.delete(e.pointerId);
    };
    c.addEventListener("pointerup", up);
    c.addEventListener("pointercancel", up);
  }
  // ---- pads drawing -------------------------------------------------------
  padNote(i: number): number {
    const lp = app.lp;
    const sc = SCALES[lp.scale] ?? SCALES["minor pentatonic"]!;
    const base = lp.octave + lp.root + 12; // one octave up: room to play
    return Math.min(127, base + 12 * Math.floor(i / sc.length) + sc[i % sc.length]!);
  }
  drawRound(cx: number, cy: number, r: number, pal: number, label: string): void {
    const ctx = this.ctx;
    const lit = pal !== LPX.off;
    ctx.beginPath();
    ctx.arc(cx, cy, r, 0, Math.PI * 2);
    if (lit) {
      ctx.fillStyle = PAL_HEX[pal] ?? "#232b3a";
      ctx.shadowColor = pal === LPX.dim ? "transparent" : (PAL_HEX[pal] ?? "transparent");
      ctx.shadowBlur = pal === LPX.dim ? 0 : 10;
    } else {
      ctx.fillStyle = "#151a24";
      ctx.shadowBlur = 0;
    }
    ctx.fill();
    ctx.shadowBlur = 0;
    ctx.lineWidth = 1;
    ctx.strokeStyle = lit ? "#3d5a5f" : "#262d3b";
    ctx.stroke();
    if (label) {
      const bright = pal !== LPX.dim && pal !== LPX.off;
      ctx.fillStyle = bright ? "#07171a" : "#8a94a6";
      ctx.font = `${Math.max(7, Math.round(r * 0.78))}px system-ui`;
      ctx.textAlign = "center"; ctx.textBaseline = "middle";
      ctx.fillText(label, cx, cy + 0.5);
      ctx.textAlign = "left"; ctx.textBaseline = "alphabetic";
    }
  }
  drawPads(): void {
    const ctx = this.ctx;
    const { p, ox, oy, r, gridY } = this.padGeom();
    const led = this.ledState();
    const mode = app.padMode;
    const fn = app.mixFn;
    const ds = decks();
    const overlay = this.bottomOverlay();
    ctx.clearRect(0, 0, this.w, this.h);
    ctx.fillStyle = "#0b0e14";
    ctx.fillRect(0, 0, this.w, this.h);

    // ---- header (use the full canvas width: in short/landscape viewports the
    // square grid is width-limited by height, while the header still has room)
    const right = this.w - 12;
    const title = fn === "volume" || fn === "pan" ? "MIXER"
      : mode === "stepper" ? "STEPPER" : mode === "notes" ? "NOTES" : "PIANO ROLL";
    let ctxTxt: string;
    if (fn !== "none") {
      ctxTxt = RIGHT_CAPTION[RIGHT_FN.indexOf(fn)]!;
    } else if (mode === "stepper") {
      ctxTxt = `steps ${app.padPage * 8 + 1}–${app.padPage * 8 + 8} · ${ds.length} track${ds.length === 1 ? "" : "s"}`;
    } else if (mode === "notes") {
      const d = armedDeck();
      const title = d ? (d.title ?? `Deck ${d.id}`) : (app.lp.armedTitle ?? "no deck");
      ctxTxt = `${title} · ${NOTE_NAMES[app.lp.root]} ${app.lp.scale}`;
    } else {
      ctxTxt = `${NOTE_NAMES[app.rollBase % 12]}${Math.floor(app.rollBase / 12) - 1}–${NOTE_NAMES[(app.rollBase + 7) % 12]}${Math.floor((app.rollBase + 7) / 12) - 1} · steps ${app.padPage * 8 + 1}–${app.padPage * 8 + 8}`;
    }
    const stateTxt = seq.playing ? (mode === "notes" && fn === "none" ? "● capture" : "● playing") : "○ stopped";
    ctx.textAlign = "right";
    ctx.font = "11px system-ui";
    ctx.fillStyle = seq.playing ? "#ffb454" : "#5b6577";
    ctx.fillText(stateTxt, right, 15);
    const sw = ctx.measureText(stateTxt).width;
    ctx.fillStyle = "#95a0b4";
    ctx.fillText(ctxTxt, right - sw - 14, 15);
    const cw = ctx.measureText(ctxTxt).width;
    ctx.textAlign = "left";
    ctx.font = "600 12px system-ui";
    ctx.fillStyle = "#e8ecf4";
    ctx.fillText(title, ox, 15);
    const tw = ctx.measureText(title).width;
    ctx.font = "11px system-ui";
    ctx.fillStyle = "#7d879a";
    const room = right - (ox + tw + 14) - sw - 14 - cw - 14;
    if (room > 60) {
      const d = armedDeck();
      const dn = d ? (d.title ?? `Deck ${d.id}`) : (app.lp.armedTitle ?? "");
      if (dn) ctx.fillText(dn.length * 6.4 > room ? dn.slice(0, Math.max(3, Math.floor(room / 6.4) - 1)) + "…" : dn, ox + tw + 10, 15);
    }

    // ---- top row: ▲ ▼ ◄ ► Session Note Custom Capture
    for (let t = 0; t < 8; t++) {
      const c = this.topCenter(t);
      const pal = led.top[t] ?? 0;
      if (TOP_CAPTION[t]) {
        const on = pal === LPX.greenBright || pal === LPX.red || pal === LPX.orange;
        ctx.fillStyle = on ? "#dfe6f2" : (pal === LPX.off ? "#44506a" : "#7d879a");
        // Launchpad X's printed labels; abbreviate when pads are small so the
        // captions never collide on phones.
        const full = TOP_CAPTION[t]!;
        const cap = p >= 44 ? full : ({ Session: "Ses", Note: "Note", Custom: "Cust", Capture: "Cap" } as Record<string, string>)[full] ?? full;
        ctx.font = `${Math.max(7, Math.min(10, p * 0.28))}px system-ui`;
        ctx.textAlign = "center";
        ctx.fillText(cap, c.cx, c.cy - r - 6);
        ctx.textAlign = "left";
      }
      this.drawRound(c.cx, c.cy, r, pal, TOP_LABEL[t]!);
    }
    // ---- right column: Volume … Record Arm (bottom → top in q)
    for (let q = 0; q < 8; q++) {
      const c = this.rightCenter(q);
      const pal = led.right[q] ?? 0;
      this.drawRound(c.cx, c.cy, r, pal, RIGHT_LABEL[q]!);
      ctx.font = `${Math.max(7, Math.min(10, p * 0.28))}px system-ui`;
      ctx.fillStyle = pal === LPX.greenBright ? "#dfe6f2"
        : pal === LPX.off ? "#44506a" : "#7d879a";
      ctx.fillText(RIGHT_CAPTION[q]!, c.cx + r + Math.max(4, p * 0.18), c.cy + 3.5);
    }

    // ---- grid
    const inset = Math.max(2, p * 0.075), rad = Math.max(2, p * 0.12);
    for (let i = 0; i < 64; i++) {
      const col = i % 8, row = Math.floor(i / 8);
      const x = ox + col * p + inset, y = gridY + (7 - row) * p + inset;
      const w = p - inset * 2;
      const pal = led.grid[i] ?? 0;
      let fill = PAL_HEX[pal] ?? "#141a25";
      if (pal === 0) {
        if (mode === "roll" || mode === "notes") {
          if (mode === "notes") fill = i % 8 === 0 ? "#1b2334" : "#141a25";
          else fill = isWhite(this.rollPitch(row)) ? "#1a2130" : "#12171f";
        } else {
          fill = ds[col] ? "#121a28" : "#0d1119";
        }
      }
      ctx.beginPath();
      if (ctx.roundRect) ctx.roundRect(x, y, w, w, rad); else ctx.rect(x, y, w, w);
      ctx.fillStyle = fill;
      const bright = pal !== 0 && pal !== LPX.dim;
      ctx.shadowColor = bright ? fill : "transparent";
      ctx.shadowBlur = bright ? Math.max(4, p * 0.22) : 0;
      ctx.fill();
      ctx.shadowBlur = 0;
      if (this.isPlayheadCell(i)) {
        ctx.lineWidth = 1.5; ctx.strokeStyle = "#ffb454"; ctx.stroke();
      } else if (bright) {
        ctx.lineWidth = 1; ctx.strokeStyle = "rgba(255,255,255,.18)"; ctx.stroke();
      }
      // labels
      if (mode === "roll" && fn === "none" && col === 0) {
        const pitch = this.rollPitch(row);
        ctx.fillStyle = pal ? "#07171a" : "#5b6577";
        ctx.font = `${Math.max(8, Math.round(p * 0.24))}px system-ui`;
        ctx.fillText(`${NOTE_NAMES[pitch % 12]}${Math.floor(pitch / 12) - 1}`, x + 3, y + w - 4);
      } else if (mode === "notes" && fn === "none" && bright) {
        const n = this.padNote(i);
        ctx.fillStyle = "#07171a";
        ctx.font = `${Math.max(8, Math.round(p * 0.22))}px system-ui`;
        ctx.fillText(`${NOTE_NAMES[n % 12]}${Math.floor(n / 12) - 1}`, x + 4, y + w - 4);
      } else if (overlay && fn !== "none" && row === 0) {
        const d = ds[col];
        if (d) {
          ctx.fillStyle = bright ? "#07171a" : "#8a94a6";
          ctx.font = `${Math.max(7, Math.round(p * 0.2))}px system-ui`;
          ctx.fillText((d.title ?? `D${d.id}`).slice(0, 6), x + 3, y + w - 4);
        }
      }
    }
    // step numbers in the left margin
    if (fn === "none" && mode !== "notes") {
      ctx.fillStyle = "#4f5a6d";
      ctx.font = "9px system-ui";
      ctx.textAlign = "right";
      for (let row = 0; row < 8; row++) {
        const st = app.padPage * 8 + row;
        if (st >= seq.length) continue;
        ctx.fillText(String(st + 1), ox - 6, gridY + (7 - row) * p + p / 2 + 3);
      }
      ctx.textAlign = "left";
    }

    // ---- footer: track legend (when tracks are visible) + hint
    ctx.font = "10px system-ui";
    if (ds.length && (mode === "stepper" || fn !== "none")) {
      let x = ox;
      for (let c = 0; c < Math.min(8, ds.length); c++) {
        const d = ds[c]!;
        ctx.fillStyle = deckCol(c).hex;
        ctx.fillRect(x, this.h - 26, 7, 7);
        ctx.fillStyle = d.id === app.lp.armedDeck ? "#cfd7e6" : "#7d879a";
        const label = (d.title ?? `Deck ${d.id}`).slice(0, 14);
        ctx.fillText(label, x + 11, this.h - 19);
        x += ctx.measureText(label).width + 24;
        if (x > right - 60) break;
      }
    }
    let hint: string;
    if (fn === "volume") hint = "Volume: tap a pad — column = track, height = level";
    else if (fn === "pan") hint = "Pan: rows = tracks, column = balance (left → right)";
    else if (fn === "stop") hint = "Stop Clip: bottom row stops that track";
    else if (fn === "mute") hint = "Mute: bottom row toggles mute per track";
    else if (fn === "solo") hint = "Solo: bottom row toggles solo per track";
    else if (fn === "arm") hint = "Record Arm: bottom row arms that deck for the pads";
    else if (mode === "stepper") hint = "tap = toggle step · ▲▼ step page · ◄► track · Capture = play";
    else if (mode === "notes") hint = "pads play the armed deck · ▲▼ octave · ◄► key · Capture = play + record";
    else hint = "tap = toggle note (pitch × step) · ▲▼ pitch window · ◄► page";
    ctx.fillStyle = "#5b6577";
    ctx.fillText(hint, ox, this.h - 4);
  }
  draw(): void {
    const ctx = this.ctx;
    if (!ctx) return;
    if (app.surface === "pads") { this.drawPads(); return; }
    const pos = this.geometry();
    ctx.clearRect(0, 0, this.w, this.h);
    ctx.fillStyle = "#10131a";
    ctx.fillRect(0, 0, this.w, this.h);
    for (const [n, g] of pos) {
      if (g.black) continue;
      const on = this.active.has(`ui:${n}`) || this.active.has(`hw:${n}`);
      ctx.fillStyle = on ? "#5fd0c7" : "#e8ecf4";
      ctx.fillRect(g.x + 1, 4, g.w - 2, this.h - 8);
      ctx.strokeStyle = "#9aa4b5";
      ctx.lineWidth = 1;
      ctx.strokeRect(g.x + 0.5, 4.5, g.w - 1, this.h - 9);
    }
    for (const [n, g] of pos) {
      if (!g.black) continue;
      const on = this.active.has(`ui:${n}`) || this.active.has(`hw:${n}`);
      ctx.fillStyle = on ? "#2f8f88" : "#1b1f29";
      ctx.fillRect(g.x, 4, g.w, this.h * 0.62);
    }
    ctx.fillStyle = "#6b7385";
    ctx.font = "10px system-ui";
    for (const [n, g] of pos) {
      if (!g.black && n % 12 === 0) ctx.fillText(`C${Math.floor(n / 12) - 1}`, g.x + 4, this.h - 8);
    }
  }
}

// ---------------------------------------------------------------------------
// Knob widget (rack)

function knobEl(ctrl: Controller, procId: number, chainId: number): HTMLElement {
  const wrap = h("div", { class: "knob", title: `${ctrl.name ?? ""}\n${ctrl.value} [${ctrl.min}..${ctrl.max}]` });
  const cvs = document.createElement("canvas");
  cvs.width = 48; cvs.height = 48;
  const label = h("div", { class: "label" }, ctrl.name ?? ctrl.symbol);
  const val = h("div", { class: "val" }, ctrl.labels ? (ctrl.labels[ctrl.value] ?? ctrl.value) : ctrl.value);
  wrap.append(cvs, label, val);

  const norm = (v: number): number => {
    if (ctrl.toggle) return v ? 1 : 0;
    const span = (ctrl.max ?? 1) - (ctrl.min ?? 0);
    return span > 0 ? (v - (ctrl.min ?? 0)) / span : 0;
  };
  const draw = (v: number): void => {
    const ctx = cvs.getContext("2d")!;
    const n = Math.max(0, Math.min(1, norm(v)));
    ctx.clearRect(0, 0, 48, 48);
    ctx.lineWidth = 5;
    ctx.strokeStyle = "#2e3648";
    ctx.beginPath();
    ctx.arc(24, 24, 17, Math.PI * 0.75, Math.PI * 2.25);
    ctx.stroke();
    ctx.strokeStyle = "#5fd0c7";
    ctx.beginPath();
    ctx.arc(24, 24, 17, Math.PI * 0.75, Math.PI * 0.75 + Math.PI * 1.5 * n);
    ctx.stroke();
    const a = Math.PI * 0.75 + Math.PI * 1.5 * n;
    ctx.strokeStyle = "#e8ecf4";
    ctx.beginPath();
    ctx.moveTo(24 + Math.cos(a) * 7, 24 + Math.sin(a) * 7);
    ctx.lineTo(24 + Math.cos(a) * 15, 24 + Math.sin(a) * 15);
    ctx.stroke();
  };
  draw(ctrl.value);

  let dragging = false, startY = 0, startV = 0;
  let sendTimer: ReturnType<typeof setTimeout> | null = null;
  let pending: number | null = null;
  const send = (v: number): void => {
    pending = v;
    if (sendTimer) return;
    sendTimer = setTimeout(() => {
      sendTimer = null;
      void apiCmd({ cmd: "set_param", chain_id: chainId, proc_id: procId, symbol: ctrl.symbol, value: pending });
    }, 50);
  };
  wrap.addEventListener("pointerdown", (e: PointerEvent) => {
    wrap.setPointerCapture(e.pointerId);
    dragging = true; startY = e.clientY; startV = ctrl.value;
    e.preventDefault();
  });
  wrap.addEventListener("pointermove", (e: PointerEvent) => {
    if (!dragging) return;
    const span = (ctrl.max ?? 1) - (ctrl.min ?? 0);
    const dy = (startY - e.clientY) / (e.shiftKey ? 600 : 220);
    let v = ctrl.toggle ? (startV ? 1 : 0) : startV + dy * span;
    if (ctrl.toggle) v = dy > 0.05 || startV === 0 && dy > -0.2 ? (startV ? 1 : 0) : 0;
    v = Math.max(ctrl.min ?? 0, Math.min(ctrl.max ?? 1, v));
    v = Math.round(v * 1000) / 1000;
    ctrl.value = v;
    val.textContent = String(ctrl.labels ? (ctrl.labels[Math.round(v)] ?? v) : v);
    draw(v);
    send(v);
  });
  const stop = (): void => { dragging = false; };
  wrap.addEventListener("pointerup", stop);
  wrap.addEventListener("pointercancel", stop);
  wrap.addEventListener("dblclick", () => {
    if (ctrl.default == null) return;
    ctrl.value = ctrl.default;
    val.textContent = String(ctrl.labels ? (ctrl.labels[Math.round(ctrl.value)] ?? ctrl.value) : ctrl.value);
    draw(ctrl.value);
    send(ctrl.value);
  });
  wrap.addEventListener("click", () => {
    if (!ctrl.toggle) return;
    const v = ctrl.value ? 0 : 1;
    ctrl.value = v;
    val.textContent = String(ctrl.labels ? ctrl.labels[v] : v);
    draw(v);
    send(v);
  });
  return wrap;
}

// ---------------------------------------------------------------------------
// Render: deck rail, surface, rack, mixer

function render(): void {
  renderDecks();
  renderRack();
  renderMixer();
  renderScreenBar();
  renderInputChips();
  renderSeq();
  renderMobile();
  keyboard?.draw();
}

function renderDecks(): void {
  const rail = $("#decks");
  rail.innerHTML = "";
  const list = decks();
  if (!list.length) {
    rail.append(h("div", { class: "hint" }, "No decks yet — tap “＋ deck”"));
  }
  for (let di = 0; di < list.length; di++) {
    const d = list[di]!;
    const syn = synthOf(d);
    const card = h("div", {
      class: "deck" + (d.id === focusedDeck()?.id ? " focused" : ""),
      onclick: () => setFocus(d.id),
    },
      h("div", { class: "name" },
        h("span", {
          class: "dot" + ((app.activity[d.id] ?? 0) > Date.now() - 200 ? " hit" : ""),
          style: `background:${deckCol(di).hex}`,
        }),
        d.title || `Deck ${d.id}`),
      h("div", { class: "inst" }, syn ? (syn.preset ? `${syn.name} · ${syn.preset}` : syn.name) : "no instrument"),
      h("div", { class: "meta" },
        `ch ${d.midi_chan ?? "—"}`,
        h("span", { class: "lvl" },
          h("i", { style: `width:${Math.round((d.mixer?.level ?? 0) * 100)}%` }))),
      d.id === focusedDeck()?.id ? h("div", { class: "deck-actions" },
        h("button", { class: "mini", onclick: (e: Event) => { e.stopPropagation(); openPresets(d); } }, "presets"),
        h("button", { class: "mini", onclick: (e: Event) => { e.stopPropagation(); openEngines(d); } }, "instrument"),
        h("button", { class: "mini", onclick: (e: Event) => { e.stopPropagation(); openRenameDeckDialog(d); } }, "rename"),
        h("button", { class: "mini danger", onclick: (e: Event) => { e.stopPropagation(); openDeleteDeckDialog(d); } }, "delete"),
      ) : null,
    );
    rail.append(card);
  }
  rail.append(h("button", { class: "btn wide", onclick: () => openEngines(null) }, "＋ deck"));
}

function renderInputChips(): void {
  const el = $("#inputs");
  if (!el) return;
  el.innerHTML = "";
  for (const d of physicalDevices()) {
    const follows = d.zmips.some((z) => app.devFollow[z]);
    el.append(h("button", {
      class: "chip" + (follows ? " follow" : ""),
      title: d.uids.filter(Boolean).join("\n"),
      onclick: () => openDeviceSheet(d),
    }, (isLaunchpadName(d.name) ? "▦ " : "🎹 ") + d.name + (follows ? " → focus" : "")));
  }
}

function rackNodes(): HTMLElement[] {
  const deck = focusedDeck();
  if (!deck) return [h("div", { class: "hint" }, "Pick or create a deck")];
  const syn = synthOf(deck);
  const fxs = fxOf(deck);
  const allProcs: Processor[] = [syn, ...fxs].filter((p): p is Processor => p !== null);
  if (!allProcs.length) {
    return [h("button", { class: "btn", onclick: () => openEngines(deck) }, "choose instrument")];
  }
  const proc: Processor = allProcs.find((p) => p.id === app.selectedProc) ?? syn ?? allProcs[0]!;
  app.selectedProc = proc.id;

  const tabs = h("div", { class: "rack-tabs" },
    allProcs.map((p) => h("button", {
      class: "tab" + (p.id === proc.id ? " on" : ""),
      type: "button",
      onclick: () => { app.selectedProc = p.id; renderRack(); renderSoundParams(true); renderSoundFx(); },
    }, p.name)),
    h("span", { class: "spacer" }),
    ["Main", "Env", "All"].map((pg) => h("button", {
      class: "tab" + (app.rackPage === pg ? " on" : ""),
      type: "button",
      onclick: () => { app.rackPage = pg; localStorage.setItem("rackPage", pg); renderRack(); renderSoundParams(true); },
    }, pg)),
  );

  const ctrls = (proc.controllers ?? []).filter((c) => c.symbol !== "gain" || proc.kind === "synth");
  let shown = ctrls;
  if (app.rackPage === "Main") shown = ctrls.slice(0, 8);
  else if (app.rackPage === "Env") {
    const env = ctrls.filter((c) => /attack|decay|sustain|release|env|adsr/i.test(c.symbol + " " + (c.name ?? "") + " " + (c.group ?? "")));
    shown = env.length ? env : ctrls.slice(0, 8);
  }

  return [
    h("div", { class: "rack-head" }, tabs),
    h("div", { class: "knobs" }, shown.map((c) => knobEl(c, proc.id, deck.id))),
  ];
}

function renderRack(): void {
  const rack = $opt("#rack");
  if (!rack) return;
  rack.innerHTML = "";
  for (const n of rackNodes()) rack.append(n);
}

function mixerStrips(): HTMLElement {
  const strips = h("div", { class: "strips" });
  for (const d of decks()) {
    const syn = synthOf(d);
    const m = d.mixer || {};
    const fader = document.createElement("input");
    Object.assign(fader, { type: "range", min: "0", max: "1", step: "0.01", value: String(m.level ?? 0.8), className: "fader" });
    fader.setAttribute("aria-label", `${d.title ?? "deck " + d.id} level`);
    let fTimer: ReturnType<typeof setTimeout> | null = null;
    const levelText = h("div", { class: "strip-level" }, `${Math.round((m.level ?? 0.8) * 100)}%`);
    fader.addEventListener("pointerdown", () => { mixerDragging = true; });
    fader.addEventListener("input", () => {
      levelText.textContent = `${Math.round(Number(fader.value) * 100)}%`;
      if (fTimer) clearTimeout(fTimer);
      fTimer = setTimeout(() => void apiCmd({ cmd: "mixer", chain_id: d.id, level: Number(fader.value) }), 60);
    });
    fader.addEventListener("dblclick", () => {
      fader.value = "0.8";
      levelText.textContent = "80%";
      void apiCmd({ cmd: "mixer", chain_id: d.id, level: 0.8 });
    });
    const bal = document.createElement("input");
    Object.assign(bal, { type: "range", min: "-1", max: "1", step: "0.01", value: String(m.balance ?? 0), className: "bal" });
    bal.setAttribute("aria-label", `${d.title ?? "deck " + d.id} pan`);
    let bTimer: ReturnType<typeof setTimeout> | null = null;
    bal.addEventListener("pointerdown", () => { mixerDragging = true; });
    bal.addEventListener("input", () => {
      if (bTimer) clearTimeout(bTimer);
      bTimer = setTimeout(() => void apiCmd({ cmd: "mixer", chain_id: d.id, balance: Number(bal.value) }), 60);
    });
    bal.addEventListener("dblclick", () => {
      bal.value = "0";
      void apiCmd({ cmd: "mixer", chain_id: d.id, balance: 0 });
    });
    strips.append(h("div", { class: "strip" },
      h("div", { class: "strip-name" }, d.title || `Deck ${d.id}`),
      h("div", { class: "strip-inst" }, syn?.name || "—"),
      fader,
      levelText,
      bal,
      h("div", { class: "strip-btns" },
        h("button", {
          class: "btn tiny" + (m.mute ? " on" : ""), type: "button",
          "aria-pressed": m.mute ? "true" : "false", title: "mute",
          onclick: () => apiCmd({ cmd: "mixer", chain_id: d.id, mute: !m.mute }).then(refresh),
        }, "M"),
        h("button", {
          class: "btn tiny" + (m.solo ? " on" : ""), type: "button",
          "aria-pressed": m.solo ? "true" : "false", title: "solo",
          onclick: () => apiCmd({ cmd: "mixer", chain_id: d.id, solo: !m.solo }).then(refresh),
        }, "S"),
      )));
  }
  return strips;
}

function renderMixer(): void {
  const ov = $opt("#mixer-overlay");
  if (!ov || ov.classList.contains("hidden")) return;
  ov.innerHTML = "";
  const panel = h("div", { class: "modal" });
  panel.append(h("div", { class: "modal-head" },
    h("b", {}, "Mixer"),
    h("span", { class: "spacer" }),
    h("button", { class: "btn", onclick: () => ov.classList.add("hidden") }, "close")));
  panel.append(mixerStrips());
  ov.append(panel);
}

let mixerDragging = false;
let mobileMixSig = "";
function renderMobileMix(force = false): void {
  if (!isCompact() || app.mtab !== "mix") return;
  const body = $opt("#m-mix-body");
  if (!body) return;
  if (mixerDragging && !force) return;
  const sig = JSON.stringify(decks().map((d) => [d.id, d.title, synthOf(d)?.name, d.mixer?.level, d.mixer?.balance, d.mixer?.mute, d.mixer?.solo]));
  if (!force && sig === mobileMixSig) return;
  mobileMixSig = sig;
  body.innerHTML = "";
  if (!decks().length) {
    body.append(h("div", { class: "m-empty" }, "No decks yet — open the deck picker to add one"));
    return;
  }
  body.append(mixerStrips());
}

function latencyText(s: Stats): string {
  const ctx = app.monitor.ctx;
  const base = (ctx?.baseLatency ?? 0) * 1000;
  const out = app.monitor.outLatencyMs();
  const total = (s.bufferMs + out).toFixed(0);
  return `${total}ms (${s.bufferMs.toFixed(0)} buf + ${base.toFixed(0)} base + ${(out - base).toFixed(0)} device)` +
    (s.underruns ? ` · ${s.underruns} underrun${s.underruns === 1 ? "" : "s"}` : "");
}

function renderScreenBar(): void {
  const m = $opt("#monitor");
  if (m) {
    m.classList.toggle("on", app.monitor.on);
    m.textContent = app.monitor.on ? "🔊 monitor" : "🔇 monitor";
  }
  const lat = $opt("#latency");
  if (lat) lat.textContent = app.monitor.on ? latencyText(app.monitor.stats) : "";
  const bm = $opt("#bufmode") as HTMLSelectElement | null;
  if (bm) bm.value = app.monitor.mode;

  // Compact monitor pill + sheet (synced with the desktop controls above).
  const mp = $opt("#m-monitor-pill");
  if (mp) {
    mp.classList.toggle("on", app.monitor.on);
    const total = Math.round(app.monitor.stats.bufferMs + app.monitor.outLatencyMs());
    const txt = $opt("#m-mon-text");
    if (txt) txt.textContent = app.monitor.on ? `${total}ms` : "off";
    const ico = $opt("#m-mon-icon");
    if (ico) ico.textContent = app.monitor.on ? "🔊" : "🔇";
    mp.title = app.monitor.on ? latencyText(app.monitor.stats) : "monitor off — tap for settings";
  }
  const sheetLat = $opt("#m-sheet-mon-latency");
  if (sheetLat) sheetLat.textContent = app.monitor.on ? latencyText(app.monitor.stats) : "monitor is off";
  const sheetBm = $opt("#m-sheet-bufmode") as HTMLSelectElement | null;
  if (sheetBm) sheetBm.value = app.monitor.mode;
  const sheetToggle = $opt("#m-sheet-mon-toggle");
  if (sheetToggle) {
    sheetToggle.classList.toggle("on", app.monitor.on);
    sheetToggle.textContent = app.monitor.on ? "🔊 monitor on — tap to mute" : "🔇 monitor off — tap to listen";
  }
  const sheetOut = $opt("#m-sheet-outdev") as HTMLSelectElement | null;
  const deskOut = $opt("#outdev") as HTMLSelectElement | null;
  if (sheetOut && deskOut && sheetOut.options.length !== deskOut.options.length) {
    sheetOut.innerHTML = deskOut.innerHTML;
    sheetOut.value = deskOut.value;
  }
}

// ---------------------------------------------------------------------------
// Overlays: instrument browser, preset browser

interface RouteRule { dev: number; lo: number; hi: number; chan: number }

async function buildDeviceRows(dev: PhysicalDevice, afterApply: () => void | Promise<void>): Promise<HTMLElement[]> {
  const routes = ((await (await fetch("/api/routes")).json()) as { routes?: RouteRule[] }).routes ?? [];
  const ds = decks();
  return dev.zmips.map((z, i) => {
    const cap = dev.caps[i];               // bridge capture index for this port
    const rule = routes.find((r) => r.dev === cap);
    const follows = !!app.devFollow[z];
    const sel = h("select", { class: "btn" },
      h("option", { value: "native", selected: !rule && !follows ? "" : null }, "by MIDI channel"),
      h("option", { value: "follow", selected: follows ? "" : null }, "follow focus"),
      ...ds.map((d) => h("option", {
        value: "deck:" + d.midi_chan,
        selected: rule && rule.chan === d.midi_chan ? "" : null,
      }, "→ " + (d.title ?? `Deck ${d.id}`))));
    const lo = h("input", { class: "seq-note", type: "number", min: 0, max: 127, value: rule?.lo ?? 0, title: "lowest note" });
    const hi = h("input", { class: "seq-note", type: "number", min: 0, max: 127, value: rule?.hi ?? 127, title: "highest note" });
    const apply = async (): Promise<void> => {
      const v = (sel as HTMLSelectElement).value;
      if (v.startsWith("deck:")) {
        const chan = Number(v.split(":")[1]);
        await fetch("/api/routes", {
          method: "POST", headers: { "content-type": "application/json" },
          body: JSON.stringify({ dev: cap, chan, lo: Number((lo as HTMLInputElement).value) || 0, hi: Number((hi as HTMLInputElement).value) || 127 }),
        });
        await apiCmd({ cmd: "unroute", zmip: z, route: false });   // bridge plays it now
        delete app.devFollow[z];
        await apiCmd({ cmd: "follow", on: false, zmip: z });
      } else if (v === "follow") {
        await fetch("/api/routes", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ dev: cap, clear: true }) });
        await apiCmd({ cmd: "unroute", zmip: z, route: true });
        app.devFollow[z] = true;
        await apiCmd({ cmd: "follow", on: true, zmip: z });
      } else {
        await fetch("/api/routes", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ dev: cap, clear: true }) });
        await apiCmd({ cmd: "unroute", zmip: z, route: true });
        delete app.devFollow[z];
        await apiCmd({ cmd: "follow", on: false, zmip: z });
      }
      localStorage.setItem("devFollow", JSON.stringify(app.devFollow));
      await afterApply();
    };
    sel.addEventListener("change", () => void apply());
    return h("div", { class: "dev-row" },
      h("span", { class: "bi-name" }, `${dev.name}${dev.zmips.length > 1 ? ` · port ${i + 1}` : ""}`),
      sel,
      h("span", { class: "range" }, "notes ", lo, "–", hi, h("button", { class: "mini", onclick: () => void apply() }, "apply")));
  });
}

async function openDeviceSheet(dev: PhysicalDevice): Promise<void> {
  if (isLaunchpadName(dev.name)) {
    // Launchpads are owned by the Rust surface: the browser must not re-route
    // them back into the chains or hand them to another ctrldev driver.
    const ov = overlay("browser-overlay");
    ov.append(h("div", { class: "modal" },
      h("div", { class: "modal-head" },
        h("b", {}, dev.name),
        h("span", { class: "spacer" }),
        h("button", { class: "btn", onclick: () => closeOverlay("browser-overlay") }, "close")),
      h("div", { class: "hint" },
        "Owned by the Rust Launchpad surface (headless): pads play the armed deck; Session/Note/Custom switch stepper/notes/roll. Use the pads view or /api/lp/state to inspect it.")));
    return;
  }
  const ov = overlay("browser-overlay");
  const rows = await buildDeviceRows(dev, () => { closeOverlay("browser-overlay"); renderInputChips(); });
  const modal = h("div", { class: "modal" },
    h("div", { class: "modal-head" },
      h("b", {}, dev.name),
      h("span", { class: "spacer" }),
      h("button", { class: "btn", onclick: () => closeOverlay("browser-overlay") }, "close")),
    h("div", { class: "hint" },
      "Assign this controller to a deck (its notes are translated to that deck's channel, any note or CC, optionally only a note range for splits), make it follow the focused deck, or leave it on Zynthian's channel routing."),
    h("div", { class: "browser-list one" }, rows));
  ov.append(modal);
}

function overlay(id: string): HTMLElement {
  let el = $("#" + id);
  if (!el) { el = h("div", { id, class: "overlay" }); document.body.append(el); }
  el.classList.remove("hidden");
  el.innerHTML = "";
  return el;
}

function closeOverlay(id: string): void { $opt("#" + id)?.classList.add("hidden"); }

async function openEngines(deck: Deck | null): Promise<void> {
  const ov = overlay("browser-overlay");
  const head = h("div", { class: "modal-head" },
    h("b", {}, deck ? `Instrument for ${deck.title ?? "deck " + deck.id}` : "New deck — pick an instrument"),
    h("span", { class: "spacer" }),
    h("button", { class: "btn", onclick: () => closeOverlay("browser-overlay") }, "close"));
  const search = h("input", { class: "search", placeholder: "search instruments…" }) as HTMLInputElement;
  const list = h("div", { class: "browser-list" });
  const modal = h("div", { class: "modal" }, head, search, list);
  ov.append(modal);

  setStatus("loading engines…");
  await apiCmd({ cmd: "engines" });
  const cat = await apiCatalog("engines");
  const engines = (cat.engines ?? []).filter((e) => /Synth|Sampler|Special/i.test(e.type ?? "") || e.type === "MIDI Synth");
  const draw = (): void => {
    const q = search.value.toLowerCase();
    list.innerHTML = "";
    for (const e of engines) {
      if (q && !(e.name || "").toLowerCase().includes(q) && !(e.cat || "").toLowerCase().includes(q)) continue;
      list.append(h("button", {
        class: "browser-item",
        onclick: async () => {
          closeOverlay("browser-overlay");
          setStatus("loading instrument…");
          const res = await apiCmd(deck
            ? { cmd: "set_engine", chain_id: deck.id, engine: e.code }
            : { cmd: "add_chain", engine: e.code });
          if (!deck && res.zynthian) app.z = res.zynthian;
          setStatus("ready", "ok");
          await refresh();
        },
      }, h("span", { class: "bi-name" }, e.name || e.code),
         h("span", { class: "bi-cat" }, e.cat || e.type || "")));
    }
  };
  search.addEventListener("input", draw);
  draw();
  search.focus();
}

async function openPresets(deck: Deck): Promise<void> {
  const syn = synthOf(deck);
  if (!syn) return openEngines(deck);
  const ov = overlay("browser-overlay");
  const head = h("div", { class: "modal-head" },
    h("b", {}, `Presets — ${syn.name}`),
    h("span", { class: "spacer" }),
    h("button", { class: "btn", onclick: () => closeOverlay("browser-overlay") }, "close"));
  const banksEl = h("div", { class: "banks" });
  const list = h("div", { class: "browser-list" });
  const modal = h("div", { class: "modal split" }, head, h("div", { class: "cols" }, banksEl, list));
  ov.append(modal);

  setStatus("loading banks…");
  await apiCmd({ cmd: "banks", chain_id: deck.id });
  const bcat = await apiCatalog("banks");
  const banks = bcat.banks ?? [];
  let curBank = 0;

  const loadBank = async (i: number): Promise<void> => {
    curBank = i;
    for (const b of Array.from(banksEl.children)) b.classList.toggle("on", Number((b as HTMLElement).dataset.i) === i);
    setStatus("loading presets…");
    await apiCmd({ cmd: "presets", chain_id: deck.id, bank: i });
    const pcat = await apiCatalog("presets");
    list.innerHTML = "";
    for (const p of pcat.presets ?? []) {
      list.append(h("button", {
        class: "browser-item",
        onclick: async () => {
          closeOverlay("browser-overlay");
          await apiCmd({ cmd: "set_preset", chain_id: deck.id, bank: curBank, index: p.index });
          await refresh();
        },
      }, p.name));
    }
    setStatus("ready", "ok");
  };
  banks.forEach((b) => banksEl.append(h("button", {
    class: "browser-chip", "data-i": b.index,
    onclick: () => void loadBank(b.index),
  }, b.name)));
  await loadBank(Math.min(syn.preset ? 0 : 0, Math.max(0, banks.length - 1)));
}

// ---------------------------------------------------------------------------
// Snapshots + ZS3 panel (state_manager orchestration via /api/snapshots* and
// /api/zs3/*; see src/snapshot_api.rs).  Opened from the top bar; snapshot
// load and overwrite confirm inline (destructive), ZS3 recalls act directly.

export interface SnapZs3 {
  id: string;
  title: string;
  index: number;
}

export interface SnapView {
  snapshots: string[];
  current: string | null;
  zs3: SnapZs3[];
  current_zs3: string | null;
}

interface SnapReply extends Partial<SnapView> {
  ok?: boolean;
  error?: string;
  saved?: string;
  loaded?: string;
  saved_zs3?: string;
  loaded_zs3?: string;
  title?: string;
  changed?: boolean;
  message?: string;
}

interface SnapUi {
  view: SnapView | null;
  busy: boolean;
  error: string | null;
  notice: string | null;
  pendingLoad: string | null;
  pendingOverwrite: string | null;
  saveName: string;
  zs3Title: string;
}

const snap: SnapUi = {
  view: null,
  busy: false,
  error: null,
  notice: null,
  pendingLoad: null,
  pendingOverwrite: null,
  saveName: "",
  zs3Title: "",
};

const SNAP_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9 ._-]{0,63}\.zss$/;

async function snapRequest(path: string, body?: unknown): Promise<SnapReply> {
  try {
    const init: RequestInit = body === undefined
      ? { method: "GET" }
      : { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) };
    const res = await fetch(path, init);
    let data: SnapReply;
    try {
      data = (await res.json()) as SnapReply;
    } catch {
      data = { ok: false, error: `HTTP ${res.status}` };
    }
    if (!res.ok || data.ok === false) {
      return { ...data, ok: false, error: data.error ?? `HTTP ${res.status}` };
    }
    return data;
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : "box unreachable" };
  }
}

/** Apply a reply's snapshot view (if present) and error; true when ok. */
function applySnapReply(r: SnapReply): boolean {
  if (r.ok === false) {
    snap.error = r.error ?? "request failed";
    return false;
  }
  if (Array.isArray(r.snapshots)) {
    snap.view = {
      snapshots: r.snapshots,
      current: r.current ?? null,
      zs3: r.zs3 ?? [],
      current_zs3: r.current_zs3 ?? null,
    };
  }
  snap.error = null;
  return true;
}

function snapZs3Title(id: string): string {
  const z = snap.view?.zs3.find((x) => x.id === id);
  return z?.title || id;
}

/** After a snapshot/ZS3 restore the engine and deck view may have changed. */
async function syncAfterRestore(): Promise<void> {
  invalidateSoundPresets();
  invalidateSoundFx();
  app.soundEngineMode = "presets";
  app.selectedProc = null;
  await refresh();
  await seq.refreshState();
  await refreshLp();
}

async function reloadSnapshots(): Promise<void> {
  const r = await snapRequest("/api/snapshots");
  applySnapReply(r);
}

async function snapDoSave(name: string, overwrite: boolean): Promise<void> {
  snap.busy = true;
  snap.error = null;
  snap.notice = null;
  snap.pendingOverwrite = null;
  renderSnapshots();
  const r = await snapRequest("/api/snapshots/save", { name, overwrite });
  snap.busy = false;
  if (applySnapReply(r)) {
    snap.saveName = "";
    snap.notice = `saved ${r.saved ?? name}`;
  }
  renderSnapshots();
}

function snapStartSave(): void {
  const raw = snap.saveName.trim();
  if (!raw) {
    snap.error = "enter a snapshot name";
    snap.notice = null;
    renderSnapshots();
    return;
  }
  const name = raw.endsWith(".zss") ? raw : `${raw}.zss`;
  if (!SNAP_NAME_RE.test(name) || name.includes("..")) {
    snap.error = "invalid name: letters, digits, space, . _ - only (max 64 chars, .zss)";
    snap.notice = null;
    renderSnapshots();
    return;
  }
  snap.saveName = name;
  if ((snap.view?.snapshots ?? []).includes(name)) {
    snap.pendingOverwrite = name;
    snap.error = null;
    snap.notice = null;
    renderSnapshots();
    return;
  }
  void snapDoSave(name, false);
}

async function snapDoLoad(name: string): Promise<void> {
  snap.busy = true;
  snap.error = null;
  snap.notice = null;
  snap.pendingLoad = null;
  renderSnapshots();
  const r = await snapRequest("/api/snapshots/load", { name });
  snap.busy = false;
  if (applySnapReply(r)) snap.notice = `loaded ${r.loaded ?? name}`;
  renderSnapshots();
  await syncAfterRestore();
}

async function snapZs3Save(): Promise<void> {
  const title = snap.zs3Title.trim();
  snap.busy = true;
  snap.error = null;
  snap.notice = null;
  renderSnapshots();
  const r = await snapRequest("/api/zs3/save", title ? { title } : {});
  snap.busy = false;
  if (applySnapReply(r)) {
    snap.zs3Title = "";
    const id = r.saved_zs3 ?? "";
    snap.notice = `saved ZS3 ${id}${r.title ? ` (${r.title})` : ""}`;
  }
  renderSnapshots();
}

async function snapZs3Load(id: string): Promise<void> {
  const title = snapZs3Title(id);
  snap.busy = true;
  snap.error = null;
  snap.notice = null;
  renderSnapshots();
  const r = await snapRequest("/api/zs3/load", { id });
  snap.busy = false;
  const ok = applySnapReply(r);
  if (ok) snap.notice = `loaded ZS3 ${title}`;
  renderSnapshots();
  if (ok) await syncAfterRestore();
}

async function snapZs3Step(forward: boolean): Promise<void> {
  snap.busy = true;
  snap.error = null;
  snap.notice = null;
  renderSnapshots();
  const r = await snapRequest(forward ? "/api/zs3/next" : "/api/zs3/prev", {});
  snap.busy = false;
  const ok = applySnapReply(r);
  if (ok) {
    if (r.changed === false) {
      snap.notice = r.message ?? (forward ? "no next ZS3" : "no previous ZS3");
    } else {
      const id = r.loaded_zs3 ?? snap.view?.current_zs3 ?? "";
      snap.notice = `loaded ZS3 ${snapZs3Title(id)}`;
    }
  }
  renderSnapshots();
  if (ok && r.changed !== false) await syncAfterRestore();
}

function buildSnapshotsBody(): HTMLElement {
  const view = snap.view;
  const disabled = snap.busy ? "" : null;

  const body = h("div", { class: "snap-body" });
  if (snap.error) body.append(h("div", { class: "snap-msg err" }, snap.error));
  else if (snap.notice) body.append(h("div", { class: "snap-msg ok" }, snap.notice));

  // --- current snapshot + save -------------------------------------------
  const saveSection = h("div", { class: "snap-section" });
  saveSection.append(h("div", { class: "snap-sec-head" },
    h("b", {}, "Current"),
    h("span", { class: "spacer" }),
    h("span", { class: "snap-current", id: "snap-current" }, view?.current || "(none)")));
  if (snap.pendingOverwrite) {
    saveSection.append(h("div", { class: "snap-save-row" },
      h("span", { class: "snap-warn" }, `${snap.pendingOverwrite} exists — overwrite?`),
      h("button", {
        id: "snap-overwrite-btn", class: "btn danger", disabled,
        onclick: () => { const n = snap.pendingOverwrite; if (n) void snapDoSave(n, true); },
      }, "overwrite"),
      h("button", {
        id: "snap-cancel-btn", class: "btn", disabled,
        onclick: () => { snap.pendingOverwrite = null; renderSnapshots(); },
      }, "cancel")));
  } else {
    saveSection.append(h("div", { class: "snap-save-row" },
      h("input", {
        id: "snap-save-name", type: "text", placeholder: "name.zss", autocomplete: "off",
        spellcheck: "false", value: snap.saveName,
        oninput: (e: Event) => { snap.saveName = (e.target as HTMLInputElement).value; },
      }),
      h("button", { id: "snap-save-btn", class: "btn", disabled, onclick: () => snapStartSave() }, "save snapshot")));
  }
  body.append(saveSection);

  // --- snapshot list ------------------------------------------------------
  const listSection = h("div", { class: "snap-section" });
  listSection.append(h("div", { class: "snap-sec-head" },
    h("b", {}, "Snapshots"),
    h("span", { class: "hint" }, "load replaces the current state (including the sequencer)")));
  const list = h("div", { id: "snap-list", class: "snap-list" });
  const snaps = view?.snapshots ?? [];
  if (!snaps.length) list.append(h("div", { class: "hint" }, snap.busy ? "loading…" : "no user snapshots found"));
  for (const name of snaps) {
    const isCurrent = name === view?.current;
    const row = h("div", { class: "snap-row" + (isCurrent ? " current" : ""), "data-snapshot": name });
    row.append(h("span", { class: "snap-name" }, name,
      isCurrent ? h("span", { class: "snap-badge" }, "current") : null));
    if (snap.pendingLoad === name) {
      row.append(h("div", { class: "snap-actions" },
        h("span", { class: "snap-warn" }, "replace current state?"),
        h("button", {
          class: "btn tiny danger snap-confirm-load", "data-snapshot": name, disabled,
          onclick: () => { void snapDoLoad(name); },
        }, "confirm load"),
        h("button", {
          class: "btn tiny snap-cancel-load", disabled,
          onclick: () => { snap.pendingLoad = null; renderSnapshots(); },
        }, "cancel")));
    } else {
      row.append(h("div", { class: "snap-actions" },
        h("button", {
          class: "btn tiny snap-load", "data-snapshot": name, disabled,
          onclick: () => {
            snap.pendingLoad = name;
            snap.pendingOverwrite = null;
            snap.error = null;
            snap.notice = null;
            renderSnapshots();
          },
        }, "load")));
    }
    list.append(row);
  }
  listSection.append(list);
  body.append(listSection);

  // --- ZS3 ----------------------------------------------------------------
  const zsec = h("div", { class: "snap-section" });
  const curZs3 = view?.current_zs3 ? snapZs3Title(view.current_zs3) : "base state (zs3-0)";
  zsec.append(h("div", { class: "snap-sec-head" },
    h("b", {}, "ZS3"),
    h("span", { class: "hint" }, "sub-snapshots live in the current snapshot — save the snapshot to keep them"),
    h("span", { class: "spacer" }),
    h("span", { class: "snap-current", id: "zs3-current" }, curZs3)));
  const zlist = view?.zs3 ?? [];
  zsec.append(h("div", { class: "snap-zs3-row" },
    h("button", {
      id: "zs3-prev", class: "btn tiny", title: "previous ZS3",
      disabled: snap.busy || !zlist.length ? "" : null,
      onclick: () => { void snapZs3Step(false); },
    }, "◀ prev"),
    h("button", {
      id: "zs3-next", class: "btn tiny", title: "next ZS3",
      disabled: snap.busy || !zlist.length ? "" : null,
      onclick: () => { void snapZs3Step(true); },
    }, "next ▶"),
    h("input", {
      id: "zs3-title", type: "text", placeholder: "title (optional)", autocomplete: "off",
      value: snap.zs3Title,
      oninput: (e: Event) => { snap.zs3Title = (e.target as HTMLInputElement).value; },
    }),
    h("button", { id: "zs3-save-btn", class: "btn", disabled, onclick: () => { void snapZs3Save(); } }, "save ZS3")));
  const zrows = h("div", { id: "zs3-list", class: "snap-list" });
  if (!zlist.length) zrows.append(h("div", { class: "hint" }, "no ZS3 yet"));
  for (const z of zlist) {
    const isCur = z.id === view?.current_zs3;
    const row = h("div", { class: "snap-row" + (isCur ? " current" : ""), "data-zs3": z.id });
    row.append(h("span", { class: "snap-name" }, `${z.index + 1}. ${z.title}`,
      h("span", { class: "snap-id" }, z.id),
      isCur ? h("span", { class: "snap-badge" }, "current") : null));
    row.append(h("div", { class: "snap-actions" },
      h("button", {
        class: "btn tiny zs3-load", "data-zs3": z.id, disabled,
        onclick: () => { void snapZs3Load(z.id); },
      }, "load")));
    zrows.append(row);
  }
  zsec.append(zrows);
  body.append(zsec);

  return body;
}

function renderSnapshots(): void {
  if (!isCompact()) {
    const ov = $opt("#snap-overlay");
    if (ov && !ov.classList.contains("hidden")) {
      ov.innerHTML = "";
      const head = h("div", { class: "modal-head" },
        h("b", {}, "Snapshots"),
        h("span", { class: "spacer" }),
        h("button", { class: "btn", onclick: () => closeSnapshots() }, "close"));
      ov.append(h("div", { class: "modal snap-modal" }, head, buildSnapshotsBody()));
    }
    return;
  }
  if (app.mtab === "more" && app.morePage === "snapshots") {
    const mb = $opt("#m-more-body");
    if (mb) {
      mb.innerHTML = "";
      mb.append(buildSnapshotsBody());
    }
  }
}

async function openSnapshotsPage(): Promise<void> {
  snap.error = null;
  snap.notice = null;
  snap.pendingLoad = null;
  snap.pendingOverwrite = null;
  snap.busy = true;
  renderSnapshots();
  await reloadSnapshots();
  snap.busy = false;
  renderSnapshots();
}

async function openSnapshots(): Promise<void> {
  if (isCompact()) {
    goRoute({ tab: "more", sound: app.soundTab, page: "snapshots" }, true);
    return;
  }
  overlay("snap-overlay");
  snap.error = null;
  snap.notice = null;
  snap.pendingLoad = null;
  snap.pendingOverwrite = null;
  snap.busy = true;
  renderSnapshots();
  await reloadSnapshots();
  snap.busy = false;
  renderSnapshots();
}

function closeSnapshots(): void {
  closeOverlay("snap-overlay");
  snap.pendingLoad = null;
  snap.pendingOverwrite = null;
  snap.error = null;
  snap.notice = null;
}

// ---------------------------------------------------------------------------
// Compact (mobile) shell — one function per screen, bottom tabs, sheets

type RouteState = { tab: MTab; sound: SoundTab; page: string };
type HistState = { app?: boolean; from?: string; msheet?: string };
const histState = (): HistState | null => history.state as HistState | null;

let mSheet: "decks" | "monitor" | "lphelp" | null = null;
let deckRenameId: number | null = null;
let deckRenameValue = "";
let deckRenameError: string | null = null;
let deckDeleteId: number | null = null;

function currentRoute(): RouteState {
  return {
    tab: app.mtab,
    sound: app.soundTab,
    page: app.mtab === "more" ? app.morePage : "root",
  };
}

function routeHash(r: RouteState): string {
  if (r.tab === "sound") return `#/sound/${r.sound}`;
  if (r.tab === "more") {
    if (r.page.startsWith("device:")) return `#/more/device/${encodeURIComponent(r.page.slice(7))}`;
    if (r.page && r.page !== "root") return `#/more/${encodeURIComponent(r.page)}`;
    return "#/more";
  }
  return `#/${r.tab}`;
}

function parseRouteHash(hash: string): RouteState {
  const parts = hash.replace(/^#\/?/, "").split("/").filter(Boolean).map((p) => {
    try { return decodeURIComponent(p); } catch { return p; }
  });
  const head = parts[0] ?? "play";
  const tab: MTab = head === "sound" || head === "seq" || head === "mix" || head === "more" ? head : "play";
  let sound: SoundTab = "presets";
  if (tab === "sound") {
    const s = parts[1];
    if (s === "params" || s === "fx" || s === "presets") sound = s;
  }
  let page = "root";
  if (tab === "more") {
    if (parts[1] === "snapshots" || parts[1] === "screen" || parts[1] === "devices" || parts[1] === "about") page = parts[1];
    else if (parts[1] === "device" && parts[2]) page = "device:" + parts[2];
  }
  return { tab, sound, page };
}

function syncNavDom(): void {
  document.body.dataset.mtab = app.mtab;
  for (const b of Array.from(document.querySelectorAll<HTMLButtonElement>("#m-nav button[data-mtab]"))) {
    const on = b.dataset.mtab === app.mtab;
    b.setAttribute("aria-selected", on ? "true" : "false");
    b.classList.toggle("on", on);
  }
}

function applyRoute(r: RouteState): void {
  const prevTab = app.mtab;
  const prevPage = app.morePage;
  app.mtab = r.tab;
  if (r.tab === "sound") app.soundTab = r.sound;
  if (r.tab === "more") app.morePage = r.page;
  syncNavDom();
  if (prevTab === "play" && app.mtab !== "play") keyboard?.releaseAll();
  if (isCompact()) {
    const wantVnc = app.mtab === "more" && app.morePage === "screen";
    const vncOn = document.body.dataset.vnc === "1";
    if (wantVnc && !vncOn) toggleVnc(true);
    else if (!wantVnc && vncOn) toggleVnc(false);
  }
  renderMobileHeader();
  if (app.mtab === "sound") renderSound(true);
  else if (app.mtab === "play") requestAnimationFrame(() => keyboard?.resize());
  else if (app.mtab === "mix") renderMobileMix(true);
  else if (app.mtab === "more") {
    renderMore();
    if (app.morePage === "snapshots" && (prevTab !== "more" || prevPage !== "snapshots")) void openSnapshotsPage();
  } else if (app.mtab === "seq") renderSeq();
}

function goRoute(r: RouteState, push = true): void {
  if (!isCompact()) return;
  const hash = routeHash(r);
  const prev = location.hash || routeHash(currentRoute());
  if (push) history.pushState({ app: true, from: prev }, "", hash);
  else history.replaceState({ app: true, from: prev }, "", hash);
  applyRoute(r);
}

function moreGo(page: string): void {
  goRoute({ tab: "more", sound: app.soundTab, page }, true);
}

function goParentRoute(): void {
  const parent = app.mtab === "more" && app.morePage.startsWith("device:") ? "devices" : "root";
  const parentHash = routeHash({ tab: "more", sound: app.soundTab, page: parent });
  if (histState()?.from === parentHash) {
    history.back();
    return;
  }
  goRoute({ tab: "more", sound: app.soundTab, page: parent }, false);
}

function navigateFromSheet(r: RouteState): void {
  mSheet = null;
  $opt("#m-sheet")?.classList.add("hidden");
  const hash = routeHash(r);
  history.replaceState({ app: true, from: location.hash }, "", hash);
  applyRoute(r);
}

function initMobileRouting(): void {
  if (!isCompact()) return;
  const r = parseRouteHash(location.hash || "#/play");
  history.replaceState({ app: true }, "", routeHash(r));
  applyRoute(r);
}

function handleCompactChange(): void {
  if (!isCompact()) {
    if (mSheet) {
      mSheet = null;
      $opt("#m-sheet")?.classList.add("hidden");
    }
    if (document.body.dataset.vnc === "1") toggleVnc(false);
    render();
    return;
  }
  for (const id of ["browser-overlay", "mixer-overlay", "snap-overlay"]) closeOverlay(id);
  const r = parseRouteHash(location.hash || "#/play");
  history.replaceState({ app: true }, "", routeHash(r));
  applyRoute(r);
}

function renderMobile(): void {
  renderMobileHeader();
  if (!isCompact()) return;
  if (app.mtab === "sound") renderSound();
  else if (app.mtab === "mix") renderMobileMix();
  else if (app.mtab === "more") renderMore();
}

function renderMobileHeader(): void {
  const label = $opt("#m-deck-label");
  const dot = $opt("#m-deck-dot");
  const d = focusedDeck();
  const syn = synthOf(d);
  if (label) label.textContent = d ? `${d.title || "Deck " + d.id}${syn && syn.name !== (d.title ?? "") ? " · " + syn.name : ""}` : "no deck";
  if (dot) {
    const idx = d ? Math.max(0, decks().findIndex((x) => x.id === d.id)) : 0;
    dot.style.background = d ? deckCol(idx).hex : "#39414f";
    dot.classList.toggle("hit", !!d && (app.activity[d.id] ?? 0) > Date.now() - 200);
    dot.style.boxShadow = d && (app.activity[d.id] ?? 0) > Date.now() - 200 ? "0 0 4px " + deckCol(idx).hex : "";
  }
  const armed = $opt("#lp-armed");
  if (armed) {
    const connected = (app.lp.devices ?? []).length > 0;
    armed.classList.toggle("offline", !connected);
    if (app.surface === "pads") {
      const title = app.lp.armedTitle || armedDeck()?.title || (app.lp.armedDeck != null ? `Deck ${app.lp.armedDeck}` : "—");
      armed.textContent = connected
        ? `Launchpad connected · pads play ${title} (ch ${app.lp.armedChan})`
        : `No Launchpad detected on USB — plug it in · touch mirror plays ${title} (ch ${app.lp.armedChan})`;
    } else {
      armed.textContent = "";
    }
  }
}

// ---- bottom sheets (deck picker + monitor settings) -----------------------

function openMobileSheet(kind: "decks" | "monitor" | "lphelp"): void {
  if (!isCompact()) return;
  if (kind === "decks") {
    deckRenameId = null;
    deckRenameError = null;
    deckDeleteId = null;
  }
  mSheet = kind;
  history.pushState({ app: true, msheet: kind }, "", location.href);
  renderMobileSheet();
}

function renderMobileSheet(): void {
  const el = $opt("#m-sheet");
  const title = $opt("#m-sheet-title");
  const body = $opt("#m-sheet-body");
  if (!el || !title || !body || !mSheet) return;
  body.innerHTML = "";
  if (mSheet === "decks") {
    title.textContent = "Decks";
    renderDeckSheetBody(body);
  } else if (mSheet === "lphelp") {
    title.textContent = "Launchpad";
    body.append(lpHelpBody());
  } else {
    title.textContent = "Monitor";
    renderMonitorSheetBody(body);
  }
  el.classList.remove("hidden");
}

function closeMobileSheet(opts: { fromPop?: boolean } = {}): void {
  const was = mSheet;
  mSheet = null;
  $opt("#m-sheet")?.classList.add("hidden");
  if (!was) return;
  if (!opts.fromPop && histState()?.msheet) history.back();
}

function dismissSheetForAction(): void {
  mSheet = null;
  $opt("#m-sheet")?.classList.add("hidden");
  if (histState()?.msheet) history.replaceState({ app: true }, "", location.href);
}

async function saveDeckRename(deck: Deck, onDone?: () => void): Promise<void> {
  const title = deckRenameValue.trim().slice(0, 64);
  if (!title) {
    deckRenameError = "Enter a name";
    renderMobileSheet();
    return;
  }
  try {
    await apiCmd({ cmd: "rename", chain_id: deck.id, title });
    deckRenameId = null;
    deckRenameError = null;
    await refresh();
    onDone?.();
    if (isCompact() && mSheet === "decks") renderMobileSheet();
  } catch (e) {
    const msg = e instanceof Error ? e.message : "rename failed";
    setStatus(msg, "err");
    deckRenameError = msg;
    if (isCompact()) renderMobileSheet();
  }
}

async function deleteDeck(deck: Deck): Promise<void> {
  try {
    setStatus("removing deck…");
    await apiCmd({ cmd: "remove_chain", chain_id: deck.id });
    deckDeleteId = null;
    deckRenameId = null;
    await refresh();
    const now = focusedDeck();
    if (now) {
      localStorage.setItem("focusDeck", String(now.id));
      void apiCmd({ cmd: "focus", chain_id: now.id });
    }
    setStatus("ready", "ok");
  } catch (e) {
    setStatus(e instanceof Error ? e.message : "remove deck failed", "err");
  }
  if (isCompact()) {
    renderMobileHeader();
    if (mSheet === "decks") renderMobileSheet();
  }
}

function openRenameDeckDialog(deck: Deck): void {
  const ov = overlay("browser-overlay");
  const input = h("input", { class: "search", type: "text", value: deck.title ?? "", maxlength: "64", placeholder: "deck name", autocomplete: "off" }) as HTMLInputElement;
  const err = h("div", { class: "snap-warn" });
  const save = async (): Promise<void> => {
    const title = input.value.trim().slice(0, 64);
    if (!title) { err.textContent = "Enter a name"; return; }
    try {
      await apiCmd({ cmd: "rename", chain_id: deck.id, title });
      closeOverlay("browser-overlay");
      await refresh();
    } catch (e) {
      err.textContent = e instanceof Error ? e.message : "rename failed";
    }
  };
  input.addEventListener("keydown", (ev: KeyboardEvent) => {
    if (ev.key === "Enter") { ev.preventDefault(); void save(); }
  });
  ov.append(h("div", { class: "modal" },
    h("div", { class: "modal-head" },
      h("b", {}, "Rename deck"),
      h("span", { class: "spacer" }),
      h("button", { class: "btn", onclick: () => closeOverlay("browser-overlay") }, "close")),
    input, err,
    h("div", { class: "snap-actions" },
      h("button", { class: "btn on", onclick: () => void save() }, "save"))));
  requestAnimationFrame(() => { input.focus(); input.select(); });
}

function openDeleteDeckDialog(deck: Deck): void {
  const ov = overlay("browser-overlay");
  ov.append(h("div", { class: "modal" },
    h("div", { class: "modal-head" },
      h("b", {}, "Remove deck?"),
      h("span", { class: "spacer" }),
      h("button", { class: "btn", onclick: () => closeOverlay("browser-overlay") }, "close")),
    h("div", { class: "hint" }, `Remove “${deck.title ?? "Deck " + deck.id}” and its instrument? This cannot be undone.`),
    h("div", { class: "snap-actions" },
      h("button", {
        class: "btn danger",
        onclick: () => { closeOverlay("browser-overlay"); void deleteDeck(deck); },
      }, "remove deck"))));
}

function renderDeckSheetBody(body: HTMLElement): void {
  const list = decks();
  body.append(h("div", { class: "hint" }, "Tap a deck to focus it. Presets, instrument, FX, rename and delete act on that deck."));
  if (!list.length) body.append(h("div", { class: "m-empty" }, "No decks yet — add one below"));
  list.forEach((d, di) => {
    const syn = synthOf(d);
    const fxs = fxOf(d);
    const focused = d.id === focusedDeck()?.id;
    if (deckRenameId === d.id) {
      const input = h("input", {
        class: "search", type: "text", placeholder: "deck name", autocomplete: "off",
        maxlength: "64", value: deckRenameValue,
      }) as HTMLInputElement;
      input.addEventListener("input", () => { deckRenameValue = input.value; deckRenameError = null; });
      input.addEventListener("keydown", (ev: KeyboardEvent) => {
        if (ev.key === "Enter") { ev.preventDefault(); void saveDeckRename(d); }
        else if (ev.key === "Escape") { ev.preventDefault(); ev.stopPropagation(); deckRenameId = null; deckRenameError = null; renderMobileSheet(); }
      });
      const row = h("div", { class: "m-deck-row focused" },
        input,
        h("div", { class: "m-deck-actions" },
          h("button", { class: "btn tiny on", type: "button", onclick: () => void saveDeckRename(d) }, "save"),
          h("button", {
            class: "btn tiny", type: "button",
            onclick: () => { deckRenameId = null; deckRenameError = null; renderMobileSheet(); },
          }, "cancel")));
      if (deckRenameError) row.append(h("div", { class: "snap-warn" }, deckRenameError));
      body.append(row);
      requestAnimationFrame(() => { input.focus(); input.select(); });
      return;
    }
    const main = h("button", {
      class: "m-deck-main", type: "button",
      onclick: () => { setFocus(d.id); closeMobileSheet(); },
    },
      h("span", { class: "name" },
        h("span", { class: "dot", style: `background:${deckCol(di).hex}` }),
        d.title || `Deck ${d.id}`),
      h("span", { class: "inst" }, syn ? (syn.preset ? `${syn.name} · ${syn.preset}` : syn.name) : "no instrument"),
      h("span", { class: "meta" }, `ch ${d.midi_chan ?? "—"}`,
        h("span", { class: "lvl" }, h("i", { style: `width:${Math.round((d.mixer?.level ?? 0) * 100)}%` }))),
    );
    let actions: HTMLElement;
    if (deckDeleteId === d.id) {
      actions = h("div", { class: "m-deck-actions m-deck-confirm" },
        h("span", { class: "snap-warn" }, `Delete ${d.title ?? "Deck " + d.id} and its instrument?`),
        h("span", { class: "m-spacer" }),
        h("button", { class: "btn tiny danger", type: "button", onclick: () => void deleteDeck(d) }, "confirm delete"),
        h("button", {
          class: "btn tiny", type: "button",
          onclick: () => { deckDeleteId = null; renderMobileSheet(); },
        }, "cancel"));
    } else {
      actions = h("div", { class: "m-deck-actions" },
        h("button", {
          class: "btn tiny", type: "button",
          onclick: () => {
            setFocus(d.id);
            app.soundEngineMode = "presets";
            app.soundTab = "presets";
            navigateFromSheet({ tab: "sound", sound: "presets", page: "root" });
          },
        }, "presets"),
        h("button", {
          class: "btn tiny", type: "button",
          onclick: () => {
            setFocus(d.id);
            app.soundTab = "presets";
            app.soundEngineMode = "engines";
            soundEngineList = null;
            soundEngineQuery = "";
            soundEngineError = null;
            soundEngineBuiltSig = "";
            navigateFromSheet({ tab: "sound", sound: "presets", page: "root" });
          },
        }, "instrument"),
        fxs.length ? h("button", {
          class: "btn tiny", type: "button",
          onclick: () => {
            setFocus(d.id);
            app.soundTab = "fx";
            navigateFromSheet({ tab: "sound", sound: "fx", page: "root" });
          },
        }, "fx") : null,
        h("button", {
          class: "btn tiny", type: "button",
          onclick: () => {
            deckRenameId = d.id;
            deckRenameValue = d.title ?? "";
            deckRenameError = null;
            deckDeleteId = null;
            renderMobileSheet();
          },
        }, "rename"),
        h("button", {
          class: "btn tiny danger", type: "button",
          onclick: () => {
            deckDeleteId = d.id;
            deckRenameId = null;
            renderMobileSheet();
          },
        }, "delete"));
    }
    body.append(h("div", { class: "m-deck-row" + (focused ? " focused" : "") }, main, actions));
  });
  body.append(h("button", {
    class: "btn", type: "button",
    onclick: () => { deckRenameId = null; deckDeleteId = null; dismissSheetForAction(); void openEngines(null); },
  }, "＋ deck"));
}


function lpHelpBody(): HTMLElement {
  const box = h("div", { class: "lp-help" });
  const devices = app.lp.devices ?? [];
  if (!devices.length) {
    box.append(h("div", { class: "lp-card lp-warn" },
      h("h4", {}, "No Launchpad detected on USB"),
      h("div", { class: "lp-text" }, "Plug in your Launchpad X (or original Launchpad) with a USB data cable. It is detected automatically within ~2 seconds, including after unplug/replug. You can still tap the on-screen pads below — the mirror controls the same surface.")));
  } else {
    box.append(h("div", { class: "lp-card" },
      h("h4", {}, "Launchpad connected"),
      h("div", { class: "lp-state" }, devices.map((d) => h("span", { class: "lp-pill" }, `${d.name} · capture ${d.capture}`))),
      h("div", { class: "lp-text" }, app.lp.programmer ? "Programmer mode is on." : "Waiting for Programmer mode…")));
  }
  const armedTitle = app.lp.armedTitle || armedDeck()?.title || (app.lp.armedDeck != null ? `Deck ${app.lp.armedDeck}` : "none");
  const modeLabel = app.lp.padMode === "stepper" ? "Stepper" : app.lp.padMode === "notes" ? "Notes" : "Piano roll";
  box.append(h("div", { class: "lp-card" },
    h("h4", {}, "Right now"),
    h("div", { class: "lp-state" },
      h("span", { class: "lp-pill" }, `Mode: ${modeLabel}`),
      h("span", { class: "lp-pill" }, `Armed deck: ${armedTitle} (ch ${app.lp.armedChan})`),
      h("span", { class: "lp-pill" }, app.lp.padMode === "notes" ? `Scale: ${NOTE_NAMES[app.lp.root]} ${app.lp.scale}` : `Steps ${app.lp.padPage * 8 + 1}–${app.lp.padPage * 8 + 8}`),
      app.lp.mixFn !== "none" ? h("span", { class: "lp-pill" }, `Mixer: ${app.lp.mixFn}`) : null)));
  const section = (title: string, rows: [string, string][]): HTMLElement =>
    h("div", { class: "lp-card" },
      h("h4", {}, title),
      ...rows.map(([k, v]) => h("div", { class: "lp-row" },
        h("span", { class: "lp-key" }, k),
        h("span", { class: "lp-text" }, v))));
  box.append(section("Top row", [
    ["Session", "Stepper: rows are steps, columns are tracks/decks; tap a pad to toggle that step. ▲▼ = step page, ◄► = select armed deck."],
    ["Note", "Play the armed deck in the current scale. ▲▼ = octave, ◄► = root key. While the sequencer is running, played notes are captured into the armed deck's pattern at the current step."],
    ["Custom", "Piano roll: 8 pitches × 8 steps for the armed deck; tap a pad to toggle a note. ▲▼ = pitch window, ◄► = step page."],
    ["● Capture MIDI", "Start or stop the sequencer transport."],
  ]));
  box.append(section("Right column (printed top → bottom)", [
    ["Volume · Pan", "Switch the grid to per-track faders (press again to close)."],
    ["Send A · Send B", "Unavailable on this box (LED off)."],
    ["Stop Clip", "All notes off / panic."],
    ["Mute · Solo", "Bottom row of the grid toggles mute/solo per track (column = deck)."],
    ["Record Arm", "Bottom row of the grid selects the armed deck for Note and Piano-roll modes; it stays independent of the web UI's focused deck."],
  ]));
  box.append(h("div", { class: "lp-card" },
    h("h4", {}, "Good to know"),
    h("div", { class: "lp-text" }, "The on-screen pads in Play → Pads are a live mirror: tap any pad or border button to do exactly what pressing the hardware does."),
    h("div", { class: "lp-text" }, "The Launchpad is put into Programmer mode automatically; unplug/replug is detected and re-wired without restarting anything.")));
  return box;
}

function openLpHelp(): void {
  if (isCompact()) { openMobileSheet("lphelp"); return; }
  const ov = overlay("browser-overlay");
  ov.append(h("div", { class: "modal" },
    h("div", { class: "modal-head" },
      h("b", {}, "Launchpad help"),
      h("span", { class: "spacer" }),
      h("button", { class: "btn", onclick: () => closeOverlay("browser-overlay") }, "close")),
    lpHelpBody()));
}

function renderMonitorSheetBody(body: HTMLElement): void {
  body.append(h("button", {
    id: "m-sheet-mon-toggle", type: "button",
    class: "btn m-mon-toggle" + (app.monitor.on ? " on" : ""),
    onclick: () => { void app.monitor.toggle().then(renderScreenBar); },
  }, app.monitor.on ? "🔊 monitor on — tap to mute" : "🔇 monitor off — tap to listen"));
  body.append(h("div", { class: "m-sub", id: "m-sheet-mon-latency" },
    app.monitor.on ? latencyText(app.monitor.stats) : "monitor is off"));
  const grid = h("div", { class: "m-mon-grid" });
  const bufmode = h("select", { id: "m-sheet-bufmode" },
    ["auto", "low", "balanced", "safe"].map((m) => h("option", { value: m }, m))) as HTMLSelectElement;
  bufmode.value = app.monitor.mode;
  bufmode.addEventListener("change", () => {
    app.monitor.setMode(bufmode.value as MonitorMode);
    renderScreenBar();
  });
  grid.append(h("label", {}, "jitter buffer", bufmode));
  const deskOut = $opt("#outdev") as HTMLSelectElement | null;
  if (deskOut && deskOut.style.display !== "none") {
    const outSel = h("select", { id: "m-sheet-outdev" },
      Array.from(deskOut.options).map((o) => h("option", { value: o.value }, o.textContent ?? o.value))) as HTMLSelectElement;
    outSel.value = deskOut.value;
    outSel.addEventListener("change", () => {
      deskOut.value = outSel.value;
      void app.monitor.setSink(outSel.value);
    });
    grid.append(h("label", {}, "output device", outSel));
  }
  body.append(grid);
  body.append(h("div", { class: "m-sub" },
    "Latency is the measured jitter buffer plus the audio output base latency. Hardware MIDI is not affected by browser monitoring."));
}

// ---- Sound screen: Presets | Params | FX ----------------------------------

let seqClearArmed = false;
let seqClearTimer: ReturnType<typeof setTimeout> | null = null;

function resetSeqClear(): void {
  seqClearArmed = false;
  if (seqClearTimer) {
    clearTimeout(seqClearTimer);
    seqClearTimer = null;
  }
  const b = $opt("#seq-clear");
  if (b) {
    b.textContent = "clear";
    b.classList.remove("danger");
  }
}

function armSeqClear(): void {
  const b = $opt("#seq-clear");
  if (!b) return;
  if (seqClearArmed) {
    resetSeqClear();
    seq.clear();
    renderSeq();
    return;
  }
  seqClearArmed = true;
  b.textContent = "confirm clear?";
  b.classList.add("danger");
  if (seqClearTimer) clearTimeout(seqClearTimer);
  seqClearTimer = setTimeout(() => resetSeqClear(), 2600);
}

// Sound → Presets state
let soundPresetDeckId: number | null = null;
let soundPresetSynthName = "";
let soundPresetsBuiltSig = "";
let soundPresetToken = 0;
let soundPresetsLoading = false;
let soundPresetBanks: BankInfo[] = [];
let soundPresetList: PresetInfo[] = [];
let soundPresetBank = 0;
let soundPresetError: string | null = null;
let soundPresetQuery = "";
let soundEngineList: EngineInfo[] | null = null;
let soundEngineLoading = false;
let soundEngineError: string | null = null;
let soundEngineBuiltSig = "";
let soundEngineQuery = "";

function invalidateSoundPresets(): void {
  soundPresetToken++;
  soundPresetDeckId = null;
  soundPresetSynthName = "";
  soundPresetsBuiltSig = "";
  soundPresetsLoading = false;
  soundPresetBanks = [];
  soundPresetList = [];
  soundPresetBank = 0;
  soundPresetError = null;
  soundPresetQuery = "";
}

function syncSoundTabs(): void {
  for (const b of Array.from(document.querySelectorAll<HTMLButtonElement>("#m-sound [data-soundtab]"))) {
    const on = b.dataset.soundtab === app.soundTab;
    b.setAttribute("aria-selected", on ? "true" : "false");
    b.classList.toggle("on", on);
  }
}

function setSoundTab(t: SoundTab): void {
  app.soundTab = t;
  if (t === "presets" && app.soundEngineMode !== "engines") app.soundEngineMode = "presets";
  if (!isCompact()) return;
  if (app.mtab === "sound") {
    const hash = routeHash({ tab: "sound", sound: t, page: "root" });
    if (location.hash !== hash) history.replaceState({ app: true }, "", hash);
  }
  renderSound(true);
}

function renderSound(force = false): void {
  if (!isCompact() || app.mtab !== "sound") return;
  syncSoundTabs();
  const presets = $opt("#m-sound-presets");
  const params = $opt("#m-sound-params");
  const fx = $opt("#m-sound-fx");
  presets?.classList.toggle("hidden", app.soundTab !== "presets");
  params?.classList.toggle("hidden", app.soundTab !== "params");
  fx?.classList.toggle("hidden", app.soundTab !== "fx");
  if (app.soundTab === "presets") renderSoundPresets(force);
  else if (app.soundTab === "params") renderSoundParams(force);
  else renderSoundFx(force);
}

function soundPresetsSig(deck: Deck, syn: Processor): string {
  return [
    deck.id, syn.name, syn.preset ?? "",
    soundPresetBanks.length, soundPresetBank, soundPresetList.length,
    soundPresetsLoading ? 1 : 0, soundPresetError ?? "",
  ].join("|");
}

function drawSoundPresetList(el: HTMLElement, deck: Deck): void {
  el.innerHTML = "";
  if (soundPresetsLoading) { el.append(h("div", { class: "m-empty" }, "loading presets…")); return; }
  if (soundPresetError) {
    el.append(h("div", { class: "m-card" },
      h("span", { style: "color:var(--danger)" }, soundPresetError),
      h("button", { class: "btn tiny", type: "button", onclick: () => void loadSoundPresetBanks(deck) }, "retry")));
    return;
  }
  const q = soundPresetQuery.trim().toLowerCase();
  const items = soundPresetList.filter((p) => !q || p.name.toLowerCase().includes(q));
  if (!items.length) {
    el.append(h("div", { class: "m-empty" }, q ? "no presets match" : "no presets found"));
    return;
  }
  const cur = synthOf(focusedDeck())?.preset;
  for (const p of items) {
    el.append(h("button", {
      class: "browser-item" + (cur && p.name === cur ? " on" : ""), type: "button",
      onclick: () => void chooseSoundPreset(deck, p.index),
    }, h("span", { class: "bi-name" }, p.name)));
  }
}

function renderSoundPresets(force = false): void {
  const pane = $opt("#m-sound-presets");
  if (!pane) return;
  const deck = focusedDeck();
  if (!deck) {
    if (!force && soundPresetsBuiltSig === "nodeck") return;
    soundPresetsBuiltSig = "nodeck";
    pane.innerHTML = "";
    pane.append(h("div", { class: "m-empty" }, "No decks yet — open the deck picker to add one"));
    return;
  }
  const syn = synthOf(deck);
  if (app.soundEngineMode === "engines" || !syn) {
    renderSoundEnginesPane(pane, deck, !!syn, force);
    return;
  }
  const identity = `${deck.id}|${syn.name}`;
  if (`${soundPresetDeckId}|${soundPresetSynthName}` !== identity) {
    soundPresetDeckId = deck.id;
    soundPresetSynthName = syn.name;
    soundPresetBanks = [];
    soundPresetList = [];
    soundPresetBank = 0;
    soundPresetError = null;
    soundPresetQuery = "";
    soundPresetsBuiltSig = "";
    void loadSoundPresetBanks(deck);
  }
  const sig = soundPresetsSig(deck, syn);
  if (!force && sig === soundPresetsBuiltSig && pane.childElementCount) return;
  soundPresetsBuiltSig = sig;
  pane.innerHTML = "";

  pane.append(h("div", { class: "m-row" },
    h("div", { class: "m-col", style: "flex:1;min-width:0;gap:2px" },
      h("b", { class: "m-title" }, syn.name),
      h("span", { class: "m-sub" }, syn.preset ? syn.preset : "no preset")),
    h("button", { class: "btn", type: "button", title: "previous preset", "aria-label": "previous preset", onclick: () => void presetStep(deck, -1) }, "‹"),
    h("button", { class: "btn", type: "button", title: "next preset", "aria-label": "next preset", onclick: () => void presetStep(deck, 1) }, "›"),
    h("button", {
      class: "btn", type: "button",
      onclick: () => {
        app.soundEngineMode = "engines";
        soundEngineList = null;
        soundEngineLoading = false;
        soundEngineError = null;
        soundEngineQuery = "";
        soundEngineBuiltSig = "";
        soundPresetsBuiltSig = "";
        renderSoundPresets(true);
      },
    }, "change"),
  ));

  if (soundPresetError) {
    pane.append(h("div", { class: "m-card" },
      h("span", { style: "color:var(--danger)" }, soundPresetError),
      h("button", { class: "btn tiny", type: "button", onclick: () => void loadSoundPresetBanks(deck) }, "retry")));
  }

  if (soundPresetBanks.length) {
    const banksRow = h("div", { class: "m-banks" });
    for (const b of soundPresetBanks) {
      banksRow.append(h("button", {
        class: "browser-chip" + (b.index === soundPresetBank ? " on" : ""),
        type: "button",
        onclick: () => void selectSoundBank(deck, b.index),
      }, b.name));
    }
    pane.append(banksRow);
  }

  const search = h("input", {
    class: "search", type: "search", placeholder: "search presets…", autocomplete: "off",
    value: soundPresetQuery,
  }) as HTMLInputElement;
  const list = h("div", { class: "m-col", id: "m-sound-preset-list" });
  search.addEventListener("input", () => {
    soundPresetQuery = search.value;
    drawSoundPresetList(list, deck);
  });
  pane.append(search, list);
  drawSoundPresetList(list, deck);
}

async function loadSoundPresetBanks(deck: Deck): Promise<void> {
  const token = ++soundPresetToken;
  soundPresetsLoading = true;
  soundPresetError = null;
  soundPresetsBuiltSig = "";
  renderSoundPresets(true);
  try {
    setStatus("loading banks…");
    await apiCmd({ cmd: "banks", chain_id: deck.id });
    if (token !== soundPresetToken || focusedDeck()?.id !== deck.id) return;
    const bcat = await apiCatalog("banks");
    if (token !== soundPresetToken || focusedDeck()?.id !== deck.id) return;
    soundPresetBanks = bcat.banks ?? [];
    if (soundPresetBanks.length) {
      // Some engines (e.g. ZynAddSubFX) list a system bank first with no
      // presets; probe a few banks so the preset list has content immediately.
      let chosen = soundPresetBanks[0]!;
      let list: PresetInfo[] = [];
      for (let attempt = 0; attempt < soundPresetBanks.length && attempt < 5; attempt++) {
        const b = soundPresetBanks[attempt]!;
        await apiCmd({ cmd: "presets", chain_id: deck.id, bank: b.index });
        if (token !== soundPresetToken || focusedDeck()?.id !== deck.id) return;
        const pcat = await apiCatalog("presets");
        if (token !== soundPresetToken || focusedDeck()?.id !== deck.id) return;
        chosen = b;
        list = pcat.presets ?? [];
        if (list.length) break;
      }
      soundPresetBank = chosen.index;
      soundPresetList = list;
    } else {
      soundPresetBank = 0;
      soundPresetList = [];
    }
    setStatus("ready", "ok");
  } catch (e) {
    soundPresetError = e instanceof Error ? e.message : "failed to load presets";
  }
  if (token !== soundPresetToken) return;
  soundPresetsLoading = false;
  soundPresetsBuiltSig = "";
  renderSoundPresets(true);
}

async function selectSoundBank(deck: Deck, bank: number): Promise<void> {
  const token = ++soundPresetToken;
  soundPresetsLoading = true;
  soundPresetError = null;
  soundPresetBank = bank;
  soundPresetsBuiltSig = "";
  renderSoundPresets(true);
  try {
    setStatus("loading presets…");
    await apiCmd({ cmd: "presets", chain_id: deck.id, bank });
    if (token !== soundPresetToken || focusedDeck()?.id !== deck.id) return;
    const pcat = await apiCatalog("presets");
    if (token !== soundPresetToken || focusedDeck()?.id !== deck.id) return;
    soundPresetList = pcat.presets ?? [];
    setStatus("ready", "ok");
  } catch (e) {
    soundPresetError = e instanceof Error ? e.message : "failed to load presets";
  }
  if (token !== soundPresetToken) return;
  soundPresetsLoading = false;
  soundPresetsBuiltSig = "";
  renderSoundPresets(true);
}

async function presetStep(deck: Deck, step: number): Promise<void> {
  try {
    await apiCmd({ cmd: "preset_step", chain_id: deck.id, step });
    await refresh();
    soundPresetsBuiltSig = "";
    renderSoundPresets(true);
  } catch (e) {
    soundPresetError = e instanceof Error ? e.message : "preset step failed";
    renderSoundPresets(true);
  }
}

async function chooseSoundPreset(deck: Deck, index: number): Promise<void> {
  try {
    setStatus("loading preset…");
    await apiCmd({ cmd: "set_preset", chain_id: deck.id, bank: soundPresetBank, index });
    await refresh();
    setStatus("ready", "ok");
  } catch (e) {
    soundPresetError = e instanceof Error ? e.message : "preset load failed";
  }
  soundPresetsBuiltSig = "";
  renderSoundPresets(true);
}

function renderSoundEnginesPane(pane: HTMLElement, deck: Deck, hasSyn: boolean, force: boolean): void {
  const sig = ["eng", deck.id, hasSyn ? 1 : 0, soundEngineLoading ? 1 : 0, soundEngineError ?? "", soundEngineList?.length ?? -1].join("|");
  if (!force && sig === soundEngineBuiltSig && pane.childElementCount) return;
  soundEngineBuiltSig = sig;
  pane.innerHTML = "";
  pane.append(h("div", { class: "m-row" },
    h("b", { class: "m-title" }, `Instrument · ${deck.title ?? "Deck " + deck.id}`),
    h("span", { class: "m-spacer" }),
    hasSyn ? h("button", {
      class: "btn", type: "button",
      onclick: () => { app.soundEngineMode = "presets"; soundPresetsBuiltSig = ""; renderSoundPresets(true); },
    }, "← presets") : null,
  ));
  if (!soundEngineList && !soundEngineLoading && !soundEngineError) void loadSoundEngines(deck);
  if (soundEngineError) {
    pane.append(h("div", { class: "m-card" },
      h("span", { style: "color:var(--danger)" }, soundEngineError),
      h("button", {
        class: "btn tiny", type: "button",
        onclick: () => { soundEngineError = null; soundEngineBuiltSig = ""; renderSoundPresets(true); },
      }, "retry")));
  }
  const search = h("input", {
    class: "search", type: "search", placeholder: "search instruments…", autocomplete: "off",
    value: soundEngineQuery,
  }) as HTMLInputElement;
  const list = h("div", { class: "m-engine-list" });
  const draw = (): void => {
    list.innerHTML = "";
    if (soundEngineLoading) { list.append(h("div", { class: "m-empty" }, "loading instruments…")); return; }
    const q = soundEngineQuery.trim().toLowerCase();
    const items = (soundEngineList ?? []).filter((e) =>
      !q || (e.name ?? "").toLowerCase().includes(q) || (e.cat ?? "").toLowerCase().includes(q));
    if (!items.length) { list.append(h("div", { class: "m-empty" }, "no instruments match")); return; }
    for (const e of items) {
      list.append(h("button", {
        class: "browser-item", type: "button",
        onclick: () => void chooseEngine(deck, e),
      }, h("span", { class: "bi-name" }, e.name ?? e.code),
         h("span", { class: "bi-cat" }, e.cat ?? e.type ?? "")));
    }
  };
  search.addEventListener("input", () => { soundEngineQuery = search.value; draw(); });
  pane.append(search, list);
  draw();
}

async function loadSoundEngines(deck: Deck): Promise<void> {
  soundEngineLoading = true;
  soundEngineError = null;
  soundEngineBuiltSig = "";
  renderSoundPresets(true);
  try {
    setStatus("loading engines…");
    await apiCmd({ cmd: "engines" });
    const cat = await apiCatalog("engines");
    if (focusedDeck()?.id !== deck.id && app.soundEngineMode === "engines") { soundEngineLoading = false; return; }
    soundEngineList = (cat.engines ?? []).filter((e) => /Synth|Sampler|Special/i.test(e.type ?? "") || e.type === "MIDI Synth");
    setStatus("ready", "ok");
  } catch (e) {
    soundEngineError = e instanceof Error ? e.message : "failed to load instruments";
  }
  soundEngineLoading = false;
  soundEngineBuiltSig = "";
  renderSoundPresets(true);
}

async function chooseEngine(deck: Deck, e: EngineInfo): Promise<void> {
  try {
    setStatus("loading instrument…");
    await apiCmd({ cmd: "set_engine", chain_id: deck.id, engine: e.code });
    app.soundEngineMode = "presets";
    soundEngineList = null;
    soundEngineBuiltSig = "";
    soundPresetsBuiltSig = "";
    soundPresetDeckId = null;
    soundPresetSynthName = "";
    await refresh();
    setStatus("ready", "ok");
  } catch (err) {
    soundEngineError = err instanceof Error ? err.message : "instrument change failed";
  }
  renderSoundPresets(true);
}

let soundParamsSig = "";
function renderSoundParams(force = false): void {
  if (!isCompact() || app.mtab !== "sound") return;
  const pane = $opt("#m-sound-params");
  if (!pane) return;
  const deck = focusedDeck();
  const syn = deck ? synthOf(deck) : null;
  const fxs = deck ? fxOf(deck) : [];
  const proc = deck ? ([syn, ...fxs].filter((p): p is Processor => p !== null).find((p) => p.id === app.selectedProc) ?? syn ?? fxs[0] ?? null) : null;
  const sig = [deck?.id ?? "", proc?.id ?? "", proc?.name ?? "", proc?.preset ?? "", app.rackPage, proc?.controllers?.length ?? 0].join("|");
  if (!force && sig === soundParamsSig && pane.childElementCount) return;
  soundParamsSig = sig;
  pane.innerHTML = "";
  const deckName = deck ? (deck.title ?? `Deck ${deck.id}`) : "No deck";
  const procLabel = proc
    ? (proc.kind === "fx" ? `${proc.name} · FX` : (proc.name !== deckName ? proc.name : ""))
    : "no instrument";
  pane.append(h("div", { class: "m-row" },
    h("b", { class: "m-title" }, deckName),
    procLabel ? h("span", { class: "m-sub" }, procLabel) : null));
  for (const n of rackNodes()) pane.append(n);
}

// Sound → FX state
let fxBuiltSig = "";
let fxAddOpen = false;
let fxQuery = "";
let fxBusy = false;
let fxError: string | null = null;
let fxCatalog: EngineInfo[] | null = null;
let fxCatalogLoading = false;
let fxCatalogError: string | null = null;
let fxPendingRemove: number | null = null;

function invalidateSoundFx(): void {
  fxBuiltSig = "";
  fxAddOpen = false;
  fxQuery = "";
  fxPendingRemove = null;
  fxError = null;
}

function drawFxPickerList(list: HTMLElement, deck: Deck): void {
  list.innerHTML = "";
  if (fxCatalogLoading) { list.append(h("div", { class: "m-empty" }, "loading effects…")); return; }
  if (fxCatalogError) { list.append(h("div", { class: "m-empty" }, fxCatalogError)); return; }
  const q = fxQuery.trim().toLowerCase();
  const items = (fxCatalog ?? []).filter((e) =>
    !q || (e.name ?? "").toLowerCase().includes(q) || (e.code ?? "").toLowerCase().includes(q) || (e.cat ?? "").toLowerCase().includes(q));
  if (!items.length) {
    list.append(h("div", { class: "m-empty" }, fxCatalog ? "no effects match" : "loading…"));
    return;
  }
  for (const e of items.slice(0, 80)) {
    list.append(h("button", {
      class: "browser-item", type: "button", disabled: fxBusy ? "" : null,
      onclick: () => void addDeckFx(deck, e),
    }, h("span", { class: "bi-name" }, e.name ?? e.code), h("span", { class: "bi-cat" }, e.cat ?? "Audio Effect")));
  }
  if (items.length > 80) list.append(h("div", { class: "hint" }, `${items.length - 80} more — refine the search`));
}

function renderSoundFx(force = false): void {
  if (!isCompact() || app.mtab !== "sound") return;
  const pane = $opt("#m-sound-fx");
  if (!pane) return;
  const deck = focusedDeck();
  const sig = [
    deck?.id ?? "",
    (deck?.processors ?? []).map((p) => `${p.id}:${p.name}:${p.bypassed ? 1 : 0}`).join(","),
    fxAddOpen ? 1 : 0, fxPendingRemove ?? "", fxBusy ? 1 : 0, fxError ?? "",
    fxCatalogLoading ? 1 : 0, fxCatalog ? fxCatalog.length : -1, fxCatalogError ?? "",
  ].join("|");
  if (!force && sig === fxBuiltSig && pane.childElementCount) return;
  fxBuiltSig = sig;
  pane.innerHTML = "";
  if (!deck) {
    pane.append(h("div", { class: "m-empty" }, "No decks yet — open the deck picker to add one"));
    return;
  }
  const syn = synthOf(deck);
  const procs = [...(syn ? [syn] : []), ...fxOf(deck)];
  pane.append(h("div", { class: "m-row" },
    h("b", { class: "m-title" }, deck.title ?? `Deck ${deck.id}`),
    h("span", { class: "m-sub" }, "sound chain"),
    h("span", { class: "m-spacer" }),
    syn ? h("button", {
      class: "btn", type: "button",
      onclick: () => { app.selectedProc = syn.id; setSoundTab("params"); },
    }, "synth params") : null,
  ));
  if (fxError) pane.append(h("div", { class: "m-card" }, h("span", { style: "color:var(--danger)" }, fxError)));
  if (!procs.length) pane.append(h("div", { class: "m-empty" }, "No instrument yet — add one from Presets"));
  for (const p of procs) {
    const isFx = p.kind === "fx";
    const card = h("div", { class: "m-card" + (p.id === app.selectedProc ? " focused" : "") },
      h("div", { class: "m-row" },
        h("b", {}, p.name),
        h("span", { class: "m-fx-tag" }, isFx ? "FX" : "Synth"),
        p.bypassed ? h("span", { class: "m-fx-tag bypassed" }, "bypassed") : null,
        h("span", { class: "m-spacer" }),
        h("button", {
          class: "btn tiny", type: "button", disabled: fxBusy ? "" : null,
          onclick: () => { app.selectedProc = p.id; setSoundTab("params"); },
        }, "params"),
        isFx ? h("button", {
          class: "btn tiny danger", type: "button", disabled: fxBusy ? "" : null,
          onclick: () => { fxPendingRemove = fxPendingRemove === p.id ? null : p.id; fxBuiltSig = ""; renderSoundFx(true); },
        }, "remove") : null,
      ),
    );
    if (fxPendingRemove === p.id) {
      card.append(h("div", { class: "m-row" },
        h("span", { class: "snap-warn" }, `Remove ${p.name} from this deck?`),
        h("span", { class: "m-spacer" }),
        h("button", {
          class: "btn tiny danger", type: "button", disabled: fxBusy ? "" : null,
          onclick: () => void removeDeckFx(deck, p.id),
        }, "confirm remove"),
        h("button", {
          class: "btn tiny", type: "button",
          onclick: () => { fxPendingRemove = null; fxBuiltSig = ""; renderSoundFx(true); },
        }, "cancel"),
      ));
    }
    pane.append(card);
  }
  if (!fxAddOpen) {
    pane.append(h("button", {
      class: "btn", type: "button", disabled: fxBusy ? "" : null,
      onclick: () => { fxAddOpen = true; fxQuery = ""; fxError = null; fxBuiltSig = ""; renderSoundFx(true); },
    }, "＋ add effect"));
  } else {
    const box = h("div", { class: "m-card" });
    box.append(h("div", { class: "m-row" },
      h("b", {}, "Add effect"),
      h("span", { class: "m-spacer" }),
      h("button", {
        class: "btn tiny", type: "button",
        onclick: () => { fxAddOpen = false; fxBuiltSig = ""; renderSoundFx(true); },
      }, "cancel"),
    ));
    if (fxCatalogError) box.append(h("span", { style: "color:var(--danger)" }, fxCatalogError));
    const search = h("input", {
      class: "search", type: "search", placeholder: "search effects…", autocomplete: "off",
      value: fxQuery,
    }) as HTMLInputElement;
    const list = h("div", { class: "m-col", style: "max-height:45vh;overflow:auto;" });
    search.addEventListener("input", () => { fxQuery = search.value; drawFxPickerList(list, deck); });
    box.append(search, list);
    drawFxPickerList(list, deck);
    if (!fxCatalog && !fxCatalogLoading && !fxCatalogError) void loadFxCatalog(deck);
    pane.append(box);
  }
}

async function loadFxCatalog(deck: Deck): Promise<void> {
  fxCatalogLoading = true;
  fxCatalogError = null;
  fxBuiltSig = "";
  renderSoundFx(true);
  try {
    setStatus("loading effects…");
    await apiCmd({ cmd: "engines" });
    const cat = await apiCatalog("engines");
    fxCatalog = (cat.engines ?? []).filter((e) => e.type === "Audio Effect");
    fxCatalog.sort((a, b) => (a.name ?? a.code).localeCompare(b.name ?? b.code));
    setStatus("ready", "ok");
  } catch (e) {
    fxCatalogError = e instanceof Error ? e.message : "failed to load effect catalog";
  }
  fxCatalogLoading = false;
  fxBuiltSig = "";
  if (focusedDeck()?.id === deck.id) renderSoundFx(true);
}

async function addDeckFx(deck: Deck, e: EngineInfo): Promise<void> {
  const before = fxOf(deck).length;
  fxBusy = true;
  fxError = null;
  fxBuiltSig = "";
  renderSoundFx(true);
  try {
    setStatus("adding effect…");
    await apiCmd({ cmd: "add_fx", chain_id: deck.id, engine: e.code });
    await refresh();
    const now = decks().find((d) => d.id === deck.id);
    if (now && fxOf(now).length <= before) {
      fxError = `could not add ${e.name ?? e.code} — see the Zynthian journal`;
    } else {
      fxAddOpen = false;
    }
    setStatus("ready", "ok");
  } catch (err) {
    fxError = err instanceof Error ? err.message : "add effect failed";
  }
  fxBusy = false;
  fxBuiltSig = "";
  renderSoundFx(true);
}

async function removeDeckFx(deck: Deck, procId: number): Promise<void> {
  const before = fxOf(deck).length;
  fxBusy = true;
  fxError = null;
  fxPendingRemove = null;
  fxBuiltSig = "";
  renderSoundFx(true);
  try {
    setStatus("removing effect…");
    await apiCmd({ cmd: "remove_fx", chain_id: deck.id, proc_id: procId });
    await refresh();
    const now = decks().find((d) => d.id === deck.id);
    if (now && fxOf(now).length >= before) fxError = "could not remove the effect — see the Zynthian journal";
    setStatus("ready", "ok");
  } catch (err) {
    fxError = err instanceof Error ? err.message : "remove effect failed";
  }
  fxBusy = false;
  fxBuiltSig = "";
  renderSoundFx(true);
}

// ---- More hub + pushed pages ----------------------------------------------

function moreTitle(page: string): string {
  if (page === "snapshots") return "Snapshots & ZS3";
  if (page === "screen") return "Screen";
  if (page === "devices") return "Devices & routing";
  if (page === "about") return "About & status";
  if (page.startsWith("device:")) return "Device routing";
  return "More";
}

let moreDeviceKey = "";
function renderMore(forceDevice = false): void {
  if (!isCompact() || app.mtab !== "more") return;
  const body = $opt("#m-more-body");
  if (!body) return;
  const title = $opt("#m-more-title");
  if (title) title.textContent = moreTitle(app.morePage);
  const back = $opt("#m-more-back");
  if (back) back.classList.toggle("hidden", app.morePage === "root");
  if (app.morePage === "snapshots") { moreDeviceKey = ""; renderSnapshots(); return; }
  if (app.morePage.startsWith("device:")) {
    if (!forceDevice && moreDeviceKey === app.morePage && body.childElementCount) return;
    moreDeviceKey = app.morePage;
    body.innerHTML = "";
    body.append(h("div", { class: "m-empty" }, "Loading device…"));
    void renderMoreDevicePage(body, app.morePage.slice("device:".length));
    return;
  }
  moreDeviceKey = "";
  body.innerHTML = "";
  if (app.morePage === "devices") { renderMoreDevices(body); return; }
  if (app.morePage === "about") { renderMoreAbout(body); return; }
  if (app.morePage === "screen") {
    body.append(h("div", { class: "m-empty" }, "Opening the Zynthian screen…"));
    return;
  }
  renderMoreRoot(body);
}

function renderMoreRoot(body: HTMLElement): void {
  const items: [string, string, string, string][] = [
    ["snapshots", "🗂", "Snapshots & ZS3", "Save / recall full snapshots and sub-snapshots"],
    ["screen", "🖥", "Screen (VNC)", "Real Zynthian UI, full screen"],
    ["devices", "🎹", "Devices & routing", "Controllers, follow-focus, note splits"],
    ["about", "ⓘ", "About & status", "Connection, decks, engine info"],
  ];
  for (const [id, icon, label, desc] of items) {
    body.append(h("button", {
      class: "m-more-item", type: "button",
      onclick: () => moreGo(id),
    },
      h("span", { class: "m-more-ic" }, icon),
      h("span", { class: "m-more-txt" }, h("b", {}, label), h("span", {}, desc)),
      h("span", { class: "m-chev" }, "›"),
    ));
  }
}

function renderMoreDevices(body: HTMLElement): void {
  body.append(h("div", { class: "m-card" },
    h("div", { class: "m-row" },
      h("b", {}, "Follow focus"),
      h("span", { class: "m-spacer" }),
      h("button", {
        class: "btn" + (app.follow ? " on" : ""), type: "button",
        onclick: () => { setFollowFocus(!app.follow); renderMore(); },
      }, app.follow ? "on" : "off")),
    h("div", { class: "m-sub" }, "Hardware inputs play whichever deck is focused")));
  const list = physicalDevices();
  if (!list.length) body.append(h("div", { class: "m-empty" }, "No hardware MIDI inputs detected"));
  for (const d of list) {
    const follows = d.zmips.some((z) => app.devFollow[z]);
    const lp = isLaunchpadName(d.name);
    const sub = lp
      ? `Launchpad — owned by the hardware surface${app.lp.armedTitle ? ` (plays ${app.lp.armedTitle})` : ""}`
      : follows ? "follows the focused deck" : "routed by MIDI channel / deck";
    body.append(h("button", {
      class: "m-more-item", type: "button",
      onclick: () => moreGo("device:" + d.name),
    },
      h("span", { class: "m-more-ic" }, lp ? "▦" : "🎹"),
      h("span", { class: "m-more-txt" }, h("b", {}, d.name), h("span", {}, sub)),
      h("span", { class: "m-chev" }, "›"),
    ));
  }
}

async function renderMoreDevicePage(body: HTMLElement, name: string): Promise<void> {
  const dev = physicalDevices().find((d) => d.name === name);
  if (!dev) {
    body.innerHTML = "";
    body.append(h("div", { class: "m-empty" }, "Device not found — it may have been unplugged"));
    return;
  }
  if (isLaunchpadName(dev.name)) {
    body.innerHTML = "";
    body.append(h("div", { class: "m-card" },
      h("b", {}, "Launchpad — owned by the Rust surface"),
      h("div", { class: "m-sub" }, "Pads play the armed deck; Session/Note/Custom switch stepper/notes/roll. Use the pads mirror or /api/lp/state to inspect it."),
      h("div", { class: "m-sub" }, `Armed deck: ${app.lp.armedTitle ?? "—"} (ch ${app.lp.armedChan})`)));
    return;
  }
  let rows: HTMLElement[];
  try {
    rows = await buildDeviceRows(dev, async () => {
      await refresh();
      if (app.mtab === "more" && app.morePage === "device:" + name) renderMore(true);
    });
  } catch {
    if (app.mtab !== "more" || app.morePage !== "device:" + name) return;
    body.innerHTML = "";
    body.append(h("div", { class: "m-empty" }, "Could not load routing rules"));
    return;
  }
  if (app.mtab !== "more" || app.morePage !== "device:" + name) return;
  body.innerHTML = "";
  body.append(h("div", { class: "hint" },
    "Assign this controller to a deck (notes are translated to that deck's channel, optionally only a note range for splits), make it follow the focused deck, or leave it on Zynthian's channel routing."));
  for (const r of rows) body.append(r);
}

function renderMoreAbout(body: HTMLElement): void {
  const card = (title: string, lines: string[]): HTMLElement =>
    h("div", { class: "m-card" },
      h("b", {}, title),
      ...lines.map((line) => h("span", { class: "m-sub" }, line)));
  const d = focusedDeck();
  const syn = d ? synthOf(d) : null;
  body.append(card("Connection", [
    $opt("#status")?.textContent ?? "connecting…",
    `MIDI ${app.midi.open ? "connected" : "reconnecting"}`,
    `Decks: ${decks().length}`,
  ]));
  body.append(card("Focused deck", d ? [
    `${d.title ?? "Deck " + d.id} · ch ${d.midi_chan ?? "—"}`,
    syn ? `${syn.name}${syn.preset ? " · " + syn.preset : ""}` : "no instrument",
  ] : ["none"]));
  body.append(card("Launchpad", [
    `Armed: ${app.lp.armedTitle ?? "—"} (ch ${app.lp.armedChan})`,
    `Mode: ${app.lp.padMode}${app.lp.mixFn !== "none" ? " · mixer: " + app.lp.mixFn : ""}`,
    `Programmer: ${app.lp.programmer ? "on" : "off"}`,
  ]));
  const seqCard = card("Sequencer", ["loading…"]);
  body.append(seqCard);
  body.append(card("Monitor", [
    app.monitor.on ? latencyText(app.monitor.stats) : "off",
    `Buffer mode: ${app.monitor.mode}`,
  ]));
  void (async () => {
    try {
      const r = await fetch("/api/seq/state");
      const j = (await r.json()) as {
        ok?: boolean; tempo?: number; playing?: boolean; step?: number;
        decks?: { chan: number; notes?: unknown[] }[];
      };
      if (!isCompact() || app.mtab !== "more" || app.morePage !== "about" || !seqCard.isConnected) return;
      const laneCount = j.decks?.length ?? 0;
      seqCard.innerHTML = "";
      seqCard.append(h("b", {}, "Sequencer"),
        h("span", { class: "m-sub" },
          j.ok === false
            ? "engine unavailable"
            : `Tempo ${j.tempo ?? "—"} BPM · ${j.playing ? "playing" : "stopped"} · ${laneCount} lane${laneCount === 1 ? "" : "s"}`));
    } catch {
      if (seqCard.isConnected) {
        seqCard.innerHTML = "";
        seqCard.append(h("b", {}, "Sequencer"), h("span", { class: "m-sub" }, "engine unavailable"));
      }
    }
  })();
}

// ---------------------------------------------------------------------------
// Boot

let keyboard!: Keyboard;
let seq!: Sequencer;

const isLaunchpadName = (n: string | undefined): boolean => /launchpad/i.test(n ?? "");

// Zynthian's own device list (zmip is what the driver's `unroute` expects).
function deviceList(): ZynthDevice[] { return app.z.devices ?? []; }

// A physical device often exposes several MIDI ports (Launchpad X has two:
// "LPX DAW" + "LPX MIDI").  Collapse them into one chip.
function shortDevName(raw: string | null | undefined): string {
  return String(raw ?? "midi")
    .replace(/\s+(LPX(\s+(DAW|MIDI))?)\s*\d*$/i, "")
    .replace(/\s+\d+$/, "")
    .trim() || String(raw);
}
function physicalDevices(): PhysicalDevice[] {
  const by = new Map<string, PhysicalDevice>();
  for (const d of deviceList()) {
    const raw = String(d.name ?? d.uid ?? "midi");
    if (/zynseq|zynsmf|CV\/Gate|webui|Router Feedback|Step Sequencer|MIDI player/i.test(raw)) continue;
    const name = shortDevName(raw);
    if (!by.has(name)) by.set(name, { name, zmips: [], uids: [], caps: [] });
    const g = by.get(name)!;
    g.zmips.push(d.zmip);
    g.uids.push(d.uid);
  }
  // pair with the bridge's capture ports (routes are by capture index)
  const bridgeDevs = app.bridge.devices;
  for (const g of by.values()) {
    for (const bd of bridgeDevs) {
      if (shortDevName(bd.name).toLowerCase().includes(g.name.toLowerCase()) || g.name.toLowerCase().includes(shortDevName(bd.name).toLowerCase())) {
        if (!g.caps.includes(bd.index)) g.caps.push(bd.index);
      }
    }
  }
  return [...by.values()];
}

function devicesFor(zmip: number): ZynthDevice[] { return deviceList().filter((d) => d.zmip === zmip); }

// ---- Launchpad mirror / remote (the Rust service owns the hardware) -------
// `GET /api/lp/state` feeds the pads view; every click / pad press is a
// `POST /api/lp/action` handled by the same state machine as the hardware
// taps.  No hardware input path and no LED SysEx live in the browser anymore.

async function fetchLpState(): Promise<LpState | null> {
  try {
    const r = await fetch("/api/lp/state");
    if (!r.ok) return null;
    return (await r.json()) as LpState;
  } catch {
    return null;
  }
}

let lpOptsSig = "";
function applyLpState(s: LpState | null): void {
  if (!s || !s.ok) return;
  app.lp = s;
  // mirror fields used by the pads canvas / labels
  app.padMode = s.padMode;
  app.mixFn = s.mixFn;
  app.padPage = s.padPage;
  app.rollBase = s.rollBase;
  app.scale = { root: s.root, type: s.scale };
  const sig = [s.padMode, s.mixFn, s.padPage, s.rollBase, s.root, s.scale, s.armedDeck, s.armedTitle, s.armedChan, app.follow, app.surface].join("|");
  if (sig !== lpOptsSig) {
    lpOptsSig = sig;
    refreshPadOpts();
  }
  renderMobileHeader();
  keyboard.draw();
}

let lpPollBusy = false;
async function refreshLp(): Promise<void> {
  if (lpPollBusy) return;
  lpPollBusy = true;
  try {
    applyLpState(await fetchLpState());
  } finally {
    lpPollBusy = false;
  }
}

let lpRefreshTimer: ReturnType<typeof setTimeout> | null = null;
/** After a mirror action, pull the fresh engine rows and deck state once. */
function lpRefreshSoon(): void {
  if (lpRefreshTimer) clearTimeout(lpRefreshTimer);
  lpRefreshTimer = setTimeout(() => {
    lpRefreshTimer = null;
    void refreshLp();
    void seq.refreshState();
    void refresh();
  }, 60);
}

async function lpAction(action: Record<string, unknown>): Promise<void> {
  try {
    const r = await fetch("/api/lp/action", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(action),
    });
    applyLpState((await r.json()) as LpState);
  } catch {
    /* box unreachable */
  }
  lpRefreshSoon();
}

// ---- surface / pad mode / transport / follow controls (shared by canvas,
// hardware border buttons and the toolbar) --------------------------------
function updateSeqPlayUI(): void {
  const b = $opt("#seq-play");
  if (!b) return;
  b.textContent = seq.playing ? "■" : "▶";
  b.classList.toggle("on", seq.playing);
}
function toggleSeqPlay(): void {
  if (seq.playing) seq.stop(); else seq.start();
  updateSeqPlayUI();
  keyboard.draw();
  lpRefreshSoon();
}
function setFollowFocus(on: boolean): void {
  app.follow = !!on;
  localStorage.setItem("followFocus", app.follow ? "1" : "0");
  $opt("#follow-btn")?.classList.toggle("on", app.follow);
  void apiCmd({ cmd: "follow", on: app.follow });
  keyboard.syncLeds();
  keyboard.draw();
}
function shiftOctave(delta: number): void {
  keyboard.releaseAll();
  app.octave = Math.max(12, Math.min(96, app.octave + delta));
  localStorage.setItem("octave", String(app.octave));
  refreshPadOpts();
  keyboard.draw();
}

function refreshPadOpts(): void {
  const box = $opt("#pad-opts");
  if (!box) return;
  box.innerHTML = "";
  if (app.surface !== "pads") {
    if (isCompact()) {
      box.append(
        h("button", { class: "tab", type: "button", title: "octave down", "aria-label": "octave down", onclick: () => shiftOctave(-12) }, "− oct"),
        h("span", { class: "hint" }, `C${Math.floor(app.octave / 12) - 1}`),
        h("button", { class: "tab", type: "button", title: "octave up", "aria-label": "octave up", onclick: () => shiftOctave(12) }, "+ oct"),
        h("button", { class: "tab", type: "button", title: "How to use the Launchpad", "aria-label": "Launchpad help", onclick: () => openLpHelp() }, "?"));
    }
    renderMobileHeader();
    return;
  }
  const lp = app.lp;
  const mode = lp.padMode;
  const modeSel = h("select", {
    class: "btn", title: "what the pad grid does",
    onchange: (e: Event) => { void lpAction({ action: "set", padMode: (e.target as HTMLSelectElement).value }); },
  }, [
    h("option", { value: "stepper", selected: mode === "stepper" ? "" : null }, "stepper"),
    h("option", { value: "notes", selected: mode === "notes" ? "" : null }, "notes"),
    h("option", { value: "roll", selected: mode === "roll" ? "" : null }, "piano roll"),
  ]);
  box.append(modeSel);
  if (mode === "stepper") {
    box.append(
      h("button", { class: "tab", title: "previous 8 steps", onclick: () => keyboard.pressTop(1) }, "‹"),
      h("span", { class: "hint" }, `${lp.padPage * 8 + 1}–${lp.padPage * 8 + 8}`),
      h("button", { class: "tab", title: "next 8 steps", onclick: () => keyboard.pressTop(0) }, "›"));
  } else if (mode === "roll") {
    box.append(
      h("button", { class: "tab", title: "pitch window down 8", onclick: () => keyboard.pressTop(1) }, "▼"),
      h("span", { class: "hint" }, `${NOTE_NAMES[lp.rollBase % 12]}${Math.floor(lp.rollBase / 12) - 1} – ${NOTE_NAMES[(lp.rollBase + 7) % 12]}${Math.floor((lp.rollBase + 7) / 12) - 1}`),
      h("button", { class: "tab", title: "pitch window up 8", onclick: () => keyboard.pressTop(0) }, "▲"),
      h("button", { class: "tab", title: "previous 8 steps", onclick: () => keyboard.pressTop(2) }, "‹"),
      h("span", { class: "hint" }, `${lp.padPage * 8 + 1}–${lp.padPage * 8 + 8}`),
      h("button", { class: "tab", title: "next 8 steps", onclick: () => keyboard.pressTop(3) }, "›"));
  } else {
    const root = h("select", { class: "btn", title: "root note", onchange: (e: Event) => { void lpAction({ action: "set", root: Number((e.target as HTMLSelectElement).value) }); } },
      NOTE_NAMES.map((n, i) => h("option", { value: i, selected: i === lp.root ? "" : null }, n)));
    const scale = h("select", { class: "btn", title: "scale", onchange: (e: Event) => { void lpAction({ action: "set", scale: (e.target as HTMLSelectElement).value }); } },
      SCALE_ORDER.map((n) => h("option", { value: n, selected: n === lp.scale ? "" : null }, n)));
    box.append(root, scale);
  }
  const mixSel = h("select", {
    class: "btn", title: "mixer function (the Launchpad's right column)",
    onchange: (e: Event) => {
      void lpAction({ action: "set", mixFn: (e.target as HTMLSelectElement).value });
    },
  }, [
    h("option", { value: "none", selected: lp.mixFn === "none" ? "" : null }, "mixer: off"),
    ...(["volume", "pan", "stop", "mute", "solo", "arm"] as MixFn[]).map((f) =>
      h("option", { value: f, selected: lp.mixFn === f ? "" : null }, "mixer: " + f)),
  ]);
  box.append(mixSel);
  box.append(h("button", { class: "tab", type: "button", title: "How to use the Launchpad", "aria-label": "Launchpad help", onclick: () => openLpHelp() }, isCompact() ? "?" : "launchpad help"));
  if (!isCompact()) {
    box.append(
      h("button", { class: "tab" + (app.follow ? " on" : ""), title: "follow the focused deck", onclick: () => setFollowFocus(!app.follow) }, "follow"),
      h("button", { class: "tab", title: "all notes off", onclick: () => { app.midi.panic(); keyboard.releaseAll(); } }, "panic"));
  }
  renderMobileHeader();
}
async function setSurface(mode: Surface): Promise<void> {
  app.surface = mode;
  localStorage.setItem("surface", mode);
  $("#surface-keys").classList.toggle("on", mode === "keys");
  $("#surface-pads").classList.toggle("on", mode === "pads");
  document.body.dataset.surface = mode;
  lpOptsSig = "";
  refreshPadOpts();
  keyboard.releaseAll();
  if (mode === "pads") await refreshLp();
  keyboard.draw();
}
function setPadMode(mode: string): void {
  const m = mode === "roll" ? "roll" : mode === "notes" ? "notes" : "stepper";
  if (app.surface !== "pads") void setSurface("pads");
  void lpAction({ action: "set", padMode: m });
}

let seqRenderedSig = "";

function renderSeq(): void {
  const grid = $opt("#seq-grid");
  if (!grid) return;
  syncSeqControls();
  const ds = decks();
  const focusDeck = focusedDeck();
  const roll = app.seqView === "roll";
  const stepsBtn = $opt("#seq-steps-btn");
  const rollBtn = $opt("#seq-roll-btn");
  if (stepsBtn) {
    stepsBtn.classList.toggle("on", !roll);
    stepsBtn.setAttribute("aria-selected", roll ? "false" : "true");
  }
  if (rollBtn) {
    rollBtn.classList.toggle("on", roll);
    rollBtn.setAttribute("aria-selected", roll ? "true" : "false");
  }
  const compact = isCompact();
  // Rebuild only when what we draw changed: repeated state polls must not
  // replace the buttons under the user's finger.
  const sig = JSON.stringify([
    roll, app.octave, seq.length, focusDeck?.id ?? null, compact,
    ds.map((d) => {
      const r = seq.row(d.id);
      return [d.id, d.title ?? "", r.note, r.steps, [...r.notes.entries()]];
    }),
  ]);
  if (sig === seqRenderedSig) return;
  seqRenderedSig = sig;
  grid.innerHTML = "";
  if (!ds.length) {
    grid.append(h("div", { class: "hint" }, "add a deck to start a pattern"));
    return;
  }

  if (roll) {
    // piano roll for the focused deck: pitch rows x the engine pattern's steps
    const d = focusDeck;
    if (!d) return;
    const row: SeqRow = seq.row(d.id);
    const steps = seq.stepsFor(d.id);
    const LOW = Math.max(0, app.octave - 12), HIGH = Math.min(127, app.octave + 24);
    const rows: number[] = [];
    for (let n = HIGH; n >= LOW; n--) rows.push(n);
    grid.style.gridTemplateColumns = `44px repeat(${steps}, ${compact ? 26 : 22}px)`;
    grid.classList.add("roll");
    for (const n of rows) {
      const black = !WHITE_PCS.has(n % 12);
      grid.append(h("div", { class: "roll-key" + (black ? " black" : "") },
        n % 12 === 0 ? `C${Math.floor(n / 12) - 1}` : NOTE_NAMES[n % 12]));
      for (let st = 0; st < steps; st++) {
        const on = (row.notes.get(st) || []).includes(n);
        grid.append(h("button", {
          class: "roll-cell" + (on ? " on" : "") + (black ? " black" : "") + (st % 4 === 0 ? " beat" : ""),
          "data-step": st, "data-note": n,
          onclick: (e: Event) => {
            seq.toggleRoll(d.id, st, n);
            (e.currentTarget as HTMLElement).classList.toggle("on");
          },
        }));
      }
    }
    return;
  }

  grid.classList.remove("roll");
  const cols = Math.max(seq.length, 1);
  const cell = compact ? 32 : 26;
  grid.style.gridTemplateColumns = `minmax(${compact ? 96 : 120}px, ${compact ? 116 : 160}px) repeat(${cols}, ${cell}px)`;
  for (const d of ds) {
    const row: SeqRow = seq.row(d.id);
    grid.append(h("div", { class: "seq-row-head" },
      h("span", { class: "seq-deck" }, d.title || `Deck ${d.id}`),
      h("input", {
        class: "seq-note", type: "number", min: 0, max: 127, value: row.note,
        title: "note for this row",
        onchange: (e: Event) => { seq.setNote(d.id, Number((e.target as HTMLInputElement).value)); },
      })));
    for (let sIdx = 0; sIdx < cols; sIdx++) {
      const beyond = row.steps > 0 && sIdx >= row.steps;
      const on = row.notes.has(sIdx);
      const beat = sIdx % 4 === 0;
      grid.append(h("button", {
        class: "seq-cell" + (on ? " on" : "") + (beat ? " beat" : "") + (beyond ? " out" : ""),
        "data-deck": d.id, "data-step": sIdx,
        disabled: beyond ? "" : null,
        onclick: (e: Event) => {
          if (beyond) return;
          seq.toggle(d.id, sIdx);
          (e.currentTarget as HTMLElement).classList.toggle("on");
        },
      }));
    }
  }
}

/** Reflect the engine's tempo / pattern length in the sequencer controls. */
function syncSeqControls(): void {
  const bpm = $opt("#seq-bpm") as HTMLInputElement | null;
  if (bpm && document.activeElement !== bpm) bpm.value = String(seq.bpm);
  const len = $opt("#seq-len") as HTMLSelectElement | null;
  if (len) {
    const d = focusedDeck();
    const steps = d ? seq.stepsFor(d.id) : seq.length;
    ensureSelectValue(len, steps);
    len.value = String(steps);
  }
  const hint = $opt("#seq-hint");
  if (hint) hint.textContent = seq.lastError ? `engine unavailable — ${seq.lastError}` : SEQ_HINT;
}

/** Add an option when the engine's pattern length is not one of the presets. */
function ensureSelectValue(sel: HTMLSelectElement, value: number): void {
  const v = String(value);
  if (!Array.from(sel.options).some((o) => o.value === v)) {
    const opt = document.createElement("option");
    opt.value = v;
    opt.textContent = v;
    sel.append(opt);
  }
}

function seqTick(step: number): void {
  if (app.surface === "pads") keyboard.draw();
  const grid = $opt("#seq-grid");
  if (!grid) return;
  for (const el of grid.querySelectorAll(".playing")) el.classList.remove("playing");
  if (step < 0) return;
  for (const el of grid.querySelectorAll(`[data-step="${step}"]`)) el.classList.add("playing");
}

async function setupOutDevices(): Promise<void> {
  const sel = $opt("#outdev") as HTMLSelectElement | null;
  const hasSink = typeof AudioContext !== "undefined" &&
    "setSinkId" in AudioContext.prototype;
  if (!sel || !hasSink) { if (sel) sel.style.display = "none"; return; }
  sel.style.display = "";
  const fill = async (): Promise<void> => {
    let outs: MediaDeviceInfo[] = [];
    try {
      const devs = await navigator.mediaDevices.enumerateDevices();
      outs = devs.filter((d) => d.kind === "audiooutput");
    } catch { /* permission */ }
    sel.innerHTML = "";
    sel.append(h("option", { value: "" }, "default output"));
    outs.forEach((d, i) => sel.append(h("option", { value: d.deviceId }, d.label || `output ${i + 1}`)));
    sel.value = localStorage.getItem("monitorSink") ?? "";
    const mobileSel = $opt("#m-sheet-outdev") as HTMLSelectElement | null;
    if (mobileSel) {
      mobileSel.innerHTML = "";
      for (const o of Array.from(sel.options)) mobileSel.append(h("option", { value: o.value }, o.textContent ?? o.value));
      mobileSel.value = sel.value;
    }
  };
  await fill();
  navigator.mediaDevices?.addEventListener?.("devicechange", () => void fill());
  sel.addEventListener("change", () => {
    void app.monitor.setSink(sel.value);
    const mobileSel = $opt("#m-sheet-outdev") as HTMLSelectElement | null;
    if (mobileSel) mobileSel.value = sel.value;
  });
}

declare global {
  interface Window {
    webui: {
      app: AppState;
      monitor: Monitor;
      midi: MidiLink;
      apiCmd: typeof apiCmd;
      apiState: typeof apiState;
      lpState: () => Promise<LpState | null>;
      lpAction: typeof lpAction;
      readonly seq: Sequencer;
      readonly keyboard: Keyboard;
    };
  }
}

// ---------------------------------------------------------------------------
// Fullscreen (whole page; works with the standard and webkit-prefixed APIs)

interface FsElement extends HTMLElement {
  webkitRequestFullscreen?: () => Promise<void> | void;
}
interface FsDocument extends Document {
  webkitFullscreenElement?: Element | null;
  webkitExitFullscreen?: () => Promise<void> | void;
  webkitFullscreenEnabled?: boolean;
}

function currentFullscreenElement(): Element | null {
  const d = document as FsDocument;
  return d.fullscreenElement ?? d.webkitFullscreenElement ?? null;
}

function syncFullscreenUi(): void {
  const on = !!currentFullscreenElement();
  for (const id of ["#m-fullscreen", "#fullscreen-btn"]) {
    const b = $opt(id);
    if (!b) continue;
    b.textContent = on ? "⤢" : "⛶";
    b.title = on ? "Exit fullscreen" : "Fullscreen";
    b.setAttribute("aria-label", b.title);
    b.classList.toggle("on", on);
  }
}

async function toggleFullscreen(): Promise<void> {
  const d = document as FsDocument;
  const el = document.documentElement as FsElement;
  try {
    if (currentFullscreenElement()) {
      if (d.exitFullscreen) await d.exitFullscreen();
      else await d.webkitExitFullscreen?.();
    } else if (el.requestFullscreen) {
      await el.requestFullscreen();
    } else if (el.webkitRequestFullscreen) {
      await el.webkitRequestFullscreen();
    } else {
      setStatus("fullscreen is not supported by this browser", "err");
    }
  } catch {
    setStatus("fullscreen unavailable", "err");
  }
  syncFullscreenUi();
}

function boot(): void {
  keyboard = new Keyboard($("#surface") as HTMLCanvasElement);
  seq = new Sequencer({
    decks: () => decks(),
    onTick: seqTick,
    onChange: () => {
      renderSeq();
      updateSeqPlayUI();
      keyboard.draw();
      void refreshLp();
    },
  });

  app.midi.onTap = (_dev: number, bytes: Uint8Array) => {
    if (!bytes.length) return;
    const status = bytes[0] & 0xf0;
    const num = bytes[1];
    if (status !== 0x90 && status !== 0x80 && status !== 0xb0) return;
    const on = status === 0xb0 ? bytes[2] >= 64 : (status === 0x90 && bytes[2] > 0);
    // Raw tap visualisation for the piano keyboard only; Launchpad input is
    // handled by the Rust surface (`launchpad.rs`), never here.
    if (on) keyboard.active.add(`hw:${num}`);
    else keyboard.active.delete(`hw:${num}`);
    keyboard.draw();
  };
  app.monitor.onStats = () => renderScreenBar();
  app.monitor.onChange = () => renderScreenBar();
  const bm = $opt("#bufmode") as HTMLSelectElement | null;
  if (bm) {
    bm.value = app.monitor.mode;
    bm.addEventListener("change", () => {
      app.monitor.setMode(bm.value as MonitorMode);
      renderScreenBar();
    });
  }
  // handy for debugging/tests from the console
  window.webui = { app, monitor: app.monitor, midi: app.midi, apiCmd, apiState, lpState: fetchLpState, lpAction, get seq() { return seq; }, get keyboard() { return keyboard; } };

  $("#monitor").addEventListener("click", () => {
    void app.monitor.toggle().then(renderScreenBar);
  });
  $("#panic").addEventListener("click", () => {
    app.midi.panic();
    keyboard.releaseAll();
  });
  $opt("#m-fullscreen")?.addEventListener("click", () => void toggleFullscreen());
  $opt("#fullscreen-btn")?.addEventListener("click", () => void toggleFullscreen());
  document.addEventListener("fullscreenchange", syncFullscreenUi);
  document.addEventListener("webkitfullscreenchange", syncFullscreenUi);
  syncFullscreenUi();
  $("#surface-keys").addEventListener("click", () => setSurface("keys"));
  $("#surface-pads").addEventListener("click", () => setSurface("pads"));

  const setFollow = (on: boolean): void => {
    app.follow = on;
    localStorage.setItem("followFocus", on ? "1" : "0");
    $("#follow-btn").classList.toggle("on", on);
    void apiCmd({ cmd: "follow", on });
  };
  $("#follow-btn").addEventListener("click", () => setFollowFocus(!app.follow));

  $("#seq-play").addEventListener("click", toggleSeqPlay);
  $("#seq-bpm").addEventListener("change", (e: Event) => {
    seq.setTempo(Number((e.target as HTMLInputElement).value));
    syncSeqControls();
  });
  $("#seq-len").addEventListener("change", (e: Event) => {
    const d = focusedDeck();
    if (d) seq.setLength(d.id, Number((e.target as HTMLSelectElement).value));
    renderSeq();
  });
  $("#seq-clear").addEventListener("click", () => {
    if (isCompact()) { armSeqClear(); return; }
    seq.clear();
    renderSeq();
  });
  $("#seq-steps-btn").addEventListener("click", () => {
    app.seqView = "steps";
    localStorage.setItem("seqView", "steps");
    renderSeq();
  });
  $("#seq-roll-btn").addEventListener("click", () => {
    app.seqView = "roll";
    localStorage.setItem("seqView", "roll");
    renderSeq();
  });
  $("#seq-btn").addEventListener("click", () => {
    const panel = $("#seq");
    panel.classList.toggle("collapsed");
    $("#seq-btn").classList.toggle("on", !panel.classList.contains("collapsed"));
  });

  // --- compact shell: header, sheets, bottom tabs, routes ---
  $opt("#m-deck-pill")?.addEventListener("click", () => openMobileSheet("decks"));
  $opt("#m-monitor-pill")?.addEventListener("click", () => openMobileSheet("monitor"));
  $opt("#m-panic")?.addEventListener("click", () => { app.midi.panic(); keyboard.releaseAll(); });
  $opt("#m-sheet-scrim")?.addEventListener("click", () => closeMobileSheet());
  $opt("#m-sheet-close")?.addEventListener("click", () => closeMobileSheet());
  $opt("#m-more-back")?.addEventListener("click", () => goParentRoute());
  $opt("#m-vnc-close")?.addEventListener("click", () => goParentRoute());
  for (const b of Array.from(document.querySelectorAll<HTMLButtonElement>("#m-nav button[data-mtab]"))) {
    b.addEventListener("click", () => {
      if (!isCompact()) return;
      const tab = b.dataset.mtab as MTab;
      const r: RouteState = { tab, sound: app.soundTab, page: "root" };
      if (app.mtab === tab && routeHash(currentRoute()) === routeHash(r)) return;
      goRoute(r, true);
    });
  }
  for (const b of Array.from(document.querySelectorAll<HTMLButtonElement>("#m-sound [data-soundtab]"))) {
    b.addEventListener("click", () => {
      const t = b.dataset.soundtab as SoundTab;
      if (t === "presets") app.soundEngineMode = "presets";
      setSoundTab(t);
    });
  }
  window.addEventListener("pointerup", () => { mixerDragging = false; });
  window.addEventListener("pointercancel", () => { mixerDragging = false; });

  void setupOutDevices();
  void setSurface(app.surface).then(() => updateSeqPlayUI());
  setFollow(app.follow);
  syncSeqControls();

  $("#mixer-btn").addEventListener("click", () => {
    const ov = $("#mixer-overlay");
    ov.classList.toggle("hidden");
    renderMixer();
  });
  $("#snap-btn").addEventListener("click", () => {
    const ov = $("#snap-overlay");
    if (ov.classList.contains("hidden")) void openSnapshots();
    else closeSnapshots();
  });
  $("#screen-btn").addEventListener("click", () => toggleVnc());

  // computer keyboard
  const KEYMAP: Record<string, number> = { a: 0, w: 1, s: 2, e: 3, d: 4, f: 5, t: 6, g: 7, y: 8, h: 9, u: 10, j: 11, k: 12, o: 13, l: 14, p: 15 };
  const down = new Set<string>();
  window.addEventListener("keydown", (e: KeyboardEvent) => {
    if (e.key === "Escape" && mSheet) { closeMobileSheet(); return; }
    const t = e.target;
    if (t instanceof Element && t.matches("input, textarea")) return;
    const k = e.key.toLowerCase();
    if (e.code === "Space") { e.preventDefault(); app.midi.panic(); keyboard.releaseAll(); return; }
    if (k === "m" && app.surface === "pads") { setPadMode(app.padMode === "roll" ? "notes" : "roll"); return; }
    if (k === "z") { shiftOctave(-12); return; }
    if (k === "x") { shiftOctave(12); return; }
    if (KEYMAP[k] == null || down.has(k)) return;
    down.add(k);
    const n = app.octave + KEYMAP[k];
    if (n <= keyboard.end) keyboard.noteOn(n, 100);
  });
  window.addEventListener("keyup", (e: KeyboardEvent) => {
    const k = e.key.toLowerCase();
    if (!down.has(k)) return;
    down.delete(k);
    if (KEYMAP[k] != null) keyboard.noteOff(app.octave + KEYMAP[k]);
  });
  window.addEventListener("blur", () => keyboard.releaseAll());

  window.addEventListener("popstate", (ev: PopStateEvent) => {
    if (!isCompact()) return;
    const st = ev.state as HistState | null;
    if (mSheet && !(st && st.msheet === mSheet)) {
      mSheet = null;
      $opt("#m-sheet")?.classList.add("hidden");
      return;
    }
    applyRoute(parseRouteHash(location.hash || "#/play"));
  });
  mqCompact.addEventListener("change", () => handleCompactChange());
  initMobileRouting();

  void refresh();
  void refreshLp();
  // Mirror the Rust Launchpad surface (LEDs, mode, playhead, decks).
  setInterval(() => { void refreshLp(); }, 500);
  setInterval(async () => {
    const st = await apiState().catch(() => null);
    if (st && st.zynthian && st.zynthian.chains) {
      const before = JSON.stringify(app.z.chains) + JSON.stringify(st.devices ?? []);
      app.z = st.zynthian;
      app.bridge = { devices: st.devices ?? [] };
      if (JSON.stringify(app.z.chains) + JSON.stringify(st.devices ?? []) !== before) render();
      else renderInputChips();
    }
  }, 1500);
}

// Built-in VNC pane: the real Zynthian UI, streamed over /ws/vnc.
let vnc: VncView | null = null;
function toggleVnc(force?: boolean): void {
  const pane = $("#screen-pane");
  const show = force != null ? force : pane.classList.contains("hidden");
  pane.classList.toggle("hidden", !show);
  document.body.dataset.vnc = show ? "1" : "0";
  $("#screen-btn").classList.toggle("on", show);
  if (show) {
    if (!vnc) vnc = new VncView(pane);
    if (!vnc.active) vnc.open();
  } else if (vnc) {
    vnc.destroy();
    vnc = null;
  }
}

boot();
