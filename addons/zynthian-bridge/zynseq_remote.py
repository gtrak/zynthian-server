#!/usr/bin/python3
# -*- coding: utf-8 -*-
# SPDX-License-Identifier: GPL-3.0-or-later
#
# Copyright (C) 2026 the zynthian-webui contributors
#
# zynseq_remote -- ctypes-compatible proxy for Zynthian's zynseq wrapper.
#
# `RpcLibSeq` stands in for the `ctypes.CDLL` object `zynseq.py` used to load
# from `build/libzynseq.so`: every `libseq.<fn>(...)` call is forwarded over the
# Unix-socket RPC of the GPL `zynthian-bridge` addon (see PROTOCOL.md), which
# owns the single `zynseq` engine and JACK client.  The native UI's loader patch
# (ops/upsert-zynseq-shim.sh) replaces only:
#
#   self.libseq = ctypes.cdll.LoadLibrary(...)
#
# with:
#
#   try:
#       from zynlibs.zynseq.zynseq_remote import RpcLibSeq
#       self.libseq = RpcLibSeq()
#   except Exception:
#       self.libseq = ctypes.cdll.LoadLibrary(...)
#
# Rollback switches:
#   * ZYNSEQ_REMOTE=0 makes `RpcLibSeq()` raise immediately, so the patched
#     loader falls back to the local library.
#   * ZYNSEQ_BRIDGE_SOCK overrides the socket path
#     (default /run/zynthian-bridge/seq.sock).
#
# Python stdlib only: this file runs inside the Zynthian UI process.

import base64
import ctypes
import json
import os
import socket
import struct
import threading
import time
import zlib

__all__ = ["RpcLibSeq"]

DEFAULT_SOCKET = "/run/zynthian-bridge/seq.sock"
MAX_FRAME = 16 * 1024 * 1024
EVENT_SIZE = 30  # ctypes.sizeof(zynseq.event_data), _pack_ = 1

# zynseq.py's destroy() calls ctypes.dlclose(self.libseq._handle).  There is no
# dlopen handle for a remote library, and CPython's ctypes module does not even
# expose dlclose (verified on the box's Python 3.13); provide a guarded no-op so
# RpcLibSeq.destroy() is harmless instead of raising AttributeError.  Only added
# when missing, so a future ctypes with a real dlclose keeps its behaviour.
if not hasattr(ctypes, "dlclose"):
    ctypes.dlclose = lambda _handle: None  # type: ignore[attr-defined]

_NODEF = object()

# Functions the native UI references through `libseq` but libzynseq.so does
# not export (see ffi.rs MISSING_FNS / PROTOCOL.md).  The daemon answers them
# with a domain error; the proxy never tries to marshal their arguments (some,
# like enableMidiLearn, take Python objects).
_MISSING = frozenset((
    "enableMidiLearn", "getFollowAction", "getGroup", "getHorizontalZoom",
    "getPlayMode", "getPlayPosition", "getRepeat", "getSequencesInscene",
    "getTimebaseEventCommand", "getTimebaseEventData", "getTimebaseEventTime",
    "getTimebaseEvents", "getTransportState", "getVerticalZoom", "load",
    "setHorizontalZoom", "setStutterCount", "setStutterDur", "setVerticalZoom",
    "set_timesig",
))

# transportStart/Stop/Toggle take a numeric uint8_t client id (zynseq.h).
# zynseq.py passes a client *name* string, which ctypes truncates to the low
# byte of the string pointer -- an upstream mismatch.  Map the names the UI
# uses to stable ids; C's `g_nTransportClients |= (1 << id)` is an undefined
# shift for id >= 32, so unknown names hash into 4..31 and 255 is C's
# "stop every client".  (1 = zynseq and 2 = metro are the engine's own ids.)
_CLIENT_IDS = {"ALL": 255, "zynseq": 1, "metro": 2, "zynsmf": 3}

# Parameter kinds:
#   u8/u16/u32/i8/i16/i32/usize/f32/f64/bool -> JSON scalar
#   str   -> `const char*` blob (bytes/str)
#   ev    -> `StepEvent*` blob (30 bytes, written back into the caller's struct)
#   keys  -> `uint32_t*` input blob (read from the caller's ctypes array)
#   keysout -> client `uint32_t` output buffer (filled from response blobs)
#   states  -> client `uint32_t` output buffer (filled from response array)
#   id    -> transport client id (numeric or client name, see _coerce_client_id)
#
# Trailing `=value` is the C default from zynseq.h; parameters without one are
# still zero-padded when an upstream caller passes too few arguments (ctypes
# would have passed whatever was in the next register -- zero is deterministic),
# and extra trailing arguments are ignored, as the C ABI ignores extra registers.
_PARAMS = {
    "addControl": "u32,u8,u8,u8,f32,f32=0.0",
    "addNote": "u32,u8,u8,f32,f32=0.0",
    "addPattern": "u8,u8,u8,u32,u32,u32,bool",
    "addProgramChange": "u32,u8",
    "addTempoEvent": "u8,u8,u8,f32,u16=1,u16=0",
    "addTrackToSequence": "u8,u8,u8,u32=0xFFFFFFFF",
    "changeDurationAll": "f32",
    "changeDurationList": "f32,keys,u32",
    "changeVelocityAll": "i32",
    "changeVelocityList": "f32,keys,u32",
    "clearControl": "u8",
    "clearNotes": "",
    "clearPattern": "u32",
    "clearSequence": "u8,u8,u8",
    "convertPattern": "str",
    "convertToJson": "str",
    "copyPattern": "u32,u32",
    "copyPatternBuffer": "u32,u32=0,u32=0xFFFFFFFF,u8=0,u8=127,bool=False",
    "createPattern": "",
    "duplicatePhrase": "u8,u8",
    "enableChannel": "u8,bool",
    "enableMidiLearn": "",
    "enableMidiRecord": "bool",
    "freeState": "",
    "getBeat": "",
    "getBeatsInPattern": "u32",
    "getBpb": "",
    "getBufferEventDataAt": "u32,ev",
    "getChannel": "u8,u8,u8,u32",
    "getClocksPerStep": "u32",
    "getControlDuration": "u32,u8",
    "getControlOffset": "u32,u8",
    "getControlValue": "u32,u8",
    "getControlValueEnd": "u32,u8",
    "getEventDataAt": "u32,ev",
    "getExtClockPPQN": "",
    "getHumanTime": "",
    "getHumanVelo": "",
    "getInputRest": "",
    "getInterpolateCC": "u8",
    "getLastStep": "",
    "getMetronomeMode": "",
    "getMetronomeVolume": "",
    "getNoteData": "u32,u8,ev,bool=False",
    "getNoteDuration": "u32,u8",
    "getNoteIndex": "u32,u8",
    "getNoteOffset": "u32,u8",
    "getNotePlayChance": "u32,u8",
    "getNoteStart": "u32,u8",
    "getNoteStutterChance": "u32,u8",
    "getNoteStutterSpeed": "u32,u8",
    "getNoteStutterVelfx": "u32,u8",
    "getNoteVelocity": "u32,u8",
    "getPPQN": "",
    "getPattern": "u8,u8,u8,u32,u32",
    "getPatternAt": "u8,u8,u8,u32,u32",
    "getPatternIndex": "",
    "getPatternLength": "u32",
    "getPatternPlayhead": "",
    "getPatternSelectionKeys": "u32,keysout,u32,u32=0,u32=0xFFFFFFFF,u8=0,u8=127",
    "getPatternZoom": "",
    "getPatternsInTrack": "u8,u8,u8,u32",
    "getPlayChance": "",
    "getPlayState": "u8,u8,u8",
    "getPlayingSequences": "",
    "getProgramChange": "u32",
    "getProgress": "",
    "getQuantizeNotes": "",
    "getRefNote": "",
    "getScale": "",
    "getSequenceBpb": "u8,u8,u8",
    "getSequenceFollowAction": "u8,u8,u8",
    "getSequenceFollowParam": "u8,u8,u8",
    "getSequenceFollowRepeat": "u8,u8,u8",
    "getSequenceLength": "u8,u8,u8",
    "getSequenceName": "u8,u8,u8",
    "getSequencePlayFlags": "u8,u8,u8",
    "getSequencePlayPosition": "u8,u8,u8",
    "getSequenceState": "u8,u8,u8",
    "getSequenceTempo": "u8,u8,u8",
    "getState": "",
    "getStateChange": "states,u32",
    "getSteps": "",
    "getStepsPerBeat": "",
    "getSwingAmount": "",
    "getSwingDiv": "",
    "getTempo": "",
    "getTempoAt": "u8,u8,u8,u16=1,u16=0",
    "getTonic": "",
    "getTracksInSequence": "u8,u8,u8",
    "init": "str",
    "insertPhrase": "u8,u8",
    "isEmpty": "u8,u8,u8",
    "isMidiRecord": "",
    "isMuted": "u8,u8,u8,u32",
    "isPatternEmpty": "u32",
    "isPatternModified": "",
    "load": "str",
    "nudgePhrase": "u8,u8,bool",
    "pastePatternBuffer": "u32,i32,f32,i8,bool=False",
    "playNote": "u8,u8,u8,u32=0",
    "print_mimalloc_stats": "",
    "redoPattern": "",
    "redoPatternAll": "",
    "removeControl": "u32,u8",
    "removeNote": "u32,u8",
    "removePattern": "u8,u8,u8,u32,u32",
    "removePhrase": "u8,u8",
    "removeProgramChange": "u32",
    "removeTrackFromSequence": "u8,u8,u8,u32",
    "reset": "",
    "resetPatternSnapshots": "",
    "savePatternSnapshot": "",
    "selectPattern": "u32",
    "selectSequence": "u8,u8,u8",
    "sendMidiCommand": "u8,u8,u8",
    "setBeatsInPattern": "u32,u32",
    "setBpb": "u8",
    "setChannel": "u8,u8,u8,u32,u8",
    "setControlOffset": "u32,u8,f32",
    "setControlValue": "u32,u8,u8,u8",
    "setExtClockPPQN": "u8",
    "setHumanTime": "f32",
    "setHumanVelo": "f32",
    "setInputRest": "u8",
    "setInterpolateCC": "u8,bool",
    "setMetronomeMode": "u8",
    "setMetronomeVolume": "f32",
    "setNoteData": "u32,u8,ev",
    "setNoteOffset": "u32,u8,f32",
    "setNotePlayChance": "u32,u8,f32",
    "setNotePlayFreq": "u32,u8,u8",
    "setNoteStutterChance": "u32,u8,f32",
    "setNoteStutterFreq": "u32,u8,u8",
    "setNoteStutterRamp": "u32,u8,u8",
    "setNoteStutterSpeed": "u32,u8,u8",
    "setNoteStutterVelfx": "u32,u8,u8",
    "setNoteVelocity": "u32,u8,u8",
    "setPattern": "u32,str",
    "setPatternZoom": "i16",
    "setPhraseBPB": "u8,u8,u8",
    "setPlayChance": "f32",
    "setPlayState": "u8,u8,u8,u8",
    "setQuantizeNotes": "u8",
    "setRefNote": "u8",
    "setScale": "u32",
    "setScene": "u8",
    "setSequenceBpb": "u8,u8,u8,u8",
    "setSequenceFollowAction": "u8,u8,u8,u8",
    "setSequenceFollowParam": "u8,u8,u8,i16",
    "setSequenceFollowRepeat": "u8,u8,u8,u8",
    "setSequenceGroup": "u8,u8,u8,u8",
    "setSequenceLength": "u8,u8,u8,u32",
    "setSequenceMode": "u8,u8,u8,u8",
    "setSequenceName": "u8,u8,u8,str",
    "setSequencePlayFlags": "u8,u8,u8,u32",
    "setSequencePlayPosition": "u8,u8,u8,u32",
    "setSequenceRepeat": "u8,u8,u8,u8",
    "setSequenceTempo": "u8,u8,u8,f32",
    "setState": "str",
    "setStepsPerBeat": "u32",
    "setSwingAmount": "f32",
    "setSwingDiv": "u32",
    "setTempo": "f64",
    "setTonic": "u8",
    "stop": "",
    "tapTempo": "",
    "toggleMute": "u8,u8,u8,u32",
    "togglePlayState": "u8,u8,u8",
    "transportStart": "id",
    "transportStop": "id",
    "transportToggle": "id",
    "transpose": "i8",
    "undoPattern": "",
    "undoPatternAll": "",
    "updateJackPosition": "",
    "updateSequenceInfo": "",
}

_INT_KINDS = frozenset(("u8", "u16", "u32", "i8", "i16", "i32", "usize"))
_FLOAT_KINDS = frozenset(("f32", "f64"))
_SCALAR_KINDS = _INT_KINDS | _FLOAT_KINDS | frozenset(("bool", "id"))
_POINTER_KINDS = frozenset(("str", "ev", "keys", "blob"))
_OUT_KINDS = frozenset(("keysout", "states"))

_CTYPE_TO_KIND = {
    ctypes.c_uint8: "u8",
    ctypes.c_uint16: "u16",
    ctypes.c_uint32: "u32",
    ctypes.c_int8: "i8",
    ctypes.c_int16: "i16",
    ctypes.c_int32: "i32",
    ctypes.c_size_t: "usize",
    ctypes.c_float: "f32",
    ctypes.c_double: "f64",
    ctypes.c_bool: "bool",
    ctypes.c_char_p: "str",
}


def _parse_params(spec):
    """Parse a `_PARAMS` entry into `((kind, default_or__NODEF), ...)`."""
    if not spec:
        return ()
    out = []
    for tok in spec.replace(" ", "").split(","):
        kind, sep, raw = tok.partition("=")
        if not sep:
            out.append((kind, _NODEF))
        elif kind == "bool":
            out.append((kind, raw.lower() in ("1", "true")))
        elif kind in _FLOAT_KINDS:
            out.append((kind, float(raw)))
        else:
            out.append((kind, int(raw, 0)))
    return tuple(out)


_BUILT_SPECS = {name: _parse_params(spec) for name, spec in _PARAMS.items()}


def _kind_from_ctype(ctype):
    """CTypes argtype -> a metadata kind, or None when it is a pointer/buffer."""
    if ctype is None:
        return None
    try:
        return _CTYPE_TO_KIND.get(ctype)
    except TypeError:  # unhashable / odd argtype object
        return None


def _params_from_argtypes(argtypes):
    """Best-effort parameter layout for a function name not in `_PARAMS`."""
    if not argtypes:
        return ()
    out = []
    for ctype in argtypes:
        if isinstance(ctype, type) and issubclass(ctype, ctypes._Pointer):
            out.append(("blob", _NODEF))
        else:
            kind = _kind_from_ctype(ctype) or "u32"
            out.append((kind, _NODEF))
    return tuple(out)


def _effective_params(name, argtypes):
    """Metadata table first; stored `.argtypes` refines float/bool scalars and
    supplies the layout for functions the table does not know."""
    spec = _BUILT_SPECS.get(name)
    if spec is None:
        return _params_from_argtypes(argtypes)
    if not argtypes:
        return spec
    params = list(spec)
    for i, ctype in enumerate(argtypes):
        if i >= len(params):
            break
        table_kind, default = params[i]
        if table_kind not in _SCALAR_KINDS:
            continue
        ckind = _kind_from_ctype(ctype)
        # The header wins on width/signedness mismatches (changeVelocityAll is
        # int in C though zynseq.py assigned c_float); argtypes only refines
        # the float precision / bool-ness of a scalar parameter.
        if table_kind in _FLOAT_KINDS and ckind in _FLOAT_KINDS:
            params[i] = (ckind, default)
        elif table_kind == "bool" and ckind == "bool":
            params[i] = ("bool", default)
    return tuple(params)


def _unwrap(value):
    """Unwrap a ctypes scalar (c_int(5) -> 5, c_char_p(b\"x\") -> b\"x\")."""
    if isinstance(value, ctypes._SimpleCData):
        return value.value
    return value


def _as_int(value):
    value = _unwrap(value)
    # ctypes passes None as a NULL pointer, which the unprototyped calls of
    # zynseq.py deliver as 0 to integer parameters (e.g. set_midi_chan(None) ->
    # enableChannel(None, True)); mirror that instead of failing the UI boot.
    if value is None:
        return 0
    if isinstance(value, bool):
        return int(value)
    if isinstance(value, float):
        return int(value)
    if isinstance(value, int):
        return value
    raise RuntimeError(f"expected an integer, got {type(value).__name__}")


def _as_scalar(kind, value):
    value = _unwrap(value)
    if kind in _INT_KINDS:
        if isinstance(value, bytes):
            raise RuntimeError(f"expected a number for {kind}, got bytes")
        return _as_int(value)
    if kind in _FLOAT_KINDS:
        if value is None:
            return 0.0
        return float(value)
    if kind == "bool":
        if value is None:
            return False
        if isinstance(value, bool):
            return value
        if isinstance(value, (int, float)):
            return bool(value)
        if isinstance(value, str):
            return value.strip().lower() in ("1", "true", "yes", "on")
        return bool(value)
    raise RuntimeError(f"unsupported scalar kind {kind!r}")


def _as_bytes(value):
    value = _unwrap(value)
    if isinstance(value, bytes):
        return value
    if isinstance(value, bytearray):
        return bytes(value)
    if isinstance(value, str):
        return value.encode("utf-8")
    if isinstance(value, ctypes.Array):
        return ctypes.string_at(ctypes.addressof(value), ctypes.sizeof(value))
    if isinstance(value, ctypes.Structure):
        return ctypes.string_at(ctypes.addressof(value), ctypes.sizeof(value))
    if isinstance(value, (list, tuple)):
        return bytes(value)
    raise RuntimeError(f"cannot convert {type(value).__name__} to a byte blob")


def _read_event(value):
    """Serialise a StepEvent (or 30 raw bytes) from what the caller passed."""
    value = _unwrap(value)
    if isinstance(value, (bytes, bytearray)):
        data = bytes(value)
    elif isinstance(value, ctypes.Structure):
        if ctypes.sizeof(value) != EVENT_SIZE:
            raise RuntimeError(
                f"StepEvent struct is {ctypes.sizeof(value)} bytes, expected {EVENT_SIZE}"
            )
        data = bytes(value)
    elif isinstance(value, ctypes.Array):
        data = ctypes.string_at(ctypes.addressof(value), EVENT_SIZE)
    elif isinstance(value, ctypes._Pointer):
        data = ctypes.string_at(value, EVENT_SIZE)
    else:
        try:
            data = ctypes.string_at(ctypes.addressof(value), EVENT_SIZE)
        except Exception as e:  # noqa: BLE001 - report a clear conversion error
            raise RuntimeError(f"cannot read StepEvent from {type(value).__name__}") from e
    if len(data) != EVENT_SIZE:
        raise RuntimeError(f"StepEvent blob is {len(data)} bytes, expected {EVENT_SIZE}")
    return data


def _write_event(dst, data):
    """Copy the 30-byte StepEvent returned by the daemon back into `dst`."""
    if dst is None or len(data) < EVENT_SIZE:
        return
    if isinstance(dst, (bytes, bytearray)):
        return
    if isinstance(dst, ctypes.Structure):
        if ctypes.sizeof(dst) != EVENT_SIZE:
            raise RuntimeError(
                f"StepEvent struct is {ctypes.sizeof(dst)} bytes, expected {EVENT_SIZE}"
            )
        ctypes.memmove(ctypes.addressof(dst), data, EVENT_SIZE)
    elif isinstance(dst, ctypes._Pointer):
        ctypes.memmove(dst, data, EVENT_SIZE)
    elif isinstance(dst, ctypes.Array):
        ctypes.memmove(ctypes.addressof(dst), data, min(ctypes.sizeof(dst), EVENT_SIZE))
    else:
        try:
            ctypes.memmove(ctypes.addressof(dst), data, EVENT_SIZE)
        except Exception:  # noqa: BLE001 - not a writable buffer; caller asked for value only
            pass


def _u32_capacity(buf):
    """Capacity of a caller-provided uint32 buffer in elements, or None."""
    if isinstance(buf, ctypes.Array):
        return ctypes.sizeof(buf) // 4
    if isinstance(buf, ctypes._Pointer):
        return None
    if isinstance(buf, (list, tuple)):
        return len(buf)
    if isinstance(buf, bytearray):
        return len(buf) // 4
    try:
        return ctypes.sizeof(buf) // 4
    except Exception:  # noqa: BLE001
        return None


def _read_u32_array(value, count):
    """Read `count` little-endian u32s from a ctypes array/pointer/list/bytes."""
    if count <= 0:
        return b""
    value = _unwrap(value)
    if isinstance(value, (bytes, bytearray, memoryview)):
        raw = bytes(value)
        want = count * 4
        if len(raw) < want:
            raw += b"\x00" * (want - len(raw))
        return raw[:want]
    if isinstance(value, ctypes.Array):
        raw = ctypes.string_at(ctypes.addressof(value), min(count * 4, ctypes.sizeof(value)))
        return raw + b"\x00" * (count * 4 - len(raw))
    if isinstance(value, ctypes._Pointer):
        return ctypes.string_at(value, count * 4)
    if isinstance(value, (list, tuple)):
        vals = [int(v) & 0xFFFFFFFF for v in value[:count]]
        vals.extend([0] * (count - len(vals)))
        return struct.pack(f"<{count}I", *vals)
    try:
        raw = ctypes.string_at(ctypes.addressof(value), count * 4)
        return raw
    except Exception as e:  # noqa: BLE001
        raise RuntimeError(f"cannot read {count} u32 values from {type(value).__name__}") from e


def _write_u32_array(buf, values, limit):
    """Write up to `limit` u32 values into the caller's buffer; return count."""
    if buf is None or limit <= 0 or not values:
        return 0
    cap = _u32_capacity(buf)
    n = min(len(values), limit)
    if cap is not None:
        n = min(n, cap)
    if n <= 0:
        return 0
    vals = [int(v) & 0xFFFFFFFF for v in values[:n]]
    if isinstance(buf, list):
        for i, v in enumerate(vals):
            buf[i] = v
        return n
    data = struct.pack(f"<{n}I", *vals)
    if isinstance(buf, ctypes._Pointer):
        ctypes.memmove(buf, data, n * 4)
    else:
        ctypes.memmove(ctypes.addressof(buf), data, n * 4)
    return n


def _float_array(values):
    """Build a ctypes c_float array from the progress values."""
    vals = [float(v) for v in values]
    arr = (ctypes.c_float * len(vals))()
    if vals:
        ctypes.memmove(ctypes.addressof(arr), struct.pack(f"<{len(vals)}f", *vals), len(vals) * 4)
    return arr


def _coerce_client_id(value):
    """Numeric-safe transport client id (uint8_t) from int, bytes or name."""
    value = _unwrap(value)
    if value is None:
        return 0
    if isinstance(value, bool):
        raise RuntimeError(f"transport client id must be a number or name, got bool {value}")
    if isinstance(value, int):
        if 0 <= value <= 255:
            return value
        raise RuntimeError(f"transport client id {value} out of range 0..255")
    if isinstance(value, (bytes, bytearray)):
        raw = bytes(value)
        try:
            name = raw.decode("ascii")
        except UnicodeDecodeError:
            name = raw.decode("utf-8", "replace")
    elif isinstance(value, str):
        name = value
    else:
        raise RuntimeError(f"unsupported transport client id {type(value).__name__}")
    name = name.strip()
    if name.isdigit():
        n = int(name)
        if 0 <= n <= 255:
            return n
        raise RuntimeError(f"transport client id {n} out of range 0..255")
    if name in _CLIENT_IDS:
        return _CLIENT_IDS[name]
    # Stable 4..31 (avoid 0..3: the engine's ids and zynsmf); safe for C's
    # `(1 << id)` and paired start/stop calls with the same name cancel out.
    return 4 + (zlib.crc32(name.encode("utf-8")) % 28)


def _zero_for(kind):
    if kind in _INT_KINDS or kind == "id":
        return 0
    if kind in _FLOAT_KINDS:
        return 0.0
    if kind == "bool":
        return False
    if kind == "ev":
        return b"\x00" * EVENT_SIZE
    if kind in ("str", "keys", "blob"):
        return b""
    return None


class _RemoteFunction:
    """Callable returned by `RpcLibSeq.__getattr__` for `libseq.<name>`.

    Accepts and stores the `.argtypes` / `.restype` assignments `zynseq.py`
    performs on CDLL functions (ctypes compatibility; never raises).
    """

    __slots__ = ("_proxy", "_name", "argtypes", "restype")

    def __init__(self, proxy, name):
        self._proxy = proxy
        self._name = name
        self.argtypes = None
        self.restype = None

    def __call__(self, *args, **kwargs):
        return self._proxy._invoke(self, args, kwargs)

    def __repr__(self):
        return f"<RpcLibSeq function '{self._name}'>"


class RpcLibSeq:
    """ctypes.CDLL-compatible proxy for libzynseq over the bridge RPC socket."""

    # zynseq.py's destroy() calls ctypes.dlclose(self.libseq._handle).  There
    # is no dlopen handle for a remote library (and ctypes.dlclose does not
    # even exist in Python 3.13, so upstream destroy() was already broken and
    # has no caller); expose a harmless attribute so reading _handle never
    # crashes.
    _handle = 0

    def __init__(self, sock_path=None):
        if os.environ.get("ZYNSEQ_REMOTE", "").strip() == "0":
            raise RuntimeError("zynseq remote shim disabled (ZYNSEQ_REMOTE=0)")
        object.__setattr__(self, "_sock_path", sock_path
                           or os.environ.get("ZYNSEQ_BRIDGE_SOCK")
                           or DEFAULT_SOCKET)
        object.__setattr__(self, "_lock", threading.Lock())
        object.__setattr__(self, "_sock", None)
        object.__setattr__(self, "_next_id", 1)
        # The bridge may still be binding the socket during UI start-up.
        self._connect(timeout=5.0)

    # -- ctypes compatibility ------------------------------------------------

    def __getattr__(self, name):
        if name.startswith("__") and name.endswith("__"):
            raise AttributeError(name)
        fn = _RemoteFunction(self, name)
        object.__setattr__(self, name, fn)  # cache so .argtypes/.restype persist
        return fn

    def __setattr__(self, name, value):
        # Tolerate metadata assignments (argtypes/restype/anything) on the
        # proxy itself; only internal state is written by this class.
        object.__setattr__(self, name, value)

    def close(self):
        """Close the socket (mainly for tests); the next call reconnects."""
        with self._lock:
            self._close_locked()

    # -- socket transport ----------------------------------------------------

    def _close_locked(self):
        sock = self._sock
        object.__setattr__(self, "_sock", None)
        if sock is not None:
            try:
                sock.close()
            except OSError:
                pass

    def _connect(self, timeout):
        """Connect (retrying while the daemon binds) with a bounded deadline."""
        last_err = None
        deadline = time.monotonic() + timeout
        delay = 0.02
        while True:
            sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
            try:
                sock.settimeout(5.0)
                sock.connect(self._sock_path)
                object.__setattr__(self, "_sock", sock)
                return
            except OSError as e:
                last_err = e
                try:
                    sock.close()
                except OSError:
                    pass
                if time.monotonic() >= deadline:
                    break
                time.sleep(delay)
                delay = min(delay * 1.5, 0.2)
        raise RuntimeError(
            f"zynseq bridge: cannot connect to {self._sock_path}: {last_err}"
        )

    def _ensure_connected(self):
        if self._sock is None:
            # Match the start-up retry budget: a systemd restart of the bridge
            # (RestartSec=1) or a jack2/bridge bounce should be transparent to
            # the UI threads instead of raising on the first failed call.
            self._connect(timeout=5.0)

    def _recv_exact(self, n):
        buf = bytearray()
        sock = self._sock
        while len(buf) < n:
            chunk = sock.recv(n - len(buf))
            if not chunk:
                raise ConnectionError("bridge closed the connection")
            buf += chunk
        return bytes(buf)

    def _read_payload(self, sock):
        (length,) = struct.unpack(">I", self._recv_exact(4))
        if length == 0 or length > MAX_FRAME:
            raise RuntimeError(f"invalid frame length {length}")
        return self._recv_exact(length)

    def _request(self, fn, args, blobs):
        """One request/response round trip.  Returns (result, [blob bytes])."""
        rid = self._next_id
        object.__setattr__(self, "_next_id", rid + 1)
        payload = {"id": rid, "fn": fn, "args": args}
        if blobs:
            payload["blobs"] = [base64.b64encode(b).decode("ascii") for b in blobs]
        data = json.dumps(payload, separators=(",", ":")).encode("utf-8")
        frame = struct.pack(">I", len(data)) + data
        with self._lock:
            try:
                self._ensure_connected()
            except RuntimeError as e:
                raise RuntimeError(f"zynseq bridge {fn}: {e}") from e
            try:
                self._sock.sendall(frame)
                raw = self._read_payload(self._sock)
            except (OSError, RuntimeError) as e:
                # The bridge may have restarted between calls: reconnect once
                # and resend.  Only transport errors reach this path; domain
                # errors arrive as a complete response below.
                self._close_locked()
                try:
                    self._connect(timeout=5.0)
                    self._sock.sendall(frame)
                    raw = self._read_payload(self._sock)
                except (OSError, RuntimeError) as e2:
                    self._close_locked()
                    raise RuntimeError(f"zynseq bridge {fn}: {e2}") from e2
        try:
            resp = json.loads(raw.decode("utf-8"))
        except (ValueError, UnicodeDecodeError) as e:
            raise RuntimeError(f"zynseq bridge {fn}: protocol error: {e}") from e
        if not isinstance(resp, dict):
            raise RuntimeError(f"zynseq bridge {fn}: protocol error: response is not an object")
        if resp.get("id") != rid:
            raise RuntimeError(
                f"zynseq bridge {fn}: reply id {resp.get('id')!r} does not match request {rid}"
            )
        if not resp.get("ok"):
            raise RuntimeError(f"zynseq bridge {fn}: {resp.get('err', 'error')}")
        try:
            out_blobs = [base64.b64decode(b) for b in resp.get("blobs", [])]
        except Exception as e:  # noqa: BLE001 - malformed base64 is a protocol error
            raise RuntimeError(f"zynseq bridge {fn}: protocol error: bad blob: {e}") from e
        return resp.get("result"), out_blobs

    # -- marshalling / dispatch ---------------------------------------------

    def _invoke(self, fn, raw_args, kwargs):
        name = fn._name
        if kwargs:
            raise RuntimeError(f"zynseq bridge {name}: keyword arguments are not supported")

        # Client-side no-ops (PROTOCOL.md): the daemon already called
        # init("zynseq") and freed state buffers server-side.
        if name == "init":
            return 0
        if name == "freeState":
            return None

        if name in _MISSING:
            # Let the daemon produce the canonical domain error; do not try to
            # serialise arguments (enableMidiLearn takes Python objects).
            self._request(name, [], [])
            raise RuntimeError(f"zynseq bridge {name}: unexpected success")

        params = _effective_params(name, fn.argtypes)

        wire_args = []
        blobs = []
        try:
            for i, (kind, default) in enumerate(params):
                if kind in _OUT_KINDS:
                    continue
                if i < len(raw_args):
                    value = raw_args[i]
                elif default is not _NODEF:
                    value = default
                else:
                    value = _zero_for(kind)
                if kind == "keys":
                    # The event-key count is the following scalar parameter.
                    nidx = i + 1
                    if nidx < len(raw_args):
                        count = _as_int(raw_args[nidx])
                    elif nidx < len(params) and params[nidx][1] is not _NODEF:
                        count = _as_int(params[nidx][1])
                    else:
                        count = 0
                    blobs.append(_read_u32_array(value, count))
                elif kind == "str":
                    blobs.append(_as_bytes(value))
                elif kind == "blob":
                    blobs.append(_as_bytes(value))
                elif kind == "ev":
                    blobs.append(_read_event(value))
                elif kind == "id":
                    wire_args.append(_coerce_client_id(value))
                else:
                    wire_args.append(_as_scalar(kind, value))
        except RuntimeError as e:
            raise RuntimeError(f"zynseq bridge {name}: {e}") from e
        except (TypeError, ValueError, struct.error) as e:
            raise RuntimeError(f"zynseq bridge {name}: bad argument: {e}") from e

        result, out_blobs = self._request(name, wire_args, blobs)
        return self._post(name, result, out_blobs, raw_args)

    def _post(self, name, result, out_blobs, raw_args):
        if name in ("getState", "getSequenceName"):
            return out_blobs[0] if out_blobs else b""
        if name in ("convertPattern", "convertToJson"):
            # ctypes c_char_p returns None for a NULL pointer.
            if result is None or result < 0 or not out_blobs:
                return None
            return out_blobs[0]
        if name == "getProgress":
            return _float_array(result or [])
        if name == "getStateChange":
            buf = raw_args[0] if raw_args else None
            size = _as_int(raw_args[1]) if len(raw_args) > 1 else 0
            return _write_u32_array(buf, result or [], size)
        if name == "getPatternSelectionKeys":
            buf = raw_args[1] if len(raw_args) > 1 else None
            limit = _as_int(raw_args[2]) if len(raw_args) > 2 else 0
            if out_blobs and buf is not None:
                raw = out_blobs[0]
                n = len(raw) // 4
                keys = list(struct.unpack(f"<{n}I", raw[:n * 4]))
                _write_u32_array(buf, keys, limit)
            return int(result or 0)
        if name in ("getEventDataAt", "getBufferEventDataAt"):
            if out_blobs and len(raw_args) > 1:
                _write_event(raw_args[1], out_blobs[0])
            return result
        if name == "getNoteData":
            if out_blobs and len(raw_args) > 2:
                _write_event(raw_args[2], out_blobs[0])
            return result
        if name == "setNoteData":
            # Echoed back unchanged by the daemon; write back for parity.
            if out_blobs and len(raw_args) > 2:
                _write_event(raw_args[2], out_blobs[0])
            return result
        return result
