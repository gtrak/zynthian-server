#!/usr/bin/env python3
# SPDX-License-Identifier: GPL-3.0-or-later
#
# Copyright (C) 2026 the zynthian-webui contributors
#
# Parity check: the bridge's RPC answers must equal what the same libzynseq
# does in-process.  The reference is an *isolated* lib instance in a child
# process (`init("zynseq_test")`, never the live `zynseq` engine), so the
# comparison cannot disturb the box's sequencer.
#
#   python3 parity.py                          # default socket
#   ZYNTHIAN_BRIDGE_SOCK=/tmp/seq.sock python3 parity.py
#
# The state-affecting sequence is run on both sides: reset, setTempo/getTempo,
# addNote/getNoteData, setBpb/getBpb, getPPQN, getProgress and getState (JSON
# compared structurally).  The bridge's live state is saved before and restored
# afterwards.  Exits non-zero on any mismatch or timeout.

import base64
import ctypes
import json
import os
import struct
import subprocess
import sys
import time

SOCK = os.environ.get("ZYNTHIAN_BRIDGE_SOCK", "/run/zynthian-bridge/seq.sock")
LIB = os.environ.get(
    "ZYNSEQ_LIB", "/zynthian/zynthian-ui/zynlibs/zynseq/build/libzynseq.so")
CHILD_TIMEOUT = 30.0
PROGRESS_LEN = 33
TEST_CLIENT = "zynseq_test"

EV_FMT = "<Iff10Bff"
EV_FIELDS = ("position", "offset", "duration", "command", "val1_start",
             "val2_start", "val1_end", "val2_end", "stut_speed", "stut_velfx",
             "stut_ramp", "play_freq", "stut_freq", "play_chance", "stut_chance")


# ---------------------------------------------------------------------------
# reference: an isolated libzynseq in this (child) process
# ---------------------------------------------------------------------------

class EventData(ctypes.Structure):
    _pack_ = 1
    _fields_ = [
        ("position", ctypes.c_uint32),
        ("offset", ctypes.c_float),
        ("duration", ctypes.c_float),
        ("command", ctypes.c_uint8),
        ("val1_start", ctypes.c_uint8),
        ("val2_start", ctypes.c_uint8),
        ("val1_end", ctypes.c_uint8),
        ("val2_end", ctypes.c_uint8),
        ("stut_speed", ctypes.c_uint8),
        ("stut_velfx", ctypes.c_uint8),
        ("stut_ramp", ctypes.c_uint8),
        ("play_freq", ctypes.c_uint8),
        ("stut_freq", ctypes.c_uint8),
        ("play_chance", ctypes.c_float),
        ("stut_chance", ctypes.c_float),
    ]


def local_worker():
    """Run the sequence against a private libzynseq, print JSON to stdout."""
    lib = ctypes.CDLL(LIB)
    lib.init.argtypes = [ctypes.c_char_p]
    lib.getTempo.restype = ctypes.c_double
    lib.setTempo.argtypes = [ctypes.c_double]
    lib.addNote.argtypes = [ctypes.c_uint32, ctypes.c_uint8, ctypes.c_uint8,
                            ctypes.c_float, ctypes.c_float]
    lib.getNoteData.argtypes = [ctypes.c_uint32, ctypes.c_uint8,
                                ctypes.POINTER(EventData), ctypes.c_bool]
    lib.getBpb.restype = ctypes.c_uint8
    lib.setBpb.argtypes = [ctypes.c_uint8]
    lib.getPPQN.restype = ctypes.c_uint32
    lib.getState.restype = ctypes.c_char_p
    lib.getSequenceName.restype = ctypes.c_char_p
    lib.getProgress.restype = ctypes.POINTER(ctypes.c_float)
    lib.setSequenceName.argtypes = [ctypes.c_uint8, ctypes.c_uint8,
                                    ctypes.c_uint8, ctypes.c_char_p]
    lib.selectPattern.argtypes = [ctypes.c_uint32]
    lib.setState.argtypes = [ctypes.c_char_p]
    lib.setState.restype = ctypes.c_bool
    # zyngui/zyngine surfaces added in issue 03
    lib.addProgramChange.argtypes = [ctypes.c_uint32, ctypes.c_uint8]
    lib.addProgramChange.restype = ctypes.c_bool
    lib.getProgramChange.restype = ctypes.c_uint8
    lib.removeProgramChange.argtypes = [ctypes.c_uint32]
    lib.setNoteVelocity.argtypes = [ctypes.c_uint32, ctypes.c_uint8, ctypes.c_uint8]
    lib.getNoteVelocity.restype = ctypes.c_uint8
    lib.setNoteStutterSpeed.argtypes = [ctypes.c_uint32, ctypes.c_uint8, ctypes.c_uint8]
    lib.getNoteStutterSpeed.restype = ctypes.c_uint8
    lib.setNoteStutterVelfx.argtypes = [ctypes.c_uint32, ctypes.c_uint8, ctypes.c_uint8]
    lib.getNoteStutterVelfx.restype = ctypes.c_uint8
    lib.addControl.argtypes = [ctypes.c_uint32, ctypes.c_uint8, ctypes.c_uint8,
                               ctypes.c_uint8, ctypes.c_float, ctypes.c_float]
    lib.getControlValue.restype = ctypes.c_uint8
    lib.getControlValueEnd.restype = ctypes.c_uint8
    lib.removeControl.argtypes = [ctypes.c_uint32, ctypes.c_uint8]
    lib.getPatternIndex.restype = ctypes.c_uint32
    lib.getPatternLength.restype = ctypes.c_uint32
    lib.getClocksPerStep.restype = ctypes.c_uint32
    lib.getBeatsInPattern.restype = ctypes.c_uint32
    lib.getPatternPlayhead.restype = ctypes.c_uint32
    lib.getPatternZoom.restype = ctypes.c_int16
    lib.getSteps.restype = ctypes.c_uint32
    lib.getStepsPerBeat.restype = ctypes.c_uint32
    lib.getLastStep.restype = ctypes.c_uint32
    lib.getScale.restype = ctypes.c_uint32
    lib.getTonic.restype = ctypes.c_uint8
    lib.getRefNote.restype = ctypes.c_uint8
    lib.getQuantizeNotes.restype = ctypes.c_uint8
    lib.getInputRest.restype = ctypes.c_uint8
    lib.getChannel.restype = ctypes.c_uint8
    lib.getTracksInSequence.restype = ctypes.c_uint32
    lib.getPatternsInTrack.restype = ctypes.c_uint32
    lib.getSequenceLength.restype = ctypes.c_uint32
    lib.getSequenceState.restype = ctypes.c_uint32
    lib.getPlayState.restype = ctypes.c_uint8
    lib.isEmpty.restype = ctypes.c_bool
    lib.isMuted.restype = ctypes.c_bool

    lib.init(TEST_CLIENT.encode())
    out = {}

    # Start both sides from the *same* state: the live bridge process may have
    # channels enabled by the running UI, which changes what reset() creates
    # (repeat=255 for enabled channels).  setState(JSON) sets the sequences
    # explicitly, so it is a deterministic common ground.
    base = os.environ.get("PARITY_BASE_STATE")
    if not base:
        raise RuntimeError("PARITY_BASE_STATE missing")
    if not lib.setState(base.encode("utf-8")):
        raise RuntimeError("local setState failed")
    # setState deletes/recreates patterns; select a pattern id >= 1 for the
    # state comparison (getState() never dumps pattern 0).
    lib.selectPattern(1)
    lib.setTempo(137.5)
    out["tempo"] = lib.getTempo()
    out["addNote"] = bool(lib.addNote(0, 60, 100, 1.5, 0.25))
    ev = EventData()
    res = lib.getNoteData(0, 60, ev, False)
    out["getNoteData_res"] = int(res)
    out["getNoteData"] = base64.b64encode(bytes(ev)).decode()
    lib.setNoteVelocity(0, 60, 90)
    out["noteVelocity"] = int(lib.getNoteVelocity(0, 60))
    out["noteIndex"] = int(lib.getNoteIndex(0, 60))
    out["noteStart"] = int(lib.getNoteStart(0, 60))
    out["addProgramChange"] = bool(lib.addProgramChange(0, 5))
    out["programChange"] = int(lib.getProgramChange(0))
    lib.removeProgramChange(0)
    out["programChangeRemoved"] = int(lib.getProgramChange(0))
    lib.addControl(0, 64, 10, 20, 1.0, 0.0)
    out["controlValue"] = int(lib.getControlValue(0, 64))
    out["controlValueEnd"] = int(lib.getControlValueEnd(0, 64))
    lib.removeControl(0, 64)
    lib.setNoteStutterSpeed(0, 60, 3)
    lib.setNoteStutterVelfx(0, 60, 1)
    out["stutterSpeed"] = int(lib.getNoteStutterSpeed(0, 60))
    out["stutterVelfx"] = int(lib.getNoteStutterVelfx(0, 60))
    out["patternIndex"] = int(lib.getPatternIndex())
    out["patternLength"] = int(lib.getPatternLength(1))
    out["clocksPerStep"] = int(lib.getClocksPerStep(1))
    out["beatsInPattern"] = int(lib.getBeatsInPattern(1))
    out["patternZoom"] = int(lib.getPatternZoom())
    out["patternPlayhead"] = int(lib.getPatternPlayhead())
    out["steps"] = int(lib.getSteps())
    out["stepsPerBeat"] = int(lib.getStepsPerBeat())
    out["lastStep"] = int(lib.getLastStep())
    out["scale"] = int(lib.getScale())
    out["tonic"] = int(lib.getTonic())
    out["refNote"] = int(lib.getRefNote())
    out["quantizeNotes"] = int(lib.getQuantizeNotes())
    out["inputRest"] = int(lib.getInputRest())
    out["channel"] = int(lib.getChannel(0, 0, 0, 0))
    out["tracks"] = int(lib.getTracksInSequence(0, 0, 0))
    out["patternsInTrack"] = int(lib.getPatternsInTrack(0, 0, 0, 0))
    out["seqLength"] = int(lib.getSequenceLength(0, 0, 0))
    out["seqState"] = int(lib.getSequenceState(0, 0, 0))
    out["playState"] = int(lib.getPlayState(0, 0, 0))
    out["isEmpty"] = bool(lib.isEmpty(0, 0, 0))
    out["isMuted"] = bool(lib.isMuted(0, 0, 0, 0))
    lib.setBpb(3)
    out["bpb3"] = int(lib.getBpb())
    lib.setBpb(4)
    out["bpb4"] = int(lib.getBpb())
    out["ppqn"] = int(lib.getPPQN())
    lib.setSequenceName(0, 0, 0, "parity-Ω".encode())
    out["sequenceName"] = lib.getSequenceName(0, 0, 0).decode("utf-8")
    p = lib.getProgress()
    out["progress"] = [p[i] for i in range(PROGRESS_LEN)]
    state = lib.getState()
    out["state"] = json.loads(state.decode("utf-8"))
    lib.freeState()
    print(json.dumps(out))


# ---------------------------------------------------------------------------
# bridge side (same sequence over the RPC)
# ---------------------------------------------------------------------------

class Rpc:
    def __init__(self, path, timeout=10.0):
        import socket
        self.sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        self.sock.settimeout(timeout)
        self.sock.connect(path)
        self.next_id = 1

    def close(self):
        try:
            self.sock.close()
        except OSError:
            pass

    def _recv(self, n):
        buf = b""
        while len(buf) < n:
            chunk = self.sock.recv(n - len(buf))
            if not chunk:
                raise ConnectionError("bridge closed the connection")
            buf += chunk
        return buf

    def call(self, fn, *args, blobs=None):
        rid = self.next_id
        self.next_id += 1
        req = {"id": rid, "fn": fn, "args": list(args)}
        if blobs:
            req["blobs"] = [base64.b64encode(bytes(b)).decode("ascii") for b in blobs]
        payload = json.dumps(req).encode("utf-8")
        self.sock.sendall(struct.pack(">I", len(payload)) + payload)
        (n,) = struct.unpack(">I", self._recv(4))
        msg = json.loads(self._recv(n).decode("utf-8"))
        if msg.get("id") != rid:
            raise RuntimeError(f"reply id {msg.get('id')!r} != {rid}")
        blobs = [base64.b64decode(b) for b in msg.get("blobs", [])]
        return msg, blobs


def rpc_call(rq, fn, *args, blobs=None):
    msg, blobs = rq.call(fn, *args, blobs=blobs)
    if not msg.get("ok"):
        raise RuntimeError(f"{fn}: {msg.get('err')}")
    return msg.get("result"), blobs


def bridge_sequence(rq, base_state):
    out = {}
    if not rpc_call(rq, "setState", blobs=[base_state])[0]:
        raise RuntimeError("bridge setState failed")
    # setState() re-selects pattern 0; pick a pattern id >= 1 for the state
    # comparison -- getState() never dumps pattern 0 (its getNextPattern(0)
    # loop starts at 0 and returns the next existing id).
    rpc_call(rq, "selectPattern", 1)
    rpc_call(rq, "setTempo", 137.5)
    out["tempo"], _ = rpc_call(rq, "getTempo")
    out["addNote"], _ = rpc_call(rq, "addNote", 0, 60, 100, 1.5, 0.25)
    res, blobs = rpc_call(rq, "getNoteData", 0, 60, False)
    out["getNoteData_res"] = res
    out["getNoteData"] = base64.b64encode(blobs[0]).decode()
    rpc_call(rq, "setNoteVelocity", 0, 60, 90)
    out["noteVelocity"], _ = rpc_call(rq, "getNoteVelocity", 0, 60)
    out["noteIndex"], _ = rpc_call(rq, "getNoteIndex", 0, 60)
    out["noteStart"], _ = rpc_call(rq, "getNoteStart", 0, 60)
    out["addProgramChange"], _ = rpc_call(rq, "addProgramChange", 0, 5)
    out["programChange"], _ = rpc_call(rq, "getProgramChange", 0)
    rpc_call(rq, "removeProgramChange", 0)
    out["programChangeRemoved"], _ = rpc_call(rq, "getProgramChange", 0)
    rpc_call(rq, "addControl", 0, 64, 10, 20, 1.0, 0.0)
    out["controlValue"], _ = rpc_call(rq, "getControlValue", 0, 64)
    out["controlValueEnd"], _ = rpc_call(rq, "getControlValueEnd", 0, 64)
    rpc_call(rq, "removeControl", 0, 64)
    rpc_call(rq, "setNoteStutterSpeed", 0, 60, 3)
    rpc_call(rq, "setNoteStutterVelfx", 0, 60, 1)
    out["stutterSpeed"], _ = rpc_call(rq, "getNoteStutterSpeed", 0, 60)
    out["stutterVelfx"], _ = rpc_call(rq, "getNoteStutterVelfx", 0, 60)
    out["patternIndex"], _ = rpc_call(rq, "getPatternIndex")
    out["patternLength"], _ = rpc_call(rq, "getPatternLength", 1)
    out["clocksPerStep"], _ = rpc_call(rq, "getClocksPerStep", 1)
    out["beatsInPattern"], _ = rpc_call(rq, "getBeatsInPattern", 1)
    out["patternZoom"], _ = rpc_call(rq, "getPatternZoom")
    out["patternPlayhead"], _ = rpc_call(rq, "getPatternPlayhead")
    out["steps"], _ = rpc_call(rq, "getSteps")
    out["stepsPerBeat"], _ = rpc_call(rq, "getStepsPerBeat")
    out["lastStep"], _ = rpc_call(rq, "getLastStep")
    out["scale"], _ = rpc_call(rq, "getScale")
    out["tonic"], _ = rpc_call(rq, "getTonic")
    out["refNote"], _ = rpc_call(rq, "getRefNote")
    out["quantizeNotes"], _ = rpc_call(rq, "getQuantizeNotes")
    out["inputRest"], _ = rpc_call(rq, "getInputRest")
    out["channel"], _ = rpc_call(rq, "getChannel", 0, 0, 0, 0)
    out["tracks"], _ = rpc_call(rq, "getTracksInSequence", 0, 0, 0)
    out["patternsInTrack"], _ = rpc_call(rq, "getPatternsInTrack", 0, 0, 0, 0)
    out["seqLength"], _ = rpc_call(rq, "getSequenceLength", 0, 0, 0)
    out["seqState"], _ = rpc_call(rq, "getSequenceState", 0, 0, 0)
    out["playState"], _ = rpc_call(rq, "getPlayState", 0, 0, 0)
    out["isEmpty"], _ = rpc_call(rq, "isEmpty", 0, 0, 0)
    out["isMuted"], _ = rpc_call(rq, "isMuted", 0, 0, 0, 0)
    rpc_call(rq, "setBpb", 3)
    out["bpb3"], _ = rpc_call(rq, "getBpb")
    rpc_call(rq, "setBpb", 4)
    out["bpb4"], _ = rpc_call(rq, "getBpb")
    out["ppqn"], _ = rpc_call(rq, "getPPQN")
    rpc_call(rq, "setSequenceName", 0, 0, 0, blobs=["parity-Ω".encode("utf-8")])
    _, blobs = rpc_call(rq, "getSequenceName", 0, 0, 0)
    out["sequenceName"] = blobs[0].decode("utf-8")
    out["progress"], _ = rpc_call(rq, "getProgress")
    _, blobs = rpc_call(rq, "getState")
    out["state"] = json.loads(blobs[0].decode("utf-8"))
    return out


def normalize_state(st):
    """Structural compare: JSON numbers are compared exactly (both sides dump
    the same C++ values), key order does not matter."""
    return json.dumps(st, sort_keys=True, separators=(",", ":"))


def main():
    if len(sys.argv) > 1 and sys.argv[1] == "--local-worker":
        local_worker()
        return 0

    print(f"parity: bridge {SOCK} vs local {LIB} (client name {TEST_CLIENT!r})")
    rq = Rpc(SOCK)
    ok = True
    saved_state, saved_tempo = None, None
    try:
        _, blobs = rpc_call(rq, "getState")
        saved_state = blobs[0]
        saved_tempo, _ = rpc_call(rq, "getTempo")

        env = dict(os.environ)
        env["PARITY_BASE_STATE"] = saved_state.decode("utf-8")
        proc = subprocess.run(
            [sys.executable, os.path.abspath(__file__), "--local-worker"],
            capture_output=True, timeout=CHILD_TIMEOUT, env=env)
        if proc.returncode != 0:
            print("  FAIL  local worker exited "
                  f"{proc.returncode}: {proc.stderr.decode('utf-8', 'replace')[-500:]}")
            return 2
        # libzynseq prints "Started libzynseq" on load; the JSON is the last line.
        ref = json.loads(proc.stdout.decode("utf-8").strip().splitlines()[-1])
        got = bridge_sequence(rq, saved_state)

        for key in ("tempo", "addNote", "getNoteData_res", "getNoteData",
                    "bpb3", "bpb4", "ppqn", "progress", "sequenceName",
                    "noteVelocity", "noteIndex", "noteStart", "addProgramChange",
                    "programChange", "programChangeRemoved", "controlValue",
                    "controlValueEnd", "stutterSpeed", "stutterVelfx",
                    "patternIndex", "patternLength", "clocksPerStep",
                    "beatsInPattern", "patternZoom", "patternPlayhead", "steps",
                    "stepsPerBeat", "lastStep", "scale", "tonic", "refNote",
                    "quantizeNotes", "inputRest", "channel", "tracks",
                    "patternsInTrack", "seqLength", "seqState", "playState",
                    "isEmpty", "isMuted"):
            same = got.get(key) == ref.get(key)
            print(f"  {'PASS' if same else 'FAIL'}  {key:16s} bridge={got.get(key)!r}"
                  + ("" if same else f" local={ref.get(key)!r}"))
            ok = ok and same


        got_state = normalize_state(got.get("state"))
        ref_state = normalize_state(ref.get("state"))
        same = got_state == ref_state
        print(f"  {'PASS' if same else 'FAIL'}  getState JSON    ({len(got_state)} bytes, "
              f"{len(got.get('state', {}).get('patns', {}))} patterns)")
        if not same:
            # show the first difference instead of two walls of JSON
            a, b = got_state, ref_state
            i = next((i for i in range(min(len(a), len(b))) if a[i] != b[i]),
                     min(len(a), len(b)))
            print(f"        bridge: ...{a[max(0, i - 80):i + 120]}")
            print(f"        local : ...{b[max(0, i - 80):i + 120]}")
        ok = ok and same
    except subprocess.TimeoutExpired:
        print(f"  FAIL  local worker timed out after {CHILD_TIMEOUT}s")
        return 2
    except Exception as e:  # noqa: BLE001 - report, do not traceback
        print(f"  FAIL  {type(e).__name__}: {e}")
        return 2
    finally:
        # Never leave the live engine reset/edited.
        if saved_state is not None:
            try:
                rpc_call(rq, "setState", blobs=[saved_state])
                rpc_call(rq, "setTempo", saved_tempo)
            except Exception as e:  # noqa: BLE001
                print(f"  WARN  could not restore the bridge state: {e}")
                ok = False
        rq.close()

    print(f"parity: {'PASS' if ok else 'FAIL'}")
    return 0 if ok else 1


if __name__ == "__main__":
    sys.exit(main())
