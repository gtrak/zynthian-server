#!/usr/bin/env python3
# SPDX-License-Identifier: GPL-3.0-or-later
#
# Copyright (C) 2026 the zynthian-webui contributors
#
# RPC smoke test for zynthian-bridge.  stdlib only, runs on the box:
#
#   python3 rpc_smoke.py                       # /run/zynthian-bridge/seq.sock
#   ZYNTHIAN_BRIDGE_SOCK=/tmp/seq.sock python3 rpc_smoke.py
#
# Exercises every libzynseq C function the native UI reaches through
# `libseq.<name>` (see PROTOCOL.md, ffi.rs USED_FNS) with safe arguments, prints
# PASS/FAIL/N-A per function and exits non-zero on any failure.  The live engine
# state is saved with getState() before the destructive parts and restored with
# setState() at the end; nothing is written under /zynthian/zynthian-my-data/
# (file-path tests use /tmp only).

import base64
import json
import os
import socket
import struct
import sys
import time

SOCK = os.environ.get("ZYNTHIAN_BRIDGE_SOCK", "/run/zynthian-bridge/seq.sock")

# The complete dispatched surface (ffi.rs USED_FNS): the 89 functions
# zynseq.py reaches through self.libseq (including the four setSequence*
# setters set_sequence_param() resolves dynamically), the 84 direct zyngui /
# zyngine calls, and selectPattern/copyPatternBuffer.
USED_FNS = ["addControl", "addNote", "addPattern", "addProgramChange", "addTempoEvent",
    "addTrackToSequence", "changeDurationAll", "changeDurationList",
    "changeVelocityAll", "changeVelocityList", "clearControl", "clearNotes",
    "clearPattern", "clearSequence", "convertPattern", "convertToJson", "copyPattern",
    "copyPatternBuffer", "createPattern", "duplicatePhrase", "enableChannel",
    "enableMidiRecord", "freeState", "getBeat", "getBeatsInPattern", "getBpb",
    "getBufferEventDataAt", "getChannel", "getClocksPerStep", "getControlDuration",
    "getControlOffset", "getControlValue", "getControlValueEnd", "getEventDataAt",
    "getExtClockPPQN", "getHumanTime", "getHumanVelo", "getInputRest",
    "getInterpolateCC", "getLastStep", "getMetronomeMode", "getMetronomeVolume",
    "getNoteData", "getNoteDuration", "getNoteIndex", "getNoteOffset",
    "getNotePlayChance", "getNoteStart", "getNoteStutterChance", "getNoteStutterSpeed",
    "getNoteStutterVelfx", "getNoteVelocity", "getPPQN", "getPattern", "getPatternAt",
    "getPatternIndex", "getPatternLength", "getPatternPlayhead",
    "getPatternSelectionKeys", "getPatternZoom", "getPatternsInTrack", "getPlayChance",
    "getPlayState", "getPlayingSequences", "getProgramChange", "getProgress",
    "getQuantizeNotes", "getRefNote", "getScale", "getSequenceBpb",
    "getSequenceFollowAction", "getSequenceFollowParam", "getSequenceFollowRepeat",
    "getSequenceLength", "getSequenceName", "getSequencePlayFlags",
    "getSequencePlayPosition", "getSequenceState", "getSequenceTempo", "getState",
    "getStateChange", "getSteps", "getStepsPerBeat", "getSwingAmount", "getSwingDiv",
    "getTempo", "getTempoAt", "getTonic", "getTracksInSequence", "init",
    "insertPhrase", "isEmpty", "isMidiRecord", "isMuted", "isPatternEmpty",
    "isPatternModified", "nudgePhrase", "pastePatternBuffer", "playNote",
    "print_mimalloc_stats", "redoPattern", "redoPatternAll", "removeControl",
    "removeNote", "removePattern", "removePhrase", "removeProgramChange",
    "removeTrackFromSequence", "reset", "resetPatternSnapshots", "savePatternSnapshot",
    "selectPattern", "selectSequence", "sendMidiCommand", "setBeatsInPattern",
    "setBpb", "setChannel", "setControlOffset", "setControlValue", "setExtClockPPQN",
    "setHumanTime", "setHumanVelo", "setInputRest", "setInterpolateCC",
    "setMetronomeMode", "setMetronomeVolume", "setNoteData", "setNoteOffset",
    "setNotePlayChance", "setNotePlayFreq", "setNoteStutterChance",
    "setNoteStutterFreq", "setNoteStutterRamp", "setNoteStutterSpeed",
    "setNoteStutterVelfx", "setNoteVelocity", "setPattern", "setPatternZoom",
    "setPhraseBPB", "setPlayChance", "setPlayState", "setQuantizeNotes", "setRefNote",
    "setScale", "setScene", "setSequenceBpb", "setSequenceFollowAction",
    "setSequenceFollowParam", "setSequenceFollowRepeat", "setSequenceGroup",
    "setSequenceLength", "setSequenceMode", "setSequenceName", "setSequencePlayFlags",
    "setSequencePlayPosition", "setSequenceRepeat", "setSequenceTempo", "setState",
    "setStepsPerBeat", "setSwingAmount", "setSwingDiv", "setTempo", "setTonic", "stop",
    "tapTempo", "toggleMute", "togglePlayState", "transportStart", "transportStop",
    "transportToggle", "transpose", "undoPattern", "undoPatternAll",
    "updateJackPosition", "updateSequenceInfo"]

# Referenced by the native UI through libseq but not exported by libzynseq.so:
# the RPC answers a domain error, which is the documented behaviour.
MISSING_FNS = ["enableMidiLearn", "getFollowAction", "getGroup", "getHorizontalZoom",
    "getPlayMode", "getPlayPosition", "getRepeat", "getSequencesInscene",
    "getTimebaseEventCommand", "getTimebaseEventData", "getTimebaseEventTime",
    "getTimebaseEvents", "getTransportState", "getVerticalZoom", "load",
    "setHorizontalZoom", "setStutterCount", "setStutterDur", "setVerticalZoom",
    "set_timesig"]

# StepEvent, 30 bytes packed: u32 position, f32 offset, f32 duration, ten u8,
# f32 play_chance, f32 stutter_chance.
EV_FMT = "<Iff10Bff"
assert struct.calcsize(EV_FMT) == 30
MAX_STEPS_PATTERN = 256 * 12 * 96


def unpack_event(b):
    if len(b) != 30:
        raise ValueError(f"StepEvent blob is {len(b)} bytes, expected 30")
    f = struct.unpack(EV_FMT, b)
    keys = ("position", "offset", "duration", "command", "val1_start",
            "val2_start", "val1_end", "val2_end", "stut_speed", "stut_velfx",
            "stut_ramp", "play_freq", "stut_freq", "play_chance", "stut_chance")
    return dict(zip(keys, f))


def pack_event(**kw):
    ev = dict(position=0, offset=0.0, duration=1.0, command=0x90, val1_start=60,
              val2_start=100, val1_end=60, val2_end=0, stut_speed=0,
              stut_velfx=0, stut_ramp=0, play_freq=1, stut_freq=1,
              play_chance=1.0, stut_chance=1.0)
    ev.update(kw)
    return struct.pack(EV_FMT, *[ev[k] for k in (
        "position", "offset", "duration", "command", "val1_start",
        "val2_start", "val1_end", "val2_end", "stut_speed", "stut_velfx",
        "stut_ramp", "play_freq", "stut_freq", "play_chance", "stut_chance")])


def state_core(st):
    """The part of a state dump setState() restores faithfully: tempo, bpb,
    scene, patterns with content, and the scene/phrase/sequence skeleton.

    Two upstream setState() behaviours are normalized away:

    * every child sequence's followAction/repeat is rewritten (`followAction !=
      NONE` becomes repeat=255, the newer endless-loop encoding);
    * every sequence track is created with a fresh empty default pattern, so a
      track that had *no* pattern gains an empty one (a new id in `patns`, and
      a non-zero nBeats).  Empty patterns are not part of the state, so track
      assignments to patterns outside `patns` are dropped here."""
    patns = st.get("patns", {})
    core = {k: st[k] for k in ("tempo", "bpb", "scene") if k in st}
    core["patns"] = patns
    scenes = []
    for scene in st.get("scenes", []):
        phrases = []
        for ph in scene.get("phrases", []):
            seqs = []
            for sq in ph.get("sequences", []):
                if not sq:
                    seqs.append(None)
                    continue
                out_sq = {k: v for k, v in sq.items()
                          if k not in ("followAction", "repeat", "nBeats", "nEvents",
                                       "tracks")}
                tracks = []
                for tr in sq.get("tracks", []):
                    tr = dict(tr)
                    if "patns" in tr:
                        tr["patns"] = {k: v for k, v in tr["patns"].items()
                                       if str(v) in patns}
                        if not tr["patns"]:
                            del tr["patns"]
                    tracks.append(tr)
                out_sq["tracks"] = tracks
                seqs.append(out_sq)
            phrases.append({**{k: v for k, v in ph.items() if k != "sequences"},
                            "sequences": seqs})
        scenes.append({"phrases": phrases})
    core["scenes"] = scenes
    return core


def state_diff(a, b, path="", out=None):
    """Collect `path: a != b` strings for the first differences of two states."""
    if out is None:
        out = []
    if len(out) >= 8:
        return out
    if type(a) is not type(b):
        out.append(f"{path}: {a!r} != {b!r}")
    elif isinstance(a, dict):
        for k in sorted(set(a) | set(b)):
            if k not in a:
                out.append(f"{path}/{k}: missing before, after={b[k]!r}"[:160])
            elif k not in b:
                out.append(f"{path}/{k}: missing after, before={a[k]!r}"[:160])
            else:
                state_diff(a[k], b[k], f"{path}/{k}", out)
    elif isinstance(a, list):
        if len(a) != len(b):
            out.append(f"{path}: len {len(a)} != {len(b)}")
        for i, (x, y) in enumerate(zip(a, b)):
            state_diff(x, y, f"{path}[{i}]", out)
    elif a != b:
        out.append(f"{path}: {a!r} != {b!r}"[:160])
    return out


class Reply:
    def __init__(self, msg, blobs):
        self.ok = bool(msg.get("ok"))
        self.result = msg.get("result")
        self.err = msg.get("err")
        self.blobs = blobs

    def __repr__(self):
        return f"Reply(ok={self.ok}, result={self.result!r}, blobs={len(self.blobs)}, err={self.err!r})"


class Rpc:
    """Framed JSON client (4-byte big-endian length + JSON, base64 blobs)."""

    def __init__(self, path, timeout=10.0):
        self.sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        self.sock.settimeout(timeout)
        self.sock.connect(path)
        self.next_id = 1

    def close(self):
        try:
            self.sock.close()
        except OSError:
            pass

    def call(self, fn, *args, blobs=None):
        rid = self.next_id
        self.next_id += 1
        req = {"id": rid, "fn": fn, "args": list(args)}
        if blobs:
            req["blobs"] = [base64.b64encode(bytes(b)).decode("ascii") for b in blobs]
        payload = json.dumps(req).encode("utf-8")
        self.sock.sendall(struct.pack(">I", len(payload)) + payload)
        return self.read_reply(rid)

    def _recv(self, n):
        buf = b""
        while len(buf) < n:
            chunk = self.sock.recv(n - len(buf))
            if not chunk:
                raise ConnectionError("bridge closed the connection")
            buf += chunk
        return buf

    def read_reply(self, rid):
        (n,) = struct.unpack(">I", self._recv(4))
        msg = json.loads(self._recv(n).decode("utf-8"))
        if msg.get("id") != rid:
            raise RuntimeError(f"reply id {msg.get('id')!r} does not match request {rid}")
        blobs = [base64.b64decode(b) for b in msg.get("blobs", [])]
        return Reply(msg, blobs)


class Smoke:
    def __init__(self, rq):
        self.rq = rq
        self.results = {}      # fn -> (status, detail)
        self.notes = {}        # fn -> reason, for N/A and UNTESTED

    # -- reporting ---------------------------------------------------------
    def check(self, fn, ok, detail=""):
        prev = self.results.get(fn)
        if prev and prev[0] == "FAIL":
            if not ok:
                self.results[fn] = ("FAIL", prev[1] + "; " + detail)
            return ok
        self.results[fn] = ("PASS" if ok else "FAIL", detail)
        print(f"  {'PASS' if ok else 'FAIL'}  {fn:26s} {detail}")
        return ok

    def check_aux(self, name, ok, detail=""):
        key = f"({name})"
        prev = self.results.get(key)
        if prev and prev[0] == "FAIL" and ok:
            return False
        self.results[key] = ("PASS" if ok else "FAIL", detail)
        print(f"  {'PASS' if ok else 'FAIL'}  {name:26s} {detail}")
        return ok

    def note(self, fn, reason):
        self.notes[fn] = reason
        self.results.setdefault(fn, ("N/A", reason))

    def report(self):
        used = USED_FNS
        untested = [f for f in used if f not in self.results]
        for f in untested:
            self.results[f] = ("UNTESTED", self.notes.get(f, "not exercised"))
        n_pass = sum(1 for v in self.results.values() if v[0] == "PASS")
        n_fail = sum(1 for v in self.results.values() if v[0] == "FAIL")
        n_na = sum(1 for v in self.results.values() if v[0] == "N/A")
        n_untested = len(untested)
        print("\n=== summary ===")
        print(f"  functions in the RPC surface : {len(used) + len(MISSING_FNS)} "
              f"({len(used)} dispatched + {len(MISSING_FNS)} upstream-missing)")
        print(f"  passed                       : {n_pass}")
        print(f"  failed                       : {n_fail}")
        print(f"  n/a (upstream)               : {n_na}")
        print(f"  untested                     : {n_untested}")
        for f, (st, detail) in sorted(self.results.items()):
            if st in ("FAIL", "UNTESTED", "N/A"):
                print(f"  {st:8s} {f:26s} {self.notes.get(f, detail)}")
        ok = n_fail == 0 and n_untested == 0
        print(f"RPC smoke: {'PASS' if ok else 'FAIL'} "
              f"({n_pass} passed, {n_fail} failed, {n_na} n/a, {n_untested} untested)")
        return ok

    # -- the test run ------------------------------------------------------
    def run(self):
        rq = self.rq

        # ---- health and baseline ----------------------------------------
        r = rq.call("ping")
        self.check_aux("ping", r.ok and r.result == "pong", f"-> {r.result!r}")

        r = rq.call("getState")
        saved_state = r.blobs[0] if (r.ok and r.blobs) else b""
        try:
            saved_json = json.loads(saved_state.decode("utf-8"))
        except Exception:
            saved_json = None
        self.check("getState", r.ok and isinstance(r.result, int)
                   and r.result == len(saved_state) and saved_json is not None,
                   f"{len(saved_state)} bytes, keys={sorted(saved_json or {})}")
        if saved_json is None:
            print("  cannot continue without a state snapshot")
            return

        r = rq.call("getTempo")
        saved_tempo = r.result
        self.check("getTempo", r.ok and isinstance(r.result, (int, float)), f"-> {r.result}")
        r = rq.call("getBpb")
        saved_bpb = r.result
        self.check("getBpb", r.ok and isinstance(r.result, int), f"-> {r.result}")

        r = rq.call("freeState")
        self.check("freeState", r.ok and r.result is None, "client-side no-op")

        r = rq.call("init", blobs=[b"zynseq"])
        self.check("init", r.ok and r.result == 0, "no-op, daemon is already initialised")

        # ---- reset to the default state ---------------------------------
        r = rq.call("reset")
        self.check("reset", r.ok and r.result is None, "")
        r = rq.call("getState")
        st = json.loads(r.blobs[0].decode("utf-8"))
        n_phrases = len(st.get("scenes", [{}])[0].get("phrases", []))
        self.check_aux("reset state", n_phrases == 8, f"{n_phrases} phrases in scene 0")
        # `reset` deleted every pattern; the daemon re-selects pattern 0 so the
        # pattern calls below cannot touch a dangling g_pPattern.  Exercise the
        # client-side call too.
        r = rq.call("selectPattern", 0)
        self.check("selectPattern", r.ok, "pattern 0 is the current pattern")

        # Pattern-buffer guard: before copyPatternBuffer allocates
        # g_pPatternBuffer, getBufferEventDataAt and getNoteData(cp_buffer=true)
        # must answer an RPC error instead of letting libzynseq SIGSEGV.
        r = rq.call("getBufferEventDataAt", 0)
        self.check_aux("guard getBufferEventDataAt",
                       (not r.ok) and "pattern buffer" in (r.err or ""),
                       f"-> {r.err or r.result}")
        r = rq.call("getNoteData", 0, 60, True)
        self.check_aux("guard getNoteData cp_buffer",
                       (not r.ok) and "pattern buffer" in (r.err or ""),
                       f"-> {r.err or r.result}")

        r = rq.call("getPPQN")
        self.check("getPPQN", r.ok and r.result == 1920, f"-> {r.result}")
        r = rq.call("getBeat")
        self.check("getBeat", r.ok and isinstance(r.result, int), f"-> {r.result}")
        r = rq.call("getPlayingSequences")
        self.check("getPlayingSequences", r.ok and r.result == 0, f"-> {r.result}")
        r = rq.call("getProgress")
        self.check("getProgress", r.ok and isinstance(r.result, list) and len(r.result) == 33
                   and all(isinstance(v, (int, float)) for v in r.result),
                   f"{len(r.result or [])} floats")
        r = rq.call("getStateChange", 4096)
        drained = r.result if isinstance(r.result, list) else []
        self.check("getStateChange", r.ok and isinstance(r.result, list),
                   f"{len(drained)} words pending after reset")

        # ---- tempo / timesig / metronome / clock ------------------------
        r = rq.call("setTempo", 123.5)
        self.check("setTempo", r.ok, "-> 123.5")
        r = rq.call("getTempo")
        self.check("getTempo", r.ok and abs(r.result - 123.5) < 1e-9, f"-> {r.result}")
        rq.call("setTempo", saved_tempo)
        r = rq.call("getTempo")
        self.check("getTempo", r.ok and abs(r.result - saved_tempo) < 1e-9,
                   f"restored -> {r.result}")

        r = rq.call("setBpb", 3)
        self.check("setBpb", r.ok, "-> 3")
        r = rq.call("getBpb")
        self.check("getBpb", r.ok and r.result == 3, f"-> {r.result}")
        rq.call("setBpb", saved_bpb)

        r = rq.call("getMetronomeMode")
        saved_metro_mode = r.result
        self.check("getMetronomeMode", r.ok and isinstance(r.result, int), f"-> {r.result}")
        r = rq.call("setMetronomeMode", 0)
        self.check("setMetronomeMode", r.ok, "-> 0 (off)")
        r = rq.call("getMetronomeVolume")
        saved_metro_vol = r.result
        self.check("getMetronomeVolume", r.ok and isinstance(r.result, (int, float)), f"-> {r.result}")
        r = rq.call("setMetronomeVolume", 0.5)
        self.check("setMetronomeVolume", r.ok, "-> 0.5")
        r = rq.call("getExtClockPPQN")
        saved_ppqn = r.result
        self.check("getExtClockPPQN", r.ok and isinstance(r.result, int), f"-> {r.result}")
        r = rq.call("setExtClockPPQN", 24)
        self.check("setExtClockPPQN", r.ok, "-> 24")

        # ---- notes in pattern 0 -----------------------------------------
        r = rq.call("isPatternEmpty", 0)
        self.check("isPatternEmpty", r.ok and r.result is True, f"-> {r.result} (fresh pattern)")
        r = rq.call("addNote", 0, 60, 100, 1.0, 0.0)
        self.check("addNote", r.ok and r.result is True, "step 0, note 60, vel 100, dur 1.0")
        r = rq.call("isPatternEmpty", 0)
        self.check("isPatternEmpty", r.ok and r.result is False, f"-> {r.result} (after addNote)")

        r = rq.call("getNoteData", 0, 60)                       # 3-argument form
        ev3 = unpack_event(r.blobs[0]) if (r.ok and r.blobs) else {}
        self.check("getNoteData", r.ok and r.result >= 0 and ev3.get("position") == 0
                   and ev3.get("val1_start") == 60 and ev3.get("val2_start") == 100
                   and ev3.get("command") == 0x90 and abs(ev3.get("duration", 0) - 1.0) < 1e-6,
                   f"3-arg -> index {r.result}, {ev3}")
        r = rq.call("getNoteData", 0, 60, False)                # 4-argument form
        self.check("getNoteData", r.ok and r.result >= 0 and r.blobs
                   and unpack_event(r.blobs[0]) == ev3,
                   f"4-arg -> index {r.result} matches the 3-arg call")

        blob = pack_event(position=0, command=0x90, val1_start=60, val2_start=90,
                          val1_end=60, val2_end=0, duration=1.0, play_chance=0.5)
        r = rq.call("setNoteData", 0, 60, blobs=[blob])
        self.check("setNoteData", r.ok and r.result >= 0 and r.blobs
                   and unpack_event(r.blobs[0]) == unpack_event(blob),
                   f"-> index {r.result}, struct echoed back")
        r = rq.call("getNoteData", 0, 60)
        ev = unpack_event(r.blobs[0]) if (r.ok and r.blobs) else {}
        self.check("getNoteData", r.ok and ev.get("val2_start") == 90
                   and abs(ev.get("play_chance", 0) - 0.5) < 1e-6,
                   f"after setNoteData: vel={ev.get('val2_start')} chance={ev.get('play_chance')}")
        rq.call("setNoteData", 0, 60, blobs=[pack_event(position=0, val2_start=100)])
        r = rq.call("getNoteData", 0, 60)
        ev = unpack_event(r.blobs[0]) if (r.ok and r.blobs) else {}

        # ---- note accessors / program changes / direct MIDI (zyngui calls) --
        r = rq.call("getNoteIndex", 0, 60)
        self.check("getNoteIndex", r.ok and r.result >= 0, f"-> {r.result}")
        r = rq.call("getNoteStart", 0, 60)
        self.check("getNoteStart", r.ok and r.result == 0, f"-> {r.result}")
        r = rq.call("getNoteVelocity", 0, 60)
        self.check("getNoteVelocity", r.ok and r.result == 100, f"-> {r.result}")
        r = rq.call("setNoteVelocity", 0, 60, 90)
        self.check("setNoteVelocity", r.ok, "-> 90")
        r = rq.call("getNoteVelocity", 0, 60)
        self.check("getNoteVelocity", r.ok and r.result == 90, f"-> {r.result}")
        rq.call("setNoteVelocity", 0, 60, 100)
        r = rq.call("getNoteStutterSpeed", 0, 60)
        self.check("getNoteStutterSpeed", r.ok and r.result == 0, f"-> {r.result}")
        r = rq.call("setNoteStutterSpeed", 0, 60, 3)
        self.check("setNoteStutterSpeed", r.ok, "-> 3")
        r = rq.call("getNoteStutterSpeed", 0, 60)
        self.check("getNoteStutterSpeed", r.ok and r.result == 3, f"-> {r.result}")
        rq.call("setNoteStutterSpeed", 0, 60, 0)
        r = rq.call("getNoteStutterVelfx", 0, 60)
        self.check("getNoteStutterVelfx", r.ok and r.result == 0, f"-> {r.result}")
        r = rq.call("setNoteStutterVelfx", 0, 60, 1)
        self.check("setNoteStutterVelfx", r.ok, "-> 1")
        r = rq.call("getNoteStutterVelfx", 0, 60)
        self.check("getNoteStutterVelfx", r.ok and r.result == 1, f"-> {r.result}")
        rq.call("setNoteStutterVelfx", 0, 60, 0)
        r = rq.call("setNoteStutterRamp", 0, 60, 0)
        self.check("setNoteStutterRamp", r.ok, "-> 0")
        r = rq.call("setNotePlayFreq", 0, 60, 1)
        self.check("setNotePlayFreq", r.ok, "-> 1")
        r = rq.call("setNoteStutterFreq", 0, 60, 1)
        self.check("setNoteStutterFreq", r.ok, "-> 1")
        r = rq.call("getProgramChange", 0)
        self.check("getProgramChange", r.ok and isinstance(r.result, int), f"-> {r.result}")
        r = rq.call("addProgramChange", 0, 5)
        self.check("addProgramChange", r.ok and r.result is True, "-> 5")
        r = rq.call("getProgramChange", 0)
        self.check("getProgramChange", r.ok and r.result == 5, f"-> {r.result}")
        r = rq.call("removeProgramChange", 0)
        self.check("removeProgramChange", r.ok, "step 0")
        r = rq.call("transpose", 0)
        self.check("transpose", r.ok, "-> 0 (no-op)")
        r = rq.call("playNote", 60, 0, 0)
        self.check("playNote", r.ok, "note on with velocity 0")
        r = rq.call("playNote", 60, 0, 0, 0)
        self.check("playNote", r.ok, "4-arg form (duration=0)")
        r = rq.call("sendMidiCommand", 0xB0, 123, 0)
        self.check("sendMidiCommand", r.ok, "CC123 all notes off")
        r = rq.call("getInterpolateCC", 64)
        self.check("getInterpolateCC", r.ok and isinstance(r.result, bool), f"-> {r.result}")
        saved_interp = r.result
        r = rq.call("setInterpolateCC", 64, True)
        self.check("setInterpolateCC", r.ok, "-> True")
        rq.call("setInterpolateCC", 64, bool(saved_interp))
        r = rq.call("getInputRest")
        self.check_aux("getInputRest (initial)", r.ok and isinstance(r.result, int), f"-> {r.result}")
        saved_rest = r.result
        r = rq.call("setInputRest", 127)
        self.check("setInputRest", r.ok, "-> 127")
        r = rq.call("getInputRest")
        self.check("getInputRest", r.ok and r.result == 127, f"-> {r.result}")
        rq.call("setInputRest", saved_rest)
        r = rq.call("isMidiRecord")
        self.check("isMidiRecord", r.ok and r.result is False, f"-> {r.result}")
        r = rq.call("enableMidiRecord", False)
        self.check("enableMidiRecord", r.ok, "-> False")

        r = rq.call("getEventDataAt", 0)
        ev_at = unpack_event(r.blobs[0]) if (r.ok and r.blobs) else {}
        self.check("getEventDataAt", r.ok and r.result >= 0 and ev_at == ev,
                   f"-> index {r.result}, event {ev_at.get('position')}")

        r = rq.call("getNoteDuration", 0, 60)
        self.check("getNoteDuration", r.ok and abs(r.result - 1.0) < 1e-6, f"-> {r.result}")
        r = rq.call("getNoteOffset", 0, 60)
        self.check("getNoteOffset", r.ok and isinstance(r.result, (int, float)), f"-> {r.result}")
        r = rq.call("setNoteOffset", 0, 60, 0.25)
        self.check("setNoteOffset", r.ok, "-> 0.25")
        r = rq.call("getNoteOffset", 0, 60)
        self.check("getNoteOffset", r.ok and abs(r.result - 0.25) < 1e-6, f"-> {r.result}")
        r = rq.call("getNotePlayChance", 0, 60)
        self.check("getNotePlayChance", r.ok and isinstance(r.result, (int, float)), f"-> {r.result}")
        r = rq.call("setNotePlayChance", 0, 60, 0.5)
        self.check("setNotePlayChance", r.ok, "-> 0.5")
        r = rq.call("getNoteStutterChance", 0, 60)
        self.check("getNoteStutterChance", r.ok and isinstance(r.result, (int, float)), f"-> {r.result}")
        r = rq.call("setNoteStutterChance", 0, 60, 0.75)
        self.check("setNoteStutterChance", r.ok, "-> 0.75")

        # ---- controls ----------------------------------------------------
        # CC 64 (sustain) is one of the CCs libzynseq does not interpolate; an
        # interpolated CC gets its duration stretched to the pattern length.
        r = rq.call("addControl", 0, 64, 64, 64, 1.0, 0.0)
        self.check("addControl", r.ok and r.result is True, "step 0, cc 64, 64..64")
        r = rq.call("getControlDuration", 0, 64)
        self.check("getControlDuration", r.ok and abs(r.result - 1.0) < 1e-6, f"-> {r.result}")
        r = rq.call("getControlOffset", 0, 64)
        self.check("getControlOffset", r.ok and isinstance(r.result, (int, float)), f"-> {r.result}")
        r = rq.call("setControlOffset", 0, 64, 0.125)
        self.check("setControlOffset", r.ok, "-> 0.125")
        r = rq.call("getControlValue", 0, 64)
        self.check("getControlValue", r.ok and r.result == 64, f"-> {r.result}")
        r = rq.call("getControlValueEnd", 0, 64)
        self.check("getControlValueEnd", r.ok and r.result == 64, f"-> {r.result}")
        r = rq.call("setControlValue", 0, 64, 64, 64)
        self.check("setControlValue", r.ok, "-> 64..64")

        # ---- selection keys + list edits + pattern clipboard -------------
        r = rq.call("getPatternSelectionKeys", 0, 100)
        keys = []
        if r.ok and r.blobs:
            keys = list(struct.unpack(f"<{len(r.blobs[0]) // 4}I", r.blobs[0]))
        self.check("getPatternSelectionKeys",
                   r.ok and r.result == len(keys) and keys == [60 * MAX_STEPS_PATTERN + 0],
                   f"-> {r.result} keys {keys}")
        key_blob = struct.pack("<I", keys[0]) if keys else b""

        r = rq.call("changeDurationAll", 0.5)
        self.check("changeDurationAll", r.ok, "-> +0.5 steps")
        r = rq.call("changeDurationList", 250.0, 1, blobs=[key_blob])
        self.check("changeDurationList", r.ok, "1 key from blob")
        r = rq.call("changeVelocityAll", 10)
        self.check("changeVelocityAll", r.ok, "-> +10")
        r = rq.call("changeVelocityList", 5.0, 1, blobs=[key_blob])
        self.check("changeVelocityList", r.ok, "1 key from blob")
        r = rq.call("getNoteData", 0, 60)
        ev = unpack_event(r.blobs[0]) if (r.ok and r.blobs) else {}
        self.check_aux("list edits", abs(ev.get("duration", 0) - 251.5) < 1e-3
                       and 110 <= ev.get("val2_start", 0) <= 127,
                       f"duration={ev.get('duration')} velocity={ev.get('val2_start')}")
        # back to sane values before the state snapshot is compared
        rq.call("changeDurationList", -250.5, 1, blobs=[key_blob])
        rq.call("changeVelocityList", -10.0, 1, blobs=[key_blob])

        r = rq.call("copyPatternBuffer", 0, 0, 0xFFFFFFFF, 0, 127, False)
        self.check("copyPatternBuffer", r.ok and r.result >= 1, f"-> {r.result} events copied")
        r = rq.call("getBufferEventDataAt", 0)
        ev_buf = unpack_event(r.blobs[0]) if (r.ok and r.blobs) else {}
        self.check("getBufferEventDataAt", r.ok and r.result >= 0
                   and ev_buf.get("val1_start") == 60,
                   f"-> index {r.result}, note {ev_buf.get('val1_start')}")
        # With g_pPatternBuffer allocated, getNoteData(cp_buffer=true) works.
        r = rq.call("getNoteData", 0, 60, True)
        self.check_aux("getNoteData cp_buffer=true", r.ok and r.result >= 0,
                       f"-> index {r.result}")
        r = rq.call("pastePatternBuffer", 1, 0, 0.0, 0, False)
        self.check("pastePatternBuffer", r.ok, "buffer onto pattern 1")
        r = rq.call("isPatternEmpty", 1)
        self.check("isPatternEmpty", r.ok and r.result is False, f"-> {r.result} (after paste)")

        # ---- pattern expression -----------------------------------------
        r = rq.call("getSwingDiv")
        self.check("getSwingDiv", r.ok and isinstance(r.result, int), f"-> {r.result}")
        r = rq.call("setSwingDiv", 1)
        self.check("setSwingDiv", r.ok, "-> 1")
        r = rq.call("getSwingAmount")
        self.check("getSwingAmount", r.ok and isinstance(r.result, (int, float)), f"-> {r.result}")
        r = rq.call("setSwingAmount", 0.25)
        self.check("setSwingAmount", r.ok, "-> 0.25")
        r = rq.call("getHumanTime")
        self.check("getHumanTime", r.ok and isinstance(r.result, (int, float)), f"-> {r.result}")
        r = rq.call("setHumanTime", 0.1)
        self.check("setHumanTime", r.ok, "-> 0.1")
        r = rq.call("getHumanVelo")
        self.check("getHumanVelo", r.ok and isinstance(r.result, (int, float)), f"-> {r.result}")
        r = rq.call("setHumanVelo", 0.2)
        self.check("setHumanVelo", r.ok, "-> 0.2")
        r = rq.call("getPlayChance")
        self.check("getPlayChance", r.ok and isinstance(r.result, (int, float)), f"-> {r.result}")
        r = rq.call("setPlayChance", 1.0)
        self.check("setPlayChance", r.ok, "-> 1.0")

        # ---- extra pattern helpers (zyngui direct calls) ----------------
        r = rq.call("getSteps")
        self.check("getSteps", r.ok and isinstance(r.result, int) and r.result > 0, f"-> {r.result}")
        r = rq.call("getStepsPerBeat")
        self.check("getStepsPerBeat", r.ok and isinstance(r.result, int) and r.result > 0,
                   f"-> {r.result}")
        saved_steps_per_beat = r.result
        r = rq.call("setStepsPerBeat", saved_steps_per_beat)
        self.check("setStepsPerBeat", r.ok, f"kept -> {saved_steps_per_beat}")
        r = rq.call("getLastStep")
        self.check("getLastStep", r.ok and isinstance(r.result, int), f"-> {r.result}")
        r = rq.call("getPatternZoom")
        self.check("getPatternZoom", r.ok and isinstance(r.result, int), f"-> {r.result}")
        saved_zoom = r.result
        r = rq.call("setPatternZoom", saved_zoom)
        self.check("setPatternZoom", r.ok, f"kept -> {saved_zoom}")
        r = rq.call("getBeatsInPattern", 0)
        self.check("getBeatsInPattern", r.ok and isinstance(r.result, int), f"-> {r.result}")
        saved_beats = r.result
        r = rq.call("setBeatsInPattern", 0, saved_beats)
        self.check("setBeatsInPattern", r.ok, f"kept -> {saved_beats}")
        r = rq.call("getPatternLength", 0)
        self.check("getPatternLength", r.ok and isinstance(r.result, int), f"-> {r.result}")
        r = rq.call("getClocksPerStep", 0)
        self.check("getClocksPerStep", r.ok and isinstance(r.result, int), f"-> {r.result}")
        r = rq.call("getPatternIndex")
        self.check("getPatternIndex", r.ok and r.result == 0, f"-> {r.result}")
        r = rq.call("getPatternPlayhead")
        self.check("getPatternPlayhead", r.ok and isinstance(r.result, int), f"-> {r.result}")
        r = rq.call("getScale")
        self.check("getScale", r.ok and isinstance(r.result, int), f"-> {r.result}")
        saved_scale = r.result
        r = rq.call("setScale", saved_scale)
        self.check("setScale", r.ok, f"kept -> {saved_scale}")
        r = rq.call("getTonic")
        self.check("getTonic", r.ok and isinstance(r.result, int), f"-> {r.result}")
        saved_tonic = r.result
        r = rq.call("setTonic", saved_tonic)
        self.check("setTonic", r.ok, f"kept -> {saved_tonic}")
        r = rq.call("getRefNote")
        self.check("getRefNote", r.ok and isinstance(r.result, int), f"-> {r.result}")
        saved_ref_note = r.result
        r = rq.call("setRefNote", saved_ref_note)
        self.check("setRefNote", r.ok, f"kept -> {saved_ref_note}")
        r = rq.call("getQuantizeNotes")
        self.check("getQuantizeNotes", r.ok and isinstance(r.result, int), f"-> {r.result}")
        saved_quantize = r.result
        r = rq.call("setQuantizeNotes", saved_quantize)
        self.check("setQuantizeNotes", r.ok, f"kept -> {saved_quantize}")
        r = rq.call("isPatternModified")
        self.check("isPatternModified", r.ok and isinstance(r.result, bool), f"-> {r.result}")
        r = rq.call("savePatternSnapshot")
        self.check("savePatternSnapshot", r.ok, "")
        r = rq.call("resetPatternSnapshots")
        self.check("resetPatternSnapshots", r.ok, "")
        r = rq.call("undoPattern")
        self.check("undoPattern", r.ok and isinstance(r.result, bool), f"-> {r.result}")
        r = rq.call("redoPattern")
        self.check("redoPattern", r.ok and isinstance(r.result, bool), f"-> {r.result}")
        r = rq.call("undoPatternAll")
        self.check("undoPatternAll", r.ok and isinstance(r.result, bool), f"-> {r.result}")
        r = rq.call("redoPatternAll")
        self.check("redoPatternAll", r.ok and isinstance(r.result, bool), f"-> {r.result}")
        r = rq.call("print_mimalloc_stats")
        self.check("print_mimalloc_stats", r.ok, "(stats go to the bridge journal)")

        # Scratch pattern for destructive edits (removeNote/clearNotes/...).
        r = rq.call("createPattern")
        self.check("createPattern", r.ok and isinstance(r.result, int) and r.result > 0,
                   f"-> {r.result}")
        scratch = r.result
        r = rq.call("copyPattern", 0, scratch)
        self.check("copyPattern", r.ok, f"pattern 0 -> {scratch}")
        r = rq.call("isPatternEmpty", scratch)
        self.check("isPatternEmpty", r.ok and r.result is False, f"-> {r.result} (copied)")
        rq.call("selectPattern", scratch)
        r = rq.call("removeNote", 0, 60)
        self.check("removeNote", r.ok, "step 0 note 60")
        r = rq.call("getNoteIndex", 0, 60)
        self.check("getNoteIndex", r.ok and r.result == -1, f"-> {r.result} (after removeNote)")
        r = rq.call("addNote", 0, 62, 90, 1.0, 0.0)
        self.check("addNote", r.ok and r.result is True, "scratch: step 0 note 62")
        r = rq.call("clearNotes")
        self.check("clearNotes", r.ok, "")
        r = rq.call("getNoteIndex", 0, 62)
        self.check("getNoteIndex", r.ok and r.result == -1, f"-> {r.result} (after clearNotes)")
        r = rq.call("addControl", 0, 74, 10, 20, 1.0, 0.0)
        self.check("addControl", r.ok and r.result is True, "scratch: step 0 cc 74")
        r = rq.call("removeControl", 0, 74)
        self.check("removeControl", r.ok, "step 0 cc 74")
        rq.call("addControl", 0, 74, 10, 20, 1.0, 0.0)
        r = rq.call("clearControl", 74)
        self.check("clearControl", r.ok, "cc 74")
        r = rq.call("clearPattern", scratch)
        self.check("clearPattern", r.ok, f"pattern {scratch}")
        r = rq.call("isPatternEmpty", scratch)
        self.check("isPatternEmpty", r.ok and r.result is True,
                   f"-> {r.result} (after clearPattern)")
        r = rq.call("selectPattern", 0)
        self.check("selectPattern", r.ok, "back to pattern 0")

        # ---- scenes, sequences, tracks ----------------------------------
        r = rq.call("getPattern", 0, 0, 0, 0, 0)
        self.check("getPattern", r.ok and isinstance(r.result, int), f"-> {r.result}")
        r = rq.call("getPatternAt", 0, 0, 0, 0, 0)
        self.check("getPatternAt", r.ok and isinstance(r.result, int), f"-> {r.result}")
        r = rq.call("getChannel", 0, 0, 0, 0)
        self.check("getChannel", r.ok and isinstance(r.result, int), f"-> {r.result}")
        r = rq.call("getTracksInSequence", 0, 0, 0)
        self.check("getTracksInSequence", r.ok and r.result >= 1, f"-> {r.result}")
        saved_tracks = r.result
        r = rq.call("getPatternsInTrack", 0, 0, 0, 0)
        self.check("getPatternsInTrack", r.ok and isinstance(r.result, int), f"-> {r.result}")
        r = rq.call("getSequenceLength", 0, 0, 0)
        self.check("getSequenceLength", r.ok and isinstance(r.result, int), f"-> {r.result}")
        saved_seq_len = r.result
        r = rq.call("setSequenceLength", 0, 0, 0, saved_seq_len)
        self.check("setSequenceLength", r.ok, f"kept -> {saved_seq_len}")
        r = rq.call("getSequenceState", 0, 0, 0)
        self.check("getSequenceState", r.ok and isinstance(r.result, int), f"-> {r.result}")
        r = rq.call("getPlayState", 0, 0, 0)
        self.check("getPlayState", r.ok and r.result == 0, f"-> {r.result}")
        r = rq.call("isEmpty", 0, 0, 0)
        self.check("isEmpty", r.ok and isinstance(r.result, bool), f"-> {r.result}")
        r = rq.call("isMuted", 0, 0, 0, 0)
        self.check("isMuted", r.ok and isinstance(r.result, bool), f"-> {r.result}")
        r = rq.call("toggleMute", 0, 0, 0, 0)
        self.check("toggleMute", r.ok, "")
        rq.call("toggleMute", 0, 0, 0, 0)  # restore
        r = rq.call("getSequencePlayPosition", 0, 0, 0)
        self.check("getSequencePlayPosition", r.ok and isinstance(r.result, int), f"-> {r.result}")
        r = rq.call("setSequencePlayPosition", 0, 0, 0, 0)
        self.check("setSequencePlayPosition", r.ok, "-> 0")
        r = rq.call("addTrackToSequence", 0, 0, 0)
        self.check("addTrackToSequence", r.ok and isinstance(r.result, int),
                   f"-> track {r.result}")
        added_track = r.result
        r = rq.call("getTracksInSequence", 0, 0, 0)
        self.check("getTracksInSequence", r.ok and r.result == saved_tracks + 1,
                   f"-> {r.result} (after addTrackToSequence)")
        r = rq.call("removeTrackFromSequence", 0, 0, 0, added_track)
        self.check("removeTrackFromSequence", r.ok, f"track {added_track}")
        r = rq.call("getTracksInSequence", 0, 0, 0)
        self.check("getTracksInSequence", r.ok and r.result == saved_tracks,
                   f"-> {r.result} (restored)")
        r = rq.call("clearSequence", 0, 0, 1)
        self.check("clearSequence", r.ok, "empty lane 1")
        r = rq.call("setPhraseBPB", 0, 0, 4)
        self.check("setPhraseBPB", r.ok, "-> 4")
        r = rq.call("selectSequence", 0, 0, 0)
        self.check("selectSequence", r.ok and isinstance(r.result, bool), f"-> {r.result}")
        r = rq.call("setScene", 0)
        self.check("setScene", r.ok and isinstance(r.result, bool), f"-> {r.result}")
        r = rq.call("updateSequenceInfo")
        self.check("updateSequenceInfo", r.ok, "")
        r = rq.call("updateJackPosition")
        self.check("updateJackPosition", r.ok, "")
        r = rq.call("setPlayState", 0, 0, 0, 0)
        self.check("setPlayState", r.ok, "-> STOPPED")
        r = rq.call("getPlayState", 0, 0, 0)
        self.check("getPlayState", r.ok and r.result == 0, f"-> {r.result}")
        r = rq.call("togglePlayState", 0, 0, 1)
        self.check("togglePlayState", r.ok, "sequence lane 1")
        rq.call("setPlayState", 0, 0, 1, 0)  # stop immediately, empty lane
        rq.call("transportStop", 255)
        r = rq.call("stop")
        self.check("stop", r.ok, "")
        r = rq.call("addPattern", 0, 0, 0, 0, 0, 0, True)
        self.check("addPattern", r.ok and isinstance(r.result, bool), f"-> {r.result}")
        r = rq.call("getPattern", 0, 0, 0, 0, 0)
        self.check("getPattern", r.ok and r.result == 0, f"-> {r.result} (pattern 0 at track 0 pos 0)")
        r = rq.call("removePattern", 0, 0, 0, 0, 0)
        self.check("removePattern", r.ok, "")

        r = rq.call("setChannel", 0, 0, 0, 0, 1)
        self.check("setChannel", r.ok, "track 0 -> channel 1")
        rq.call("setChannel", 0, 0, 0, 0, 0)
        r = rq.call("setSequenceMode", 0, 0, 0, 1)
        self.check("setSequenceMode", r.ok, "-> 1")
        r = rq.call("setSequenceGroup", 0, 0, 0, 0)
        self.check("setSequenceGroup", r.ok, "-> 0")
        r = rq.call("setSequenceName", 0, 0, 0, blobs=["smoke-Ω".encode("utf-8")])
        self.check("setSequenceName", r.ok, "non-ASCII UTF-8 name")
        r = rq.call("getSequenceName", 0, 0, 0)
        self.check("getSequenceName", r.ok and r.blobs and r.blobs[0] == "smoke-Ω".encode("utf-8")
                   and r.result == len(r.blobs[0]),
                   f"-> {r.blobs[0] if r.blobs else None!r}")
        r = rq.call("setSequenceRepeat", 0, 0, 0, 1)
        self.check("setSequenceRepeat", r.ok, "-> 1")
        r = rq.call("setSequenceTempo", 0, 0, 0, 140.0)
        self.check("setSequenceTempo", r.ok, "-> 140")
        r = rq.call("getSequenceTempo", 0, 0, 0)
        self.check("getSequenceTempo", r.ok and abs(r.result - 140.0) < 1e-3, f"-> {r.result}")
        r = rq.call("setSequenceBpb", 0, 0, 0, 4)
        self.check("setSequenceBpb", r.ok, "-> 4")
        r = rq.call("getSequenceBpb", 0, 0, 0)
        self.check("getSequenceBpb", r.ok and r.result == 4, f"-> {r.result}")
        r = rq.call("setSequenceFollowAction", 0, 0, 0, 0)
        self.check("setSequenceFollowAction", r.ok, "-> 0")
        r = rq.call("getSequenceFollowAction", 0, 0, 0)
        self.check("getSequenceFollowAction", r.ok and r.result == 0, f"-> {r.result}")
        r = rq.call("setSequenceFollowParam", 0, 0, 0, 0)
        self.check("setSequenceFollowParam", r.ok, "-> 0")
        r = rq.call("getSequenceFollowParam", 0, 0, 0)
        self.check("getSequenceFollowParam", r.ok and r.result == 0, f"-> {r.result}")
        r = rq.call("setSequenceFollowRepeat", 0, 0, 0, 0)
        self.check("setSequenceFollowRepeat", r.ok, "-> 0")
        r = rq.call("getSequenceFollowRepeat", 0, 0, 0)
        self.check("getSequenceFollowRepeat", r.ok and r.result == 0, f"-> {r.result}")
        r = rq.call("setSequencePlayFlags", 0, 0, 0, 0)
        self.check("setSequencePlayFlags", r.ok, "-> 0")
        r = rq.call("getSequencePlayFlags", 0, 0, 0)
        self.check("getSequencePlayFlags", r.ok and r.result == 0, f"-> {r.result}")
        r = rq.call("addTempoEvent", 0, 0, 0, 140.0, 2, 0)
        self.check("addTempoEvent", r.ok, "140 BPM at bar 2")
        r = rq.call("getTempoAt", 0, 0, 0, 2, 0)
        self.check("getTempoAt", r.ok and abs(r.result - 140.0) < 1e-3, f"-> {r.result}")

        # ---- phrase editing ---------------------------------------------
        r = rq.call("insertPhrase", 0, 8)
        self.check("insertPhrase", r.ok, "phrase 8")
        r = rq.call("duplicatePhrase", 0, 8)
        self.check("duplicatePhrase", r.ok, "duplicate phrase 8 -> 9")
        r = rq.call("nudgePhrase", 0, 8, True)
        self.check("nudgePhrase", r.ok, "swap 8/9")
        r = rq.call("removePhrase", 0, 9)
        self.check("removePhrase", r.ok, "drop 9")
        r = rq.call("removePhrase", 0, 8)
        self.check("removePhrase", r.ok, "drop 8")

        # ---- transport / channels ---------------------------------------
        r = rq.call("transportStart", 3)
        self.check("transportStart", r.ok, "client id 3")
        r = rq.call("transportToggle", 3)
        self.check("transportToggle", r.ok, "stops client 3 again")
        r = rq.call("transportStop", 3)
        self.check("transportStop", r.ok, "client id 3")
        r = rq.call("transportStop", 255)
        self.check_aux("transport stopped", r.ok, "all clients")
        r = rq.call("enableChannel", 0, True)
        self.check("enableChannel", r.ok, "channel 0 on")
        r = rq.call("enableChannel", 0, False)
        self.check("enableChannel", r.ok, "channel 0 off")
        r = rq.call("tapTempo")
        self.check("tapTempo", r.ok, "single tap is a no-op upstream")

        # ---- setPattern + legacy file conversion ------------------------
        patn = {
            "beats": 4, "steps": 16, "scale": 0, "tonic": 0, "refNote": 60,
            "zoom": 0, "quantize": 0, "swingDiv": 1, "swing": 0.0,
            "humanTime": 0.0, "humanVel": 0.0, "chance": 100,
            "events": [[0, 0.0, 1.0, 144, 62, 62, 100, 0, 0, 0, 0, 100, 1, 100, 1]],
        }
        r = rq.call("setPattern", 2, blobs=[json.dumps(patn).encode("utf-8")])
        self.check("setPattern", r.ok, "pattern 2 from JSON")
        r = rq.call("isPatternEmpty", 2)
        self.check("isPatternEmpty", r.ok and r.result is False, f"-> {r.result} (pattern 2)")

        missing = "/tmp/zynthian-bridge-smoke-missing-file"
        if os.path.exists(missing):
            os.unlink(missing)
        r = rq.call("convertToJson", blobs=[missing.encode("utf-8")])
        self.check("convertToJson", r.ok and r.result == 2 and r.blobs == [b"{}"],
                   f"missing file -> {r.blobs}")
        r = rq.call("convertPattern", blobs=[missing.encode("utf-8")])
        self.check("convertPattern", r.ok and r.result == -1 and r.blobs == [],
                   f"missing file -> result {r.result} (NULL)")
        garbage = "/tmp/zynthian-bridge-smoke-garbage.bin"
        with open(garbage, "wb") as f:
            f.write(b"vers" + struct.pack(">I", 16) + b"\x00" * 16)
        try:
            # version 0: convertPattern returns NULL, convertToJson returns "{}"
            r = rq.call("convertPattern", blobs=[garbage.encode("utf-8")])
            self.check("convertPattern", r.ok and r.result == -1 and r.blobs == [],
                       f"unsupported version -> result {r.result} (NULL)")
            r = rq.call("convertToJson", blobs=[garbage.encode("utf-8")])
            self.check("convertToJson", r.ok and r.result == 2 and r.blobs == [b"{}"],
                       f"unsupported version -> {r.blobs}")
        finally:
            os.unlink(garbage)

        # Minimal legacy RIFF files: a `vers` block and nothing else exercises
        # the success paths (version 11 for convertPattern; convertToJson only
        # accepts up to version 10).
        patn_file = "/tmp/zynthian-bridge-smoke-legacy.zynseq"
        seq_file = "/tmp/zynthian-bridge-smoke-legacy-seq.zynseq"
        with open(patn_file, "wb") as f:
            f.write(b"vers" + struct.pack(">I", 10) + struct.pack(">I", 11) + b"\x00" * 6)
        with open(seq_file, "wb") as f:
            f.write(b"vers" + struct.pack(">I", 16) + struct.pack(">I", 10) + b"\x00" * 16)
        try:
            r = rq.call("convertPattern", blobs=[patn_file.encode("utf-8")])
            ok = r.ok and r.result >= 0 and r.blobs and r.result == len(r.blobs[0])
            try:
                json.loads(r.blobs[0])
            except Exception:
                ok = False
            self.check("convertPattern", bool(ok),
                       f"legacy v11 file -> result {r.result}, {r.blobs[0] if r.blobs else b''}")
            r = rq.call("convertToJson", blobs=[seq_file.encode("utf-8")])
            ok = r.ok and r.result >= 0 and r.blobs and r.result == len(r.blobs[0])
            try:
                json.loads(r.blobs[0])
            except Exception:
                ok = False
            self.check("convertToJson", bool(ok),
                       f"legacy v10 file -> result {r.result}, {r.blobs[0] if r.blobs else b''}")
        finally:
            os.unlink(patn_file)
            os.unlink(seq_file)

        # ---- upstream-missing functions ---------------------------------
        for fn in MISSING_FNS:
            r = rq.call(fn)
            if r.ok:
                self.check(fn, False, f"unexpected success: {r.result!r}")
            else:
                print(f"  N/A   {fn:26s} {r.err}")
                self.notes[fn] = f"not in libzynseq.so: {r.err}"
                self.results[fn] = ("N/A", r.err)

        # ---- non-ASCII state round trip ---------------------------------
        r = rq.call("getState")
        with_name = r.blobs[0]
        st = json.loads(with_name.decode("utf-8"))
        name = st["scenes"][0]["phrases"][0]["sequences"][0]["name"]
        r = rq.call("setState", blobs=[with_name])
        self.check("setState", r.ok and r.result is True, f"restore {len(with_name)}-byte UTF-8 state")
        r = rq.call("getState")
        after = json.loads(r.blobs[0].decode("utf-8"))
        same = r.ok and state_core(after) == state_core(st)
        self.check("getState", same,
                   "state with a non-ASCII sequence name survives setState/getState")
        if not same:
            for line in state_diff(state_core(st), state_core(after)):
                print(f"        {line}")
        self.check_aux("non-ASCII name", name == "smoke-Ω", f"-> {name!r}")

        # ---- timing ------------------------------------------------------
        t0 = time.perf_counter()
        n = 200
        for _ in range(n):
            rq.call("getBeat")
        beat_us = (time.perf_counter() - t0) * 1e6 / n
        t0 = time.perf_counter()
        for _ in range(n):
            rq.call("getProgress")
        prog_us = (time.perf_counter() - t0) * 1e6 / n
        self.check_aux("timing", beat_us < 5000 and prog_us < 20000,
                       f"getBeat {beat_us:.0f} µs/call, getProgress {prog_us:.0f} µs/call")

        # ---- state-change fan-out: two clients, one copy each -----------
        rq2 = Rpc(SOCK)
        try:
            rq.call("getStateChange", 4096)
            rq2.call("getStateChange", 4096)
            # setChannel marks the sequence's track as changed -> one word.
            rq.call("setChannel", 0, 0, 0, 0, 2)
            time.sleep(0.05)
            a = rq.call("getStateChange", 4096)
            b = rq2.call("getStateChange", 4096)
            a2 = rq.call("getStateChange", 4096)
            self.check_aux("getStateChange fan-out",
                           a.ok and b.ok and a.result and a.result == b.result,
                           f"A={a.result} B={b.result}")
            self.check_aux("getStateChange per-client queue",
                           a2.ok and a2.result == [],
                           f"A drained twice -> {a2.result} (B's copy untouched)")
            rq.call("setChannel", 0, 0, 0, 0, 0)
            time.sleep(0.05)
            rq.call("getStateChange", 4096)
            rq2.call("getStateChange", 4096)
        finally:
            rq2.close()

        # ---- restore the live engine state -------------------------------
        r = rq.call("setState", blobs=[saved_state])
        restored_ok = r.ok and r.result is True
        r = rq.call("getState")
        st_now = json.loads(r.blobs[0].decode("utf-8"))
        same = restored_ok and state_core(st_now) == state_core(saved_json)
        self.check("setState", same, f"restored the {len(saved_state)}-byte snapshot")
        if not same:
            for line in state_diff(state_core(saved_json), state_core(st_now)):
                print(f"        {line}")
        r = rq.call("getTempo")
        self.check("getTempo", r.ok and abs(r.result - saved_tempo) < 1e-9,
                   f"restored -> {r.result}")
        r = rq.call("setExtClockPPQN", saved_ppqn)
        rq.call("setMetronomeMode", saved_metro_mode)
        rq.call("setMetronomeVolume", saved_metro_vol)


def main():
    print(f"RPC smoke against {SOCK}")
    rq = Rpc(SOCK)
    try:
        st = Smoke(rq)
        st.run()
        ok = st.report()
    finally:
        rq.close()
    return 0 if ok else 1


if __name__ == "__main__":
    sys.exit(main())
