import { describe, expect, test } from "bun:test"
import { decodePushEvent } from "../services/events.js"

describe("server push event decoding", () => {
  test("decodes state, lp, mpk, seq, playhead, record, arrangement and scenes", () => {
    const state = decodePushEvent({
      type: "state",
      state: {
        midi_slot: null,
        audio_listeners: 0,
        devices: [],
        ports: [],
        zynthian: { chains: [], devices: [], ts: 1, active_chain_id: null },
      },
    })
    expect(state?._tag).toBe("State")

    const lp = decodePushEvent({ type: "lp", state: { ok: true, padMode: "stepper", leds: {} } })
    expect(lp?._tag).toBe("Lp")
    const mpk = decodePushEvent({ type: "mpk", state: { ok: true, rev: 3, devices: [], decks: [] } })
    expect(mpk?._tag).toBe("Mpk")

    const seq = decodePushEvent({
      type: "seq",
      phrase: 2,
      state: { ok: true, rev: 7, scene: 0, phrase: 2, tempo: 120, bpb: 4, beat: 0, playing: false, playing_sequences: 0, step: 0, decks: [] },
    })
    expect(seq).toMatchObject({ _tag: "Seq", phrase: 2, error: null, state: { rev: 7, phrase: 2 } })

    const seqError = decodePushEvent({ type: "seq", phrase: 3, error: "phrase 3 does not exist" })
    expect(seqError).toEqual({ _tag: "Seq", phrase: 3, state: null, error: "phrase 3 does not exist" })

    const playhead = decodePushEvent({
      type: "playhead",
      phrase: 0,
      view: { ok: true, rev: 8, beat: 1, playing: true, playing_sequences: 6, step: 2, position: 2.5, tempo: 120, bpb: 4, steps_per_beat: 4, decks: [] },
    })
    expect(playhead).toMatchObject({ _tag: "Playhead", phrase: 0, playhead: { rev: 8, step: 2, position: 2.5 } })

    const record = decodePushEvent({ type: "record", status: { ok: true, recording: false, phrase: 0, quantize: 0.5, notes: [] } })
    expect(record?._tag).toBe("Record")

    const arrangement = decodePushEvent({
      type: "arrangement",
      view: { ok: true, items: [{ phrase: 0, repeats: 2 }], loop: true, playing: false, currentIndex: null, currentRepeat: 0 },
    })
    expect(arrangement).toMatchObject({ _tag: "Arrangement", view: { items: [{ phrase: 0, repeats: 2 }] } })

    expect(decodePushEvent({ type: "scenes" })).toEqual({ _tag: "Scenes" })
  })

  test("ignores malformed or unknown push frames", () => {
    expect(decodePushEvent(null)).toBeNull()
    expect(decodePushEvent({ type: "unknown" })).toBeNull()
    expect(decodePushEvent({ type: "seq", phrase: 0, state: { decks: "bad" } })).toBeNull()
    expect(decodePushEvent({ type: "playhead", phrase: 0, view: { decks: [{ chan: "x" }] } })).toBeNull()
  })
})
