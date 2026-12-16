// Step sequencer editor, backed by the engine (zynseq via /api/seq/*).
//
// The browser no longer schedules notes or stores patterns: each deck row maps
// to its MIDI channel and the engine's pattern at scene 0 / phrase 0 /
// sequence = channel / track 0 / position 0 (the layout documented in
// src/seq_api.rs).  Edits are sent to the API optimistically so the grid feels
// immediate, then reconciled from the engine's state.  Tempo, transport,
// pattern length and the playhead all come from the engine.
//
// The legacy `seqPatternV1` localStorage key is ignored (not read, not
// written): the engine owns the patterns.

export const SEQ_HINT = "one row per deck — tap steps to build a pattern";
/** Steps shown while the engine state has not arrived / has no pattern. */
export const DEFAULT_STEPS = 16;

const DEFAULT_NOTES = [60, 48, 55, 64, 43, 67, 52, 57];
const DEFAULT_VELOCITY = 100;
const DEFAULT_DURATION = 1;
const MIN_TEMPO = 30;
const MAX_TEMPO = 300;

export interface SeqDeck {
  id: number;
  midi_chan?: number | null;
  title?: string | null;
}

export interface SeqNote {
  step: number;
  note: number;
  velocity: number;
  duration: number;
}

/** One deck channel's engine pattern (mirror of `SeqDeckView` in seq_api.rs). */
export interface SeqDeckState {
  chan: number;
  scene: number;
  phrase: number;
  sequence: number;
  pattern: number | null;
  beats: number;
  steps: number;
  steps_per_beat: number;
  clocks_per_step: number;
  play_state: number;
  play_step: number;
  notes: SeqNote[];
}

/** `GET /api/seq/state` (and the reply of every `/api/seq/*` edit). */
export interface SeqState {
  ok: boolean;
  scene: number;
  phrase: number;
  tempo: number;
  bpb: number;
  beat: number;
  playing: boolean;
  playing_sequences: number;
  step: number;
  decks: SeqDeckState[];
  error?: string;
}

/** `GET /api/seq/playhead`: cheap playhead-only poll. */
export interface SeqPlayheadState {
  ok: boolean;
  beat: number;
  playing: boolean;
  playing_sequences: number;
  step: number;
  decks: { chan: number; play_state: number; play_step: number }[];
  error?: string;
}

export interface SeqCallbacks {
  decks: () => SeqDeck[];
  onTick?: (step: number) => void;
  onChange?: () => void;
}

/** One deck's row: the engine pattern as step -> pitches (a chord per step). */
export interface SeqRow {
  notes: Map<number, number[]>;
  /** Default pitch used by the step grid when toggling an empty step. */
  note: number;
  vel: number;
  /** Engine pattern length in steps (0 while unknown). */
  steps: number;
}

export class Sequencer {
  private decks: () => SeqDeck[];
  private onTick: (step: number) => void;
  private onChange: () => void;

  bpm = 120;
  bpb = 4;
  beat = 0;
  playing = false;
  /** Playhead step of the engine (0 while stopped). */
  step = 0;
  /** Longest engine pattern length across decks (>= DEFAULT_STEPS). */
  length = DEFAULT_STEPS;
  /** Last API error, if any (shown in the UI hint). */
  lastError: string | null = null;

  private rows = new Map<number, SeqRow>();
  private playSteps = new Map<number, number>();
  private notePrefs = new Map<number, number>();
  private queue: Promise<void> = Promise.resolve();
  private pending = 0;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private lastFull = 0;
  private sig = "";

  constructor(opts: SeqCallbacks) {
    this.decks = opts.decks;
    this.onTick = opts.onTick ?? (() => {});
    this.onChange = opts.onChange ?? (() => {});
    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", () => {
        if (!document.hidden) void this.refreshState();
      });
    }
    this.schedule();
    void this.refreshState();
  }

  // ---- row view -----------------------------------------------------------

  private chanOf(deckId: number): number {
    const deck = this.decks().find((d) => d.id === deckId);
    const chan = deck?.midi_chan;
    return typeof chan === "number" && chan >= 0 && chan <= 15 ? chan : 0;
  }

  /** Default grid pitch for a channel: UI preference, else the old per-deck default. */
  private defaultNote(chan: number): number {
    const pref = this.notePrefs.get(chan);
    if (pref != null) return pref;
    const ds = this.decks();
    let idx = ds.findIndex((d) => (typeof d.midi_chan === "number" ? d.midi_chan : 0) === chan);
    if (idx < 0) idx = chan;
    return DEFAULT_NOTES[((idx % DEFAULT_NOTES.length) + DEFAULT_NOTES.length) % DEFAULT_NOTES.length]!;
  }

  row(deckId: number): SeqRow {
    const chan = this.chanOf(deckId);
    let row = this.rows.get(chan);
    if (!row) {
      row = { notes: new Map<number, number[]>(), note: this.defaultNote(chan), vel: DEFAULT_VELOCITY, steps: 0 };
      this.rows.set(chan, row);
    }
    return row;
  }

  /** Engine pattern length of the deck's channel, in steps. */
  stepsFor(deckId: number): number {
    const steps = this.row(deckId).steps;
    return steps > 0 ? steps : DEFAULT_STEPS;
  }

  /** Engine playhead step for a channel (capture uses the current step). */
  private playStep(chan: number): number {
    const step = this.playSteps.get(chan);
    if (this.playing && step != null) return step;
    return this.step > 0 ? this.step : 0;
  }

  // ---- edits (optimistic, reconciled from the engine state) ---------------

  /** Step grid cell: on = the row's default pitch, off = all notes at that step. */
  toggle(deckId: number, step: number): void {
    const row = this.row(deckId);
    const chan = this.chanOf(deckId);
    const existing = row.notes.get(step);
    if (existing && existing.length) {
      row.notes.delete(step);
      for (const note of [...existing]) {
        this.mutate("/api/seq/note", { chan, step, note, remove: true });
      }
    } else {
      const note = row.note;
      row.notes.set(step, [note]);
      this.mutate("/api/seq/note", { chan, step, note, velocity: row.vel, duration: DEFAULT_DURATION });
    }
    this.reconcile();
  }

  /** Piano roll / pads roll: toggle one pitch at one step. */
  toggleRoll(deckId: number, step: number, note: number): void {
    const row = this.row(deckId);
    const chan = this.chanOf(deckId);
    const cur = row.notes.get(step) ?? [];
    if (cur.includes(note)) {
      const next = cur.filter((n) => n !== note);
      if (next.length) row.notes.set(step, next);
      else row.notes.delete(step);
      this.mutate("/api/seq/note", { chan, step, note, remove: true });
    } else {
      row.notes.set(step, [...cur, note].sort((a, b) => a - b));
      this.mutate("/api/seq/note", { chan, step, note, velocity: row.vel, duration: DEFAULT_DURATION });
    }
    this.reconcile();
  }

  /** Note-mode capture: write the played note at the engine's current step. */
  capture(deckId: number, note: number): void {
    const row = this.row(deckId);
    const chan = this.chanOf(deckId);
    const step = this.playStep(chan);
    const cur = row.notes.get(step) ?? [];
    if (cur.includes(note)) return;
    row.notes.set(step, [...cur, note].sort((a, b) => a - b));
    this.mutate("/api/seq/note", { chan, step, note, velocity: row.vel, duration: DEFAULT_DURATION });
    this.reconcile();
  }

  /** Clear one deck's pattern, or every deck pattern when no deck is given. */
  clear(deckId?: number | null): void {
    if (deckId == null) {
      for (const row of this.rows.values()) row.notes.clear();
      this.mutate("/api/seq/clear", {});
    } else {
      const chan = this.chanOf(deckId);
      this.row(deckId).notes.clear();
      this.mutate("/api/seq/clear", { chan });
    }
    this.reconcile();
  }

  /** Default pitch the step grid writes for this deck (UI preference only). */
  setNote(deckId: number, note: number): void {
    const chan = this.chanOf(deckId);
    const n = Number.isFinite(note) ? Math.round(note) : 0;
    const pitch = Math.max(0, Math.min(127, n));
    this.notePrefs.set(chan, pitch);
    this.row(deckId).note = pitch;
  }

  /** Set the engine tempo (`POST /api/seq/tempo`). */
  setTempo(bpm: number): void {
    if (!Number.isFinite(bpm)) return;
    const value = Math.max(MIN_TEMPO, Math.min(MAX_TEMPO, Math.round(bpm * 100) / 100));
    this.bpm = value;
    this.mutate("/api/seq/tempo", { bpm: value });
    this.reconcile();
  }

  /** Set the deck pattern's length in steps (`POST /api/seq/length`). */
  setLength(deckId: number, steps: number): void {
    if (!Number.isFinite(steps)) return;
    const chan = this.chanOf(deckId);
    const row = this.row(deckId);
    const value = Math.max(1, Math.min(4096, Math.round(steps)));
    row.steps = value;
    for (const st of [...row.notes.keys()]) if (st >= value) row.notes.delete(st);
    this.length = Math.max(DEFAULT_STEPS, ...[...this.rows.values()].map((r) => r.steps));
    this.mutate("/api/seq/length", { chan, steps: value });
    this.reconcile();
  }

  /** Transport start (`POST /api/seq/transport`). */
  start(): void {
    if (this.playing) return;
    this.playing = true;
    this.step = 0;
    this.mutate("/api/seq/transport", { action: "start" });
    this.reconcile();
  }

  /** Transport stop (`POST /api/seq/transport`). */
  stop(): void {
    if (!this.playing) return;
    this.playing = false;
    this.step = 0;
    this.onTick(-1);
    this.mutate("/api/seq/transport", { action: "stop" });
    this.reconcile();
  }

  // ---- engine state -------------------------------------------------------

  private applyState(s: SeqState): void {
    this.bpm = s.tempo;
    this.bpb = s.bpb;
    this.beat = s.beat;
    this.playing = s.playing;
    this.step = s.step;
    this.playSteps = new Map(s.decks.map((d) => [d.chan, d.play_step]));
    const rows = new Map<number, SeqRow>();
    for (const deck of s.decks) {
      const notes = new Map<number, number[]>();
      for (const n of deck.notes) {
        const cur = notes.get(n.step);
        if (cur) {
          if (!cur.includes(n.note)) cur.push(n.note);
        } else {
          notes.set(n.step, [n.note]);
        }
      }
      for (const pitches of notes.values()) pitches.sort((a, b) => a - b);
      rows.set(deck.chan, {
        notes,
        note: this.defaultNote(deck.chan),
        vel: DEFAULT_VELOCITY,
        steps: deck.steps,
      });
    }
    this.rows = rows;
    this.length = Math.max(DEFAULT_STEPS, ...s.decks.map((d) => d.steps));
    this.lastFull = Date.now();
    this.onTick(this.playing ? this.step : -1);
    this.reconcile();
  }

  private applyPlayhead(p: SeqPlayheadState): void {
    const wasPlaying = this.playing;
    this.beat = p.beat;
    this.playing = p.playing;
    for (const d of p.decks) this.playSteps.set(d.chan, d.play_step);
    if (p.playing) {
      this.step = p.step;
      this.onTick(p.step);
    } else {
      this.step = 0;
      if (wasPlaying) this.onTick(-1);
    }
    this.reconcile();
  }

  private reconcile(): void {
    const sig = JSON.stringify([
      this.bpm,
      this.bpb,
      this.playing,
      this.length,
      this.lastError,
      [...this.rows.entries()].map(([chan, row]) => [chan, row.note, row.steps, [...row.notes.entries()]]),
    ]);
    if (sig === this.sig) return;
    this.sig = sig;
    this.onChange();
  }

  // ---- API plumbing -------------------------------------------------------

  /** Serialize every request: engine edits then see the previous one's result. */
  private enqueue<T>(task: () => Promise<T>): Promise<T> {
    const run = this.queue.then(task, task);
    this.queue = run.then(() => undefined, () => undefined);
    return run;
  }

  private async requestState(path: string, body?: unknown): Promise<SeqState | null> {
    try {
      const init: RequestInit = body === undefined
        ? { method: "GET" }
        : { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) };
      const res = await fetch(path, init);
      const data = (await res.json()) as SeqState;
      if (!res.ok || data.ok === false) {
        this.lastError = data.error ?? `seq API HTTP ${res.status}`;
        return null;
      }
      this.lastError = null;
      return data;
    } catch (err) {
      this.lastError = err instanceof Error ? err.message : "box unreachable";
      return null;
    }
  }

  /** Queue one engine edit; only the last queued edit reconciles the view. */
  private mutate(path: string, body: unknown): void {
    this.pending++;
    void this.enqueue(async () => {
      try {
        const state = await this.requestState(path, body);
        if (this.pending === 1) {
          if (state) this.applyState(state);
          else {
            this.lastFull = 0;
            this.reconcile();
          }
        }
      } finally {
        this.pending--;
      }
    });
  }

  /** Fetch the engine's full sequencer view now. */
  async refreshState(): Promise<void> {
    const state = await this.enqueue(async () => {
      if (this.pending > 0) return null;
      return this.requestState("/api/seq/state");
    });
    if (state) this.applyState(state);
    else this.reconcile();
  }

  private async refreshPlayhead(): Promise<void> {
    try {
      const res = await fetch("/api/seq/playhead");
      const data = (await res.json()) as SeqPlayheadState;
      if (!res.ok || data.ok === false) {
        this.lastError = data.error ?? `seq API HTTP ${res.status}`;
        this.reconcile();
        return;
      }
      this.lastError = null;
      this.applyPlayhead(data);
    } catch (err) {
      this.lastError = err instanceof Error ? err.message : "box unreachable";
      this.reconcile();
    }
  }

  private async pollOnce(): Promise<void> {
    await this.enqueue(async () => {
      if (this.pending > 0) return;
      // Poll at a low rate while visible/playing; a hidden idle tab stays quiet.
      if (typeof document !== "undefined" && document.hidden && !this.playing) return;
      const stale = Date.now() - this.lastFull >= 2000;
      if (this.playing && !stale) {
        await this.refreshPlayhead();
      } else {
        const state = await this.requestState("/api/seq/state");
        if (state) this.applyState(state);
        else this.reconcile();
      }
    });
  }

  private schedule(): void {
    if (this.timer != null) clearTimeout(this.timer);
    this.timer = setTimeout(() => { void this.tick(); }, this.playing ? 250 : 2000);
  }

  private async tick(): Promise<void> {
    this.timer = null;
    await this.pollOnce();
    this.schedule();
  }
}
