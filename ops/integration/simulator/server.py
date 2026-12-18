#!/usr/bin/env python3
"""Hardware-independent Zynthian WebUI simulator.

A checked-in Python 3 standard-library server that serves the built SPA and a
faithful, stateful subset of the Rust HTTP/WebSocket contract used by the
browser and the integration suite.  It intentionally seeds **no** MIDI
hardware devices: physical controllers can be injected through `/__sim/devices`
for simulator-only UI assertions.

Environment:
  SIM_PORT     listen port (default 8099)
  SIM_PUBLIC   built SPA directory (default ./public)
"""

from __future__ import annotations

import base64
import copy
import hashlib
import json
import math
import os
import re
import socket
import struct
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, unquote, urlparse

PORT = int(os.environ.get("SIM_PORT", "8099"))
PUBLIC = Path(os.environ.get("SIM_PUBLIC", "public")).resolve()

# ---------------------------------------------------------------------------
# Constants mirrored from the Rust server

BACKUP_FORMAT = "zynthian-webui-backup"
BACKUP_VERSION = 1
ALLOWED_FILES = [
    "webui-decks.json",
    "webui-deck-recovery.zss",
    "webui-routes.json",
    "webui-seq.json",
    "webui-setlist.json",
    "webui-launchpad.json",
    "webui-favorites.json",
    "webui-mpk.json",
]
LIVE_FILES = [
    "webui-routes.json",
    "webui-seq.json",
    "webui-setlist.json",
    "webui-favorites.json",
]
MAX_BACKUP_BYTES = 2 * 1024 * 1024

SCALE_ORDER = [
    "minor pentatonic",
    "major pentatonic",
    "minor",
    "major",
    "dorian",
    "chromatic",
]
RIGHT_FN = ["arm", "solo", "mute", "stop", "sendB", "sendA", "pan", "volume"]
KNOB_ACTIONS = [
    "none",
    "presets",
    "focusDeck",
    "rack1",
    "rack2",
    "rack3",
    "rack4",
    "rack5",
    "rack6",
    "rack7",
    "rack8",
    "level",
    "balance",
]
DEFAULT_KNOB_ACTIONS = [
    "presets",
    "focusDeck",
    "rack1",
    "rack2",
    "rack3",
    "rack4",
    "level",
    "balance",
]
GEN1_CCS = [48, 49, 50, 51, 52, 53, 54, 55]
MK3_CCS = [70, 71, 72, 73, 74, 75, 76, 77]
MAX_SCENES = 16
MAX_ARRANGEMENT_ITEMS = 32
MAX_ARRANGEMENT_REPEATS = 32
MAX_FAVORITES = 64
MAX_RECENTS = 24
MAX_SETLIST_ITEMS = 128
STEPS_PER_BEAT = 4
DEFAULT_STEPS = 16
CLOCKS_PER_STEP = 480
MAX_ZONES = 8

SNAPSHOT_NAME_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9 ._-]{0,63}\.zss$")


class ApiError(Exception):
    def __init__(self, status: int, message: str):
        super().__init__(message)
        self.status = status
        self.message = message


# ---------------------------------------------------------------------------
# Seed state

def controllers() -> list[dict]:
    return [
        {"symbol": "volume", "name": "volume", "group": "Params", "value": 96, "min": 0, "max": 127, "default": 96, "toggle": False, "labels": None},
        {"symbol": "panning", "name": "panning", "group": "Params", "value": 64, "min": 0, "max": 127, "default": 64, "toggle": False, "labels": None},
        {"symbol": "filter cutoff", "name": "filter cutoff", "group": "Params", "value": 80, "min": 0, "max": 127, "default": 64, "toggle": False, "labels": None},
        {"symbol": "resonance", "name": "resonance", "group": "Params", "value": 20, "min": 0, "max": 127, "default": 0, "toggle": False, "labels": None},
        {"symbol": "attack", "name": "attack", "group": "Env", "value": 10, "min": 0, "max": 127, "default": 0, "toggle": False, "labels": None},
        {"symbol": "decay", "name": "decay", "group": "Env", "value": 40, "min": 0, "max": 127, "default": 0, "toggle": False, "labels": None},
        {"symbol": "release", "name": "release", "group": "Env", "value": 30, "min": 0, "max": 127, "default": 0, "toggle": False, "labels": None},
        {"symbol": "bypass", "name": "bypass", "group": "Misc", "value": 0, "min": 0, "max": 1, "default": 0, "toggle": True, "labels": ["off", "on"]},
    ]


def fx_controllers() -> list[dict]:
    return [
        {"symbol": "mix", "name": "mix", "group": "Params", "value": 64, "min": 0, "max": 127, "default": 64, "toggle": False, "labels": None},
        {"symbol": "time", "name": "time", "group": "Params", "value": 48, "min": 0, "max": 127, "default": 32, "toggle": False, "labels": None},
        {"symbol": "feedback", "name": "feedback", "group": "Params", "value": 40, "min": 0, "max": 127, "default": 32, "toggle": False, "labels": None},
    ]


def make_mixer(level: float = 0.8) -> dict:
    return {"level": level, "balance": 0.0, "mute": False, "solo": False}


def make_synth(proc_id: int, name: str, preset: str | None, bank: str | None, eng_code: str) -> dict:
    return {
        "id": proc_id,
        "kind": "synth",
        "slot": 1,
        "name": name,
        "bank": bank,
        "preset": preset,
        "eng_code": eng_code,
        "bypassed": False,
        "controllers": controllers(),
    }


def make_fx(proc_id: int, name: str, slot: int) -> dict:
    return {
        "id": proc_id,
        "kind": "fx",
        "slot": slot,
        "name": name,
        "bank": None,
        "preset": "Default",
        "eng_code": name,
        "bypassed": False,
        "controllers": fx_controllers(),
    }


ENGINES = [
    {"code": "ZY", "name": "ZynAddSubFX", "cat": "Synth", "type": "Synth"},
    {"code": "JV/RipplerX", "name": "RipplerX", "cat": "Synth", "type": "Synth"},
    {"code": "JV/Fluid Guitars", "name": "Fluid Guitars", "cat": "Sampler", "type": "Synth"},
    {"code": "JV/Reverb", "name": "Reverb", "cat": "Reverb", "type": "Audio Effect"},
    {"code": "JV/Delay", "name": "Delay", "cat": "Delay", "type": "Audio Effect"},
]

ENGINE_BANKS = {
    "ZynAddSubFX": [
        {"index": 0, "name": "Bank A"},
        {"index": 1, "name": "Bank B"},
    ],
    "RipplerX": [
        {"index": 0, "name": "Bank A"},
        {"index": 1, "name": "Bank B"},
    ],
    "Fluid Guitars": [
        {"index": 0, "name": "Bank A"},
        {"index": 1, "name": "Bank B"},
    ],
    "Reverb": [{"index": 0, "name": "Presets"}],
    "Delay": [{"index": 0, "name": "Presets"}],
}

ENGINE_PRESETS = {
    ("ZynAddSubFX", 0): ["Brass", "Strings", "Lead"],
    ("ZynAddSubFX", 1): ["Pad", "Bass"],
    ("RipplerX", 0): ["RipplerX Bells", "Bells2", "Vibes"],
    ("RipplerX", 1): ["Glass", "Pluck"],
    ("Fluid Guitars", 0): ["Nylon", "Steel", "Clean"],
    ("Fluid Guitars", 1): ["Muted", "Overdrive"],
    ("Reverb", 0): ["Default", "Hall"],
    ("Delay", 0): ["Default", "Ping Pong"],
}


def banks_for(engine_name: str) -> list[dict]:
    return copy.deepcopy(ENGINE_BANKS.get(engine_name, [{"index": 0, "name": "Bank A"}]))


def presets_for(engine_name: str, bank_index: int) -> list[dict]:
    names = ENGINE_PRESETS.get((engine_name, bank_index), ["Default"])
    return [{"index": i, "name": n} for i, n in enumerate(names)]


def bank_name_for(engine_name: str, bank_index: int) -> str:
    for bank in banks_for(engine_name):
        if bank["index"] == bank_index:
            return bank["name"]
    return f"Bank {bank_index}"


def engine_by_code_or_name(raw: str) -> dict | None:
    for engine in ENGINES:
        if engine["code"] == raw or engine["name"] == raw:
            return engine
    return None


def seed_zynthian() -> dict:
    chains = [
        {
            "id": 0,
            "title": "Main",
            "midi_chan": None,
            "mixer": make_mixer(0.8),
            "processors": [],
        },
        {
            "id": 2,
            "title": "ZynAddSubFX",
            "midi_chan": 0,
            "mixer": make_mixer(),
            "processors": [
                make_synth(102, "ZynAddSubFX", "Brass", "Bank A", "ZY"),
                make_fx(202, "Reverb", 2),
            ],
        },
        {
            "id": 3,
            "title": "RipplerX",
            "midi_chan": 1,
            "mixer": make_mixer(),
            "processors": [
                make_synth(103, "RipplerX", "RipplerX Bells", "Bank A", "JV/RipplerX"),
            ],
        },
        {
            "id": 4,
            "title": "Fluid Guitars",
            "midi_chan": 2,
            "mixer": make_mixer(),
            "processors": [
                make_synth(104, "Fluid Guitars", "Nylon", "Bank A", "JV/Fluid Guitars"),
            ],
        },
    ]
    return {
        "id": 1,
        "ts": time.time(),
        "active_chain_id": 2,
        "active_chain": 1,
        "chains": chains,
        "devices": [],
    }


def seed_scenes(sim: dict) -> list[dict]:
    scenes = []
    for index in range(8):
        lanes = {}
        for chan in range(16):
            lanes[chan] = new_lane(sim)
        scenes.append({"name": f"Scene {index + 1}", "lanes": lanes})
    return scenes


def new_lane(sim: dict) -> dict:
    sim["counters"]["pattern"] += 1
    return {
        "pattern": sim["counters"]["pattern"],
        "steps": DEFAULT_STEPS,
        "notes": [],
        "undo": [],
        "redo": [],
        "play_state": 0,
    }


def build_seed() -> dict:
    sim = {
        "zynthian": seed_zynthian(),
        "bridge_devices": [],
        "ports": [],
        "midi_slot": "ZynMidiRouter:dev0_in",
        "audio_listeners": 0,
        "catalog": {
            "engines": copy.deepcopy(ENGINES),
            "banks": banks_for("ZynAddSubFX"),
            "presets": presets_for("ZynAddSubFX", 0),
        },
        "lp": {
            "pad_mode": "stepper",
            "mix_fn": "none",
            "armed_chan": None,
            "root": 0,
            "scale": "minor pentatonic",
            "octave": 48,
            "pad_page": 0,
            "roll_base": 48,
            "setlist_page": 0,
        },
        "mpk": {
            "keys_chan": None,
            "pads_chan": None,
            "knob_actions": list(DEFAULT_KNOB_ACTIONS),
            "knob_values": [None] * 8,
            "rel": [{"last": None, "accum": 0} for _ in range(8)],
            "last_action": None,
            "rev": 0,
        },
        "seq": {
            "scenes": [],
            "active": 0,
            "tempo": 120.0,
            "bpb": 4,
            "beat": 1,
            "transport_started_at": None,
            "timing": {
                "metronomeMode": 0,
                "metronomeVolume": 1.0,
                "swingAmount": 0.0,
                "swingDiv": 4,
                "quantize": 0,
            },
            "record": {
                "recording": False,
                "phrase": 0,
                "chan": None,
                "countIn": 0,
                "quantize": 1,
                "replace": False,
                "recorded": 0,
                "elapsed_secs": 0.0,
                "started_at": None,
                "clientCapture": False,
                "held": {},
                "notes": [],
            },
            "arrangement": {
                "items": [],
                "loop": False,
                "playing": False,
                "current_index": None,
                "current_repeat": 0,
            },
        },
        "snapshots": {
            "names": ["demo.zss", "song.zss"],
            "current": None,
            "zs3_by_snapshot": {},
            "current_zs3": None,
            "zs3_counter": 0,
        },
        "setlist": {"items": [], "active_id": None, "next_id": 1},
        "routes": [],
        "favorites": {"favorites": [], "recents": []},
        "recovery": {
            "exists": True,
            "size": 4096,
            "modified": time.time(),
            "saves": 0,
        },
        "injected": {"mpk": False, "launchpad": False},
        "delay_state": {"ms": 0, "times": 0},
        "counters": {"pattern": 0, "cmd_id": 1},
    }
    sim["seq"]["scenes"] = seed_scenes(sim)
    return sim


SIM = build_seed()
LOCK = threading.RLock()
EVENTS_COND = threading.Condition()
EVENTS_VERSION = 0
SEQ_STATE_REV = 0
SEQ_STATE_REV_LOCK = threading.Lock()


def next_seq_rev() -> int:
    global SEQ_STATE_REV
    with SEQ_STATE_REV_LOCK:
        SEQ_STATE_REV += 1
        return SEQ_STATE_REV


def notify_events() -> None:
    """Wake `/ws/events` pusher threads (simulates server push)."""
    global EVENTS_VERSION
    with EVENTS_COND:
        EVENTS_VERSION += 1
        EVENTS_COND.notify_all()


def deep(value):
    return copy.deepcopy(value)


def touch(sim: dict) -> None:
    """Bump the snapshot revision (`ts`/`id`) strictly monotonically."""
    z = sim["zynthian"]
    z["ts"] = float(z["ts"]) + 1.0
    z["id"] = int(z.get("id", 0)) + 1
    active = z.get("active_chain_id")
    z["active_chain"] = next(
        (i for i, c in enumerate(z["chains"]) if c.get("id") == active), None
    )
    notify_events()


def non_main_chains(sim: dict) -> list[dict]:
    return [c for c in sim["zynthian"]["chains"] if c.get("id") != 0]


def live_deck_channels(sim: dict) -> list[int]:
    channels: list[int] = []
    for chain in sim["zynthian"]["chains"]:
        if chain.get("id") == 0:
            continue
        chan = chain.get("midi_chan")
        if isinstance(chan, int) and not isinstance(chan, bool) and 0 <= chan <= 15:
            if chan not in channels:
                channels.append(chan)
    return channels


def find_chain(sim: dict, chain_id) -> dict | None:
    if not isinstance(chain_id, int) or isinstance(chain_id, bool):
        return None
    return next((c for c in sim["zynthian"]["chains"] if c.get("id") == chain_id), None)


def focused_chain(sim: dict) -> dict | None:
    decks = non_main_chains(sim)
    active = sim["zynthian"].get("active_chain_id")
    for chain in decks:
        if chain.get("id") == active:
            return chain
    return decks[0] if decks else None


def synth_of(chain: dict | None) -> dict | None:
    if chain is None:
        return None
    return next((p for p in chain.get("processors", []) if p.get("kind") == "synth"), None)


def deck_title(chain: dict) -> str:
    title = chain.get("title")
    return title if isinstance(title, str) and title else f"Deck {chain.get('id')}"


def opt_label(value) -> str | None:
    if not isinstance(value, str):
        return None
    trimmed = value.strip()
    if trimmed == "" or trimmed.lower() in ("none", "null"):
        return None
    return trimmed


def deck_engine_name(chain: dict | None) -> str | None:
    synth = synth_of(chain)
    return opt_label(synth.get("name")) if synth else None


def set_chain_preset(chain: dict, preset: str | None, bank: str | None = None) -> None:
    synth = synth_of(chain)
    if synth is None:
        return
    synth["preset"] = preset
    if bank is not None:
        synth["bank"] = bank


def preset_step_for_chain(sim: dict, chain: dict, step: int) -> str | None:
    synth = synth_of(chain)
    if synth is None:
        return None
    engine = opt_label(synth.get("name")) or ""
    banks = banks_for(engine)
    current_bank = opt_label(synth.get("bank"))
    bank_index = 0
    for bank in banks:
        if bank["name"] == current_bank:
            bank_index = bank["index"]
            break
    presets = presets_for(engine, bank_index)
    if not presets:
        return opt_label(synth.get("preset"))
    names = [p["name"] for p in presets]
    current = opt_label(synth.get("preset"))
    if current in names:
        new_idx = (names.index(current) + step) % len(names)
    elif current is None:
        new_idx = (step - 1) % len(names) if step > 0 else (len(names) + step) % len(names)
    else:
        # Unknown preset name: step in from before the first / after the last.
        idx = -1 if step > 0 else len(names)
        new_idx = (idx + step) % len(names)
    synth["preset"] = names[new_idx]
    synth["bank"] = bank_name_for(engine, bank_index)
    return names[new_idx]


def mpk_deck_label(chain: dict) -> str:
    synth = synth_of(chain)
    preset = opt_label(synth.get("preset")) if synth else None
    engine = opt_label(synth.get("name")) if synth else None
    if preset:
        return preset
    if engine:
        return engine
    title = opt_label(chain.get("title"))
    return title or "?"


# ---------------------------------------------------------------------------
# Devices / hardware injection

def bridge_devices(sim: dict) -> list[dict]:
    out = []
    if sim["injected"]["mpk"]:
        out.append(
            {
                "index": 3,
                "name": "MPK mini play",
                "aliases": ["MPK mini play"],
                "capture_port": "system:midi_capture_3",
                "playback_port": "system:midi_playback_3",
                "connected_to": ["webui:in3"],
            }
        )
    if sim["injected"]["launchpad"]:
        out.append(
            {
                "index": 4,
                "name": "Launchpad X LPX DAW",
                "aliases": ["Launchpad X LPX DAW"],
                "capture_port": "system:midi_capture_4",
                "playback_port": "system:midi_playback_4",
                "connected_to": ["webui:in4"],
            }
        )
    return out


def zynthian_devices(sim: dict) -> list[dict]:
    out = []
    if sim["injected"]["launchpad"]:
        out.append({"zmip": 1, "name": "Launchpad X LPX DAW", "uid": "Launchpad X LPX DAW"})
    if sim["injected"]["mpk"]:
        out.append({"zmip": 2, "name": "MPK mini play", "uid": "MPK mini play"})
    return out


def lp_devices(sim: dict) -> list[dict]:
    if sim["injected"]["launchpad"]:
        return [
            {
                "name": "Launchpad X LPX DAW",
                "capture": 4,
                "zmip": 1,
                "kind": "lpx",
            }
        ]
    return []


def mpk_devices(sim: dict) -> list[dict]:
    if sim["injected"]["mpk"]:
        return [
            {
                "name": "MPK mini play",
                "capture": 3,
                "zmip": 2,
                "kind": "gen1",
                "ccs": list(GEN1_CCS),
            }
        ]
    return []


def ports(sim: dict) -> list[str]:
    out = ["ZynMidiRouter:dev0_in"]
    if sim["injected"]["mpk"]:
        out.extend(["system:midi_capture_3", "system:midi_playback_3"])
    if sim["injected"]["launchpad"]:
        out.extend(["system:midi_capture_4", "system:midi_playback_4"])
    return out


def zynthian_payload(sim: dict) -> dict:
    z = deep(sim["zynthian"])
    z["devices"] = zynthian_devices(sim)
    return z


def api_state_payload(sim: dict) -> dict:
    return {
        "midi_slot": sim["midi_slot"],
        "audio_listeners": sim["audio_listeners"],
        "devices": bridge_devices(sim),
        "ports": ports(sim),
        "zynthian": zynthian_payload(sim),
    }


# ---------------------------------------------------------------------------
# Launchpad mirror

def lp_armed_deck(sim: dict) -> dict | None:
    decks = sorted(non_main_chains(sim), key=lambda c: c["id"])
    armed_chan = sim["lp"]["armed_chan"]
    if isinstance(armed_chan, int) and not isinstance(armed_chan, bool):
        for deck in decks:
            if deck.get("midi_chan") == armed_chan:
                return deck
    for deck in decks:
        if isinstance(deck.get("midi_chan"), int):
            return deck
    return decks[0] if decks else None


def lp_view(sim: dict) -> dict:
    decks = sorted(non_main_chains(sim), key=lambda c: c["id"])
    armed = lp_armed_deck(sim)
    armed_chan = armed.get("midi_chan") if armed and isinstance(armed.get("midi_chan"), int) else 0
    seq_playing = False
    seq_step = 0
    if sim["seq"]["scenes"]:
        view = seq_state_view(sim, 0)
        seq_playing = view["playing"]
        seq_step = view["step"]
    setlist = sim["setlist"]
    items = [
        {"id": item["id"], "title": item["title"]} for item in setlist["items"]
    ]
    return {
        "ok": True,
        "padMode": sim["lp"]["pad_mode"],
        "mixFn": sim["lp"]["mix_fn"],
        "armedDeck": armed.get("id") if armed else None,
        "armedChan": armed_chan,
        "armedTitle": deck_title(armed) if armed else None,
        "padPage": sim["lp"]["pad_page"],
        "rollBase": sim["lp"]["roll_base"],
        "octave": sim["lp"]["octave"],
        "root": sim["lp"]["root"],
        "scale": sim["lp"]["scale"],
        "playing": seq_playing,
        "step": seq_step,
        "devices": lp_devices(sim),
        "decks": [
            {
                "id": c["id"],
                "title": deck_title(c),
                "chan": c.get("midi_chan"),
                "level": float(c.get("mixer", {}).get("level", 0.8)),
                "balance": float(c.get("mixer", {}).get("balance", 0.0)),
                "mute": bool(c.get("mixer", {}).get("mute", False)),
                "solo": bool(c.get("mixer", {}).get("solo", False)),
            }
            for c in decks
        ],
        "leds": {
            "grid": [0] * 64,
            "top": [0] * 8,
            "right": [0] * 8,
        },
        # The simulator always presents the programmer-mode mirror.
        "programmer": True,
        "setlistPage": sim["lp"]["setlist_page"],
        "setlistActiveId": setlist["active_id"],
        "setlistItems": items,
    }


def sanitize_lp_settings(settings: dict, sim: dict) -> None:
    if settings["pad_mode"] not in ("stepper", "notes", "roll", "setlist"):
        settings["pad_mode"] = "stepper"
    if settings["mix_fn"] not in ("none", "volume", "pan", "stop", "mute", "solo", "arm"):
        settings["mix_fn"] = "none"
    if settings["mix_fn"] in ("sendA", "sendB"):
        settings["mix_fn"] = "none"
    if settings["pad_mode"] == "setlist":
        settings["mix_fn"] = "none"
    if settings["armed_chan"] is not None:
        if not isinstance(settings["armed_chan"], int) or settings["armed_chan"] < 0 or settings["armed_chan"] > 15:
            settings["armed_chan"] = None
    settings["root"] = settings["root"] % 12
    if settings["scale"] not in SCALE_ORDER:
        settings["scale"] = "minor pentatonic"
    settings["octave"] = max(12, min(96, settings["octave"]))
    settings["pad_page"] = max(0, min(7, settings["pad_page"]))
    settings["roll_base"] = max(0, min(120, settings["roll_base"]))
    settings["setlist_page"] = max(0, min(1, settings["setlist_page"]))


def cycle_armed(sim: dict, delta: int) -> None:
    decks = sorted(
        [c for c in non_main_chains(sim) if isinstance(c.get("midi_chan"), int)],
        key=lambda c: c["id"],
    )
    if not decks:
        return
    current = lp_armed_deck(sim)
    current_id = current.get("id") if current else None
    pos = next((i for i, c in enumerate(decks) if c["id"] == current_id), 0)
    nxt = decks[(pos + delta) % len(decks)]
    sim["lp"]["armed_chan"] = nxt.get("midi_chan")


def lp_action(sim: dict, body) -> dict:
    if not isinstance(body, dict):
        raise ApiError(400, "action body must be a JSON object")
    kind = body.get("action")
    if kind not in ("top", "right", "pad", "set"):
        raise ApiError(400, "unknown action")
    settings = sim["lp"]
    if kind == "set":
        if "padMode" in body and isinstance(body["padMode"], str):
            settings["pad_mode"] = body["padMode"]
        if "mixFn" in body and isinstance(body["mixFn"], str):
            settings["mix_fn"] = body["mixFn"]
        if "armedChan" in body:
            v = body["armedChan"]
            settings["armed_chan"] = v if isinstance(v, int) and not isinstance(v, bool) and 0 <= v <= 15 else None
        if "armedDeck" in body and isinstance(body["armedDeck"], int) and not isinstance(body["armedDeck"], bool):
            chain = find_chain(sim, body["armedDeck"])
            settings["armed_chan"] = chain.get("midi_chan") if chain else settings["armed_chan"]
        for field, key in (
            ("root", "root"),
            ("octave", "octave"),
            ("padPage", "pad_page"),
            ("rollBase", "roll_base"),
            ("setlistPage", "setlist_page"),
        ):
            if field in body and isinstance(body[field], int) and not isinstance(body[field], bool):
                settings[key] = body[field]
        if "scale" in body and isinstance(body["scale"], str):
            settings["scale"] = body["scale"]
        sanitize_lp_settings(settings, sim)
        touch(sim)
        return lp_view(sim)
    if kind == "top":
        t = body.get("t")
        if not isinstance(t, int) or isinstance(t, bool) or not (0 <= t <= 7):
            return lp_view(sim)
        hold = body.get("hold") is True
        if t == 4 and hold:
            settings["pad_mode"] = "setlist"
            settings["mix_fn"] = "none"
            touch(sim)
            return lp_view(sim)
        mode = settings["pad_mode"]
        if t == 4:
            settings["pad_mode"] = "stepper"
            settings["mix_fn"] = "none"
        elif t == 5:
            settings["pad_mode"] = "notes"
            settings["mix_fn"] = "none"
        elif t == 6:
            settings["pad_mode"] = "roll"
            settings["mix_fn"] = "none"
        elif t == 7:
            seq_transport(sim, "toggle")
        elif mode == "stepper":
            if t == 0:
                settings["pad_page"] = min(7, settings["pad_page"] + 1)
            elif t == 1:
                settings["pad_page"] = max(0, settings["pad_page"] - 1)
            elif t == 2:
                cycle_armed(sim, -1)
            elif t == 3:
                cycle_armed(sim, 1)
        elif mode == "roll":
            if t == 0:
                settings["roll_base"] = min(120, settings["roll_base"] + 8)
            elif t == 1:
                settings["roll_base"] = max(0, settings["roll_base"] - 8)
            elif t == 2:
                settings["pad_page"] = max(0, settings["pad_page"] - 1)
            elif t == 3:
                settings["pad_page"] = min(7, settings["pad_page"] + 1)
        elif mode == "notes":
            if t == 0:
                settings["octave"] = min(96, settings["octave"] + 12)
            elif t == 1:
                settings["octave"] = max(12, settings["octave"] - 12)
            elif t == 2:
                settings["root"] = (settings["root"] + 11) % 12
            elif t == 3:
                settings["root"] = (settings["root"] + 1) % 12
        else:  # setlist
            if t == 0:
                settings["setlist_page"] = min(1, settings["setlist_page"] + 1)
            elif t == 1:
                settings["setlist_page"] = max(0, settings["setlist_page"] - 1)
            elif t == 2:
                setlist_step(sim, False)
            elif t == 3:
                setlist_step(sim, True)
        sanitize_lp_settings(settings, sim)
        touch(sim)
        return lp_view(sim)
    if kind == "right":
        q = body.get("q")
        if not isinstance(q, int) or isinstance(q, bool) or not (0 <= q <= 7):
            return lp_view(sim)
        if settings["pad_mode"] == "setlist":
            return lp_view(sim)
        fn = RIGHT_FN[q]
        if fn in ("sendA", "sendB"):
            return lp_view(sim)
        settings["mix_fn"] = "none" if settings["mix_fn"] == fn else fn
        touch(sim)
        return lp_view(sim)
    # pad
    i = body.get("i")
    on = body.get("on", True) is not False
    if not isinstance(i, int) or isinstance(i, bool) or not (0 <= i < 64):
        return lp_view(sim)
    if settings["pad_mode"] == "setlist":
        if on:
            index = settings["setlist_page"] * 64 + i
            if 0 <= index < len(sim["setlist"]["items"]):
                load_setlist_item(sim, sim["setlist"]["items"][index]["id"])
                touch(sim)
        return lp_view(sim)
    fn = settings["mix_fn"]
    decks = sorted(non_main_chains(sim), key=lambda c: c["id"])
    col = i % 8
    row = i // 8
    changed = False
    if fn == "volume" and on and col < len(decks):
        deck = decks[col]
        deck.setdefault("mixer", make_mixer())["level"] = round((row / 7) * 100) / 100
        changed = True
    elif fn == "pan" and on and row < len(decks):
        deck = decks[row]
        deck.setdefault("mixer", make_mixer())["balance"] = round(((col / 7) * 2 - 1) * 100) / 100
        changed = True
    elif fn in ("mute", "solo") and on and row == 0 and col < len(decks):
        deck = decks[col]
        mixer = deck.setdefault("mixer", make_mixer())
        mixer[fn] = not bool(mixer.get(fn, False))
        changed = True
    elif fn == "arm" and on and row == 0 and col < len(decks):
        settings["armed_chan"] = decks[col].get("midi_chan")
        changed = True
    if changed:
        touch(sim)
    return lp_view(sim)


# ---------------------------------------------------------------------------
# MPK mini play profile

def mpk_settings_dict(sim: dict) -> dict:
    return sim["mpk"]


def mpk_deck_summary(sim: dict, chain: dict, focused_id) -> dict:
    synth = synth_of(chain)
    return {
        "id": chain.get("id"),
        "title": chain.get("title") or "",
        "chan": chain.get("midi_chan") if isinstance(chain.get("midi_chan"), int) else None,
        "engine": opt_label(synth.get("name")) if synth else None,
        "bank": opt_label(synth.get("bank")) if synth else None,
        "preset": opt_label(synth.get("preset")) if synth else None,
        "focused": chain.get("id") == focused_id,
    }


def mpk_view(sim: dict, bump: bool = True) -> dict:
    mpk = sim["mpk"]
    if bump:
        mpk["rev"] = int(mpk["rev"]) + 1
    devices = mpk_devices(sim)
    decks = non_main_chains(sim)
    active = sim["zynthian"].get("active_chain_id")
    focused = next((c for c in decks if c.get("id") == active), decks[0] if decks else None)
    focused_id = focused.get("id") if focused else None

    def deck_on_chan(chan: int | None) -> dict | None:
        if chan is None:
            return None
        return next((c for c in decks if c.get("midi_chan") == chan), None)

    keys_chan = mpk["keys_chan"]
    pads_chan = mpk["pads_chan"]
    if isinstance(keys_chan, int) and 0 <= keys_chan <= 15:
        keys_target = keys_chan
        keys_deck = deck_on_chan(keys_chan)
    else:
        keys_target = (
            focused.get("midi_chan")
            if focused and isinstance(focused.get("midi_chan"), int)
            else 0
        )
        keys_deck = focused
    if isinstance(pads_chan, int) and 0 <= pads_chan <= 15:
        pads_target = pads_chan
        pads_deck = deck_on_chan(pads_chan)
    else:
        pads_target = keys_target
        pads_deck = keys_deck

    ccs = devices[0]["ccs"] if devices else list(GEN1_CCS)
    focused_synth = synth_of(focused)
    return {
        "ok": True,
        "rev": mpk["rev"],
        "devices": devices,
        "owned": len(devices) > 0,
        "keysChan": keys_chan if isinstance(keys_chan, int) else None,
        "padsChan": pads_chan if isinstance(pads_chan, int) else None,
        "keysTarget": keys_target,
        "padsTarget": pads_target,
        "keysTitle": deck_title(keys_deck) if keys_deck else None,
        "padsTitle": deck_title(pads_deck) if pads_deck else None,
        "focusedDeck": focused_id,
        "focusedTitle": deck_title(focused) if focused else None,
        "focusedChan": focused.get("midi_chan") if focused and isinstance(focused.get("midi_chan"), int) else None,
        "focusedEngine": opt_label(focused_synth.get("name")) if focused_synth else None,
        "focusedBank": opt_label(focused_synth.get("bank")) if focused_synth else None,
        "focusedPreset": opt_label(focused_synth.get("preset")) if focused_synth else None,
        "knobActions": list(mpk["knob_actions"]),
        "knobCcs": ccs,
        "knobValues": list(mpk["knob_values"]),
        "lastAction": mpk["last_action"],
        "decks": [mpk_deck_summary(sim, chain, focused_id) for chain in decks],
    }


def parse_mpk_chan(value, name: str):
    if value is None:
        return None
    if isinstance(value, bool) or not isinstance(value, int) or not (0 <= value <= 15):
        raise ApiError(400, f"{name} must be null or an integer 0..=15")
    return value


def parse_mpk_step(value) -> int:
    if isinstance(value, bool) or not isinstance(value, int):
        raise ApiError(400, "step must be an integer")
    if value == 0 or not (-16 <= value <= 16):
        raise ApiError(400, "step must be a non-zero integer between -16 and 16")
    return value


def mpk_apply_preset_step(sim: dict, step: int) -> str:
    chain = focused_chain(sim)
    if chain is None:
        raise ApiError(400, "no focused deck")
    preset_step_for_chain(sim, chain, step)
    touch(sim)
    return f"preset {step:+d} -> {mpk_deck_label(chain)}"


def mpk_apply_focus_step(sim: dict, step: int) -> str:
    decks = non_main_chains(sim)
    if not decks:
        raise ApiError(400, "no decks")
    focused = focused_chain(sim)
    current_id = focused.get("id") if focused else None
    index = next((i for i, c in enumerate(decks) if c.get("id") == current_id), 0)
    nxt = decks[(index + step) % len(decks)]
    sim["zynthian"]["active_chain_id"] = nxt.get("id")
    touch(sim)
    return f"focus -> {deck_title(nxt)}"


def mpk_rack_value(cc: int, min_v: float, max_v: float, toggle: bool) -> float:
    if toggle:
        return max_v if cc >= 64 else min_v
    return min_v + round((cc / 127.0) * (max_v - min_v))


def format_value(value: float) -> str:
    if float(value).is_integer():
        return str(int(value))
    return str(value)


def mpk_action(sim: dict, body) -> dict:
    if not isinstance(body, dict):
        raise ApiError(400, "action body must be a JSON object")
    kind = body.get("action")
    if not isinstance(kind, str):
        raise ApiError(400, "action must be a string")
    allowed = {
        "set": ["action", "keysChan", "padsChan", "knobActions"],
        "preset": ["action", "step"],
        "focus": ["action", "step"],
        "cc": ["action", "cc", "value"],
    }
    if kind not in allowed:
        raise ApiError(400, f"unknown action '{kind}'")
    for key in body.keys():
        if key not in allowed[kind]:
            raise ApiError(400, f"unexpected field '{key}'")
    mpk = sim["mpk"]
    if kind == "set":
        keys_chan = None
        pads_chan = None
        knob_actions = None
        if "keysChan" in body:
            keys_chan = parse_mpk_chan(body["keysChan"], "keysChan")
        if "padsChan" in body:
            pads_chan = parse_mpk_chan(body["padsChan"], "padsChan")
        if "knobActions" in body:
            arr = body["knobActions"]
            if not isinstance(arr, list) or len(arr) != 8:
                raise ApiError(400, "knobActions must be an array of 8 actions")
            actions = []
            for item in arr:
                if not isinstance(item, str):
                    raise ApiError(400, "knobActions entries must be strings")
                if item not in KNOB_ACTIONS:
                    raise ApiError(400, f"unknown knob action '{item}'")
                actions.append(item)
            knob_actions = actions
        if "keysChan" not in body and "padsChan" not in body and "knobActions" not in body:
            raise ApiError(400, "at least one of keysChan, padsChan, knobActions is required")
        old_actions = list(mpk["knob_actions"])
        if "keysChan" in body:
            mpk["keys_chan"] = keys_chan
        if "padsChan" in body:
            mpk["pads_chan"] = pads_chan
        if knob_actions is not None:
            mpk["knob_actions"] = knob_actions
        for i in range(8):
            if old_actions[i] != mpk["knob_actions"][i]:
                mpk["rel"][i] = {"last": None, "accum": 0}
        touch(sim)
        return mpk_view(sim)
    if kind == "preset":
        step = parse_mpk_step(body.get("step"))
        mpk["last_action"] = mpk_apply_preset_step(sim, step)
        return mpk_view(sim)
    if kind == "focus":
        step = parse_mpk_step(body.get("step"))
        mpk["last_action"] = mpk_apply_focus_step(sim, step)
        return mpk_view(sim)
    # cc
    cc = body.get("cc")
    value = body.get("value")
    for name, v in (("cc", cc), ("value", value)):
        if isinstance(v, bool) or not isinstance(v, int) or not (0 <= v <= 127):
            raise ApiError(400, f"{name} must be between 0 and 127")
    devices = mpk_devices(sim)
    ccs = devices[0]["ccs"] if devices else list(GEN1_CCS)
    if cc not in ccs:
        raise ApiError(400, "CC is not mapped to an MPK knob")
    index = ccs.index(cc)
    mpk["knob_values"][index] = value
    action = mpk["knob_actions"][index]
    if action in ("presets", "focusDeck"):
        rel = mpk["rel"][index]
        if rel["last"] is None:
            rel["last"] = value
            steps = 0
        else:
            rel["accum"] += value - rel["last"]
            rel["last"] = value
            # Rust integer division truncates toward zero.
            steps = int(rel["accum"] / 4)
            rel["accum"] -= steps * 4
        steps = max(-8, min(8, steps))
        if steps != 0:
            if action == "presets":
                mpk["last_action"] = mpk_apply_preset_step(sim, steps)
            else:
                mpk["last_action"] = mpk_apply_focus_step(sim, steps)
    elif action.startswith("rack"):
        try:
            n = int(action[4:]) - 1
        except ValueError:
            n = -1
        chain = focused_chain(sim)
        synth = synth_of(chain)
        if synth is not None and 0 <= n < len(synth.get("controllers", [])):
            ctrl = synth["controllers"][n]
            v = mpk_rack_value(value, float(ctrl.get("min", 0)), float(ctrl.get("max", 127)), bool(ctrl.get("toggle")))
            if v.is_integer():
                v = int(v)
            ctrl["value"] = v
            touch(sim)
            mpk["last_action"] = f"{ctrl.get('name') or ctrl.get('symbol')} {format_value(float(v))}"
    elif action == "level":
        chain = focused_chain(sim)
        if chain is not None:
            level = value / 127.0
            chain.setdefault("mixer", make_mixer())["level"] = level
            touch(sim)
            mpk["last_action"] = f"level {level:.2f}"
    elif action == "balance":
        chain = focused_chain(sim)
        if chain is not None:
            balance = (value / 127.0) * 2.0 - 1.0
            chain.setdefault("mixer", make_mixer())["balance"] = balance
            touch(sim)
            mpk["last_action"] = f"balance {balance:.2f}"
    return mpk_view(sim)


# ---------------------------------------------------------------------------
# Sequencer

def scene_lane(sim: dict, phrase: int, chan: int) -> dict:
    scenes = sim["seq"]["scenes"]
    if phrase < 0 or phrase >= len(scenes):
        raise ApiError(400, f"phrase {phrase} out of range (0..{len(scenes)})")
    lanes = scenes[phrase]["lanes"]
    if chan not in lanes:
        lanes[chan] = new_lane(sim)
    return lanes[chan]


def seq_transport_clock(sim: dict) -> dict | None:
    started = sim["seq"].get("transport_started_at")
    if started is None:
        return None
    tempo = float(sim["seq"].get("tempo", 120.0) or 120.0)
    if not math.isfinite(tempo) or tempo <= 0:
        tempo = 120.0
    elapsed = max(0.0, time.time() - float(started))
    step_secs = 60.0 / tempo / float(STEPS_PER_BEAT)
    return {"elapsed": elapsed, "step_secs": step_secs, "step_float": elapsed / step_secs}


def seq_state_view(sim: dict, phrase: int) -> dict:
    scenes = sim["seq"]["scenes"]
    count = len(scenes)
    if phrase < 0 or phrase >= count:
        raise ApiError(400, f"scene index {phrase} out of range (0..{count})")
    channels = live_deck_channels(sim)
    playing_sequences = 0
    for scene in scenes:
        for chan in channels:
            lane = scene["lanes"].get(chan)
            if lane and lane.get("play_state", 0) != 0:
                playing_sequences += 1
    clock = seq_transport_clock(sim)
    decks = []
    for chan in channels:
        lane = scene_lane(sim, phrase, chan)
        steps = int(lane.get("steps", DEFAULT_STEPS))
        notes = sorted(
            [deep(n) for n in lane.get("notes", [])],
            key=lambda n: (n.get("step", 0), n.get("offset", 0.0), n.get("note", 0)),
        )
        play_state = int(lane.get("play_state", 0))
        play_position = 0.0
        if play_state != 0 and clock is not None and steps > 0:
            play_position = clock["step_float"] % steps
        decks.append(
            {
                "chan": chan,
                "scene": 0,
                "phrase": phrase,
                "sequence": chan,
                "track": 0,
                "pattern": lane.get("pattern"),
                "beats": steps // STEPS_PER_BEAT,
                "steps": steps,
                "steps_per_beat": STEPS_PER_BEAT,
                "clocks_per_step": CLOCKS_PER_STEP,
                "play_state": play_state,
                "play_step": int(play_position),
                "notes": notes,
            }
        )
    playing = any(d["play_state"] != 0 for d in decks)
    step = next((d["play_step"] for d in decks if d["play_state"] != 0), 0)
    return {
        "ok": True,
        "rev": next_seq_rev(),
        "scene": 0,
        "phrase": phrase,
        "tempo": float(sim["seq"]["tempo"]),
        "bpb": int(sim["seq"]["bpb"]),
        "beat": int(sim["seq"]["beat"]),
        "playing": playing,
        "playing_sequences": playing_sequences,
        "step": step,
        "decks": decks,
    }


def seq_playhead_view(sim: dict, phrase: int) -> dict:
    if phrase < 0 or phrase >= len(sim["seq"]["scenes"]):
        raise ApiError(400, f"phrase {phrase} does not exist")
    view = seq_state_view(sim, phrase)
    channels = live_deck_channels(sim)
    clock = seq_transport_clock(sim) if view["playing"] else None
    decks = []
    for chan, d in zip(channels, view["decks"]):
        steps = max(1, int(d.get("steps", DEFAULT_STEPS) or DEFAULT_STEPS))
        pos = (
            float(clock["step_float"]) % steps
            if clock is not None and int(d["play_state"]) != 0
            else 0.0
        )
        decks.append(
            {
                "chan": chan,
                "play_state": d["play_state"],
                "play_step": int(pos),
                "position": pos,
            }
        )
    root = next((d for d in decks if int(d["play_state"]) != 0), None)
    root_pos = float(root["position"]) if root else 0.0
    return {
        "ok": True,
        "rev": next_seq_rev(),
        "beat": view["beat"],
        "playing": view["playing"],
        "playing_sequences": view["playing_sequences"],
        "step": int(root["play_step"]) if root else 0,
        "position": root_pos,
        "tempo": float(sim["seq"]["tempo"]),
        "bpb": int(sim["seq"].get("bpb", 4)),
        "steps_per_beat": STEPS_PER_BEAT,
        "decks": decks,
    }


def scenes_view(sim: dict) -> list[dict]:
    channels = live_deck_channels(sim)
    out = []
    for index, scene in enumerate(sim["seq"]["scenes"]):
        playing = any(
            scene["lanes"].get(chan, {}).get("play_state", 0) != 0 for chan in channels
        )
        out.append({"index": index, "name": scene["name"], "playing": playing})
    return out


def seq_scenes_reply(sim: dict) -> dict:
    active = int(sim["seq"]["active"])
    if active >= len(sim["seq"]["scenes"]):
        active = 0
    return {"ok": True, "scenes": scenes_view(sim), "active": active}


def stop_all_playback(sim: dict) -> None:
    for scene in sim["seq"]["scenes"]:
        for lane in scene["lanes"].values():
            lane["play_state"] = 0
    sim["seq"]["transport_started_at"] = None


def play_scene(sim: dict, index: int) -> dict:
    scenes = sim["seq"]["scenes"]
    if index < 0 or index >= len(scenes):
        raise ApiError(400, f"scene index {index} out of range (0..{len(scenes)})")
    channels = live_deck_channels(sim)
    stop_all_playback(sim)
    for chan in channels:
        lane = scene_lane(sim, index, chan)
        lane["play_state"] = 1
    sim["seq"]["transport_started_at"] = time.time()
    sim["seq"]["active"] = index
    touch(sim)
    return seq_state_view(sim, index)


def stop_playback(sim: dict) -> dict:
    stop_all_playback(sim)
    touch(sim)
    active = int(sim["seq"]["active"])
    if active >= len(sim["seq"]["scenes"]):
        active = 0
    return seq_state_view(sim, active)


def seq_transport(sim: dict, action: str) -> dict:
    if action not in ("start", "stop", "toggle"):
        raise ApiError(400, f"unknown action '{action}' (expected start|stop|toggle)")
    if action == "toggle":
        channels = live_deck_channels(sim)
        any_playing = any(
            scene_lane(sim, 0, chan).get("play_state", 0) != 0 for chan in channels
        )
        action = "stop" if any_playing else "start"
    if action == "start":
        channels = live_deck_channels(sim)
        stop_all_playback(sim)
        for chan in channels:
            lane = scene_lane(sim, 0, chan)
            lane["play_state"] = 1
        sim["seq"]["transport_started_at"] = time.time()
        sim["seq"]["playing"] = True
    else:
        stop_all_playback(sim)
        sim["seq"]["playing"] = False
    touch(sim)
    return seq_state_view(sim, 0)


def validate_scene_name(raw) -> str:
    if not isinstance(raw, str):
        raise ApiError(400, "name must be a string")
    name = raw.strip()
    if not name or len(name) > 64:
        raise ApiError(400, "name must be 1..64 characters")
    return name


def scene_name_for_add(sim: dict, body: dict) -> str:
    if "name" in body and body["name"] is not None:
        return validate_scene_name(body["name"])
    return f"Scene {len(sim['seq']['scenes']) + 1}"


def scene_add(sim: dict, body: dict) -> dict:
    scenes = sim["seq"]["scenes"]
    if len(scenes) >= MAX_SCENES:
        raise ApiError(400, f"scene limit reached (max {MAX_SCENES} scenes)")
    name = scene_name_for_add(sim, body)
    index = len(scenes)
    lanes = {chan: new_lane(sim) for chan in range(16)}
    scenes.append({"name": name, "lanes": lanes})
    touch(sim)
    reply = seq_scenes_reply(sim)
    reply["scene"] = index
    return reply


def scene_duplicate(sim: dict, body: dict) -> dict:
    scenes = sim["seq"]["scenes"]
    source = body.get("index")
    if isinstance(source, bool) or not isinstance(source, int) or not (0 <= source < len(scenes)):
        raise ApiError(400, f"scene index {source} out of range (0..{len(scenes)})")
    if len(scenes) >= MAX_SCENES:
        raise ApiError(400, f"scene limit reached (max {MAX_SCENES} scenes)")
    if "name" in body and body["name"] is not None:
        name = validate_scene_name(body["name"])
    else:
        name = f"{scenes[source]['name']} copy"[:64]
    copied_lanes = {}
    for chan in range(16):
        src = scenes[source]["lanes"].get(chan) or new_lane(sim)
        copied = deep(src)
        copied["pattern"] = new_lane(sim)["pattern"]
        copied["notes"] = deep(src.get("notes", []))
        copied["undo"] = deep(src.get("undo", []))
        copied["redo"] = deep(src.get("redo", []))
        copied["play_state"] = 0
        copied_lanes[chan] = copied
    new_index = source
    scenes.insert(new_index, {"name": name, "lanes": copied_lanes})
    active = int(sim["seq"]["active"])
    if active >= new_index:
        active = min(len(scenes) - 1, active + 1)
    sim["seq"]["active"] = active
    touch(sim)
    reply = seq_scenes_reply(sim)
    reply["scene"] = new_index
    return reply


def scene_remove(sim: dict, body: dict) -> dict:
    scenes = sim["seq"]["scenes"]
    index = body.get("index")
    if isinstance(index, bool) or not isinstance(index, int):
        raise ApiError(400, "index must be an integer 0..255")
    if index == 0:
        raise ApiError(400, "scene 0 cannot be removed")
    if index < 0 or index >= len(scenes):
        raise ApiError(400, f"scene index {index} out of range (0..{len(scenes)})")
    for lane in scenes[index]["lanes"].values():
        lane["play_state"] = 0
    scenes.pop(index)
    active = int(sim["seq"]["active"])
    if active == index:
        active = 0
    elif active > index:
        active = active - 1
    active = max(0, min(len(scenes) - 1, active))
    sim["seq"]["active"] = active
    touch(sim)
    return seq_scenes_reply(sim)


def scene_rename(sim: dict, body: dict) -> dict:
    scenes = sim["seq"]["scenes"]
    index = body.get("index")
    if isinstance(index, bool) or not isinstance(index, int) or not (0 <= index < len(scenes)):
        raise ApiError(400, f"scene index {index} out of range (0..{len(scenes)})")
    name = validate_scene_name(body.get("name"))
    scenes[index]["name"] = name
    touch(sim)
    return seq_scenes_reply(sim)


def seq_note(sim: dict, body: dict) -> dict:
    phrase = body.get("phrase", 0)
    if isinstance(phrase, bool) or not isinstance(phrase, int) or not (0 <= phrase < len(sim["seq"]["scenes"])):
        raise ApiError(400, f"phrase {phrase} out of range (0..{len(sim['seq']['scenes'])})")
    chan = body.get("chan")
    step = body.get("step")
    note = body.get("note")
    for name, v in (("chan", chan), ("step", step), ("note", note)):
        if isinstance(v, bool) or not isinstance(v, int):
            raise ApiError(400, f"{name} must be an integer")
    if not (0 <= chan <= 15):
        raise ApiError(400, f"chan {chan} out of range 0..15")
    if not (0 <= note <= 127):
        raise ApiError(400, f"note {note} out of range 0..127")
    velocity = body.get("velocity", 100)
    if velocity is None:
        velocity = 100
    if isinstance(velocity, bool) or not isinstance(velocity, int) or not (0 <= velocity <= 127):
        raise ApiError(400, f"velocity {velocity} out of range 0..127")
    duration = body.get("duration", 1.0)
    if duration is None:
        duration = 1.0
    if isinstance(duration, bool) or not isinstance(duration, (int, float)):
        raise ApiError(400, "duration must be a number")
    duration = float(duration)
    if not math.isfinite(duration) or not (0 < duration <= 1024):
        raise ApiError(400, f"duration {duration} out of range (0, 1024]")
    offset = body.get("offset", 0.0)
    if offset is None:
        offset = 0.0
    if isinstance(offset, bool) or not isinstance(offset, (int, float)):
        raise ApiError(400, "offset must be a number")
    offset = float(offset)
    if not math.isfinite(offset) or not (0 <= offset < 1):
        raise ApiError(400, f"offset {offset} out of range [0, 1)")
    remove = body.get("remove", False) is True
    lane = scene_lane(sim, phrase, chan)
    steps = int(lane.get("steps", DEFAULT_STEPS))
    if not remove and step >= steps:
        raise ApiError(
            400, f"step {step} out of range: pattern {lane.get('pattern')} has {steps} steps"
        )
    if step < 0:
        raise ApiError(400, f"step {step} out of range")
    # Undo snapshot before the mutation.
    lane.setdefault("undo", []).append(deep(lane.get("notes", [])))
    lane["redo"] = []
    if remove:
        lane["notes"] = [
            n for n in lane.get("notes", []) if not (n.get("step") == step and n.get("note") == note)
        ]
    else:
        lane["notes"] = [
            n for n in lane.get("notes", []) if not (n.get("step") == step and n.get("note") == note)
        ]
        lane["notes"].append(
            {
                "step": step,
                "note": note,
                "velocity": velocity,
                "duration": duration,
                "offset": offset,
            }
        )
    touch(sim)
    return seq_state_view(sim, phrase)


def seq_notes(sim: dict, body: dict) -> dict:
    phrase = body.get("phrase", 0)
    if isinstance(phrase, bool) or not isinstance(phrase, int) or not (0 <= phrase < len(sim["seq"]["scenes"])):
        raise ApiError(400, f"phrase {phrase} out of range (0..{len(sim['seq']['scenes'])})")
    chan = body.get("chan")
    if isinstance(chan, bool) or not isinstance(chan, int) or not (0 <= chan <= 15):
        raise ApiError(400, f"chan {chan} out of range 0..15")
    edits = body.get("notes", [])
    if not isinstance(edits, list):
        raise ApiError(400, "notes must be an array")
    if len(edits) > 1024:
        raise ApiError(400, "notes batch too large (max 1024)")
    lane = scene_lane(sim, phrase, chan)
    steps = int(lane.get("steps", DEFAULT_STEPS))
    prepared = []
    for edit in edits:
        if not isinstance(edit, dict):
            raise ApiError(400, "each note edit must be an object")
        step = edit.get("step")
        note = edit.get("note")
        for name, v in (("step", step), ("note", note)):
            if isinstance(v, bool) or not isinstance(v, int):
                raise ApiError(400, f"{name} must be an integer")
        if not (0 <= note <= 127):
            raise ApiError(400, f"note {note} out of range 0..127")
        if step < 0:
            raise ApiError(400, f"step {step} out of range")
        velocity = edit.get("velocity", 100)
        if velocity is None:
            velocity = 100
        if isinstance(velocity, bool) or not isinstance(velocity, int) or not (0 <= velocity <= 127):
            raise ApiError(400, f"velocity {velocity} out of range 0..127")
        duration = edit.get("duration", 1.0)
        if duration is None:
            duration = 1.0
        if isinstance(duration, bool) or not isinstance(duration, (int, float)):
            raise ApiError(400, "duration must be a number")
        duration = float(duration)
        if not math.isfinite(duration) or not (0 < duration <= 1024):
            raise ApiError(400, f"duration {duration} out of range (0, 1024]")
        offset = edit.get("offset", 0.0)
        if offset is None:
            offset = 0.0
        if isinstance(offset, bool) or not isinstance(offset, (int, float)):
            raise ApiError(400, "offset must be a number")
        offset = float(offset)
        if not math.isfinite(offset) or not (0 <= offset < 1):
            raise ApiError(400, f"offset {offset} out of range [0, 1)")
        remove = edit.get("remove", False) is True
        if not remove and step >= steps:
            raise ApiError(
                400, f"step {step} out of range: pattern {lane.get('pattern')} has {steps} steps"
            )
        prepared.append((step, note, velocity, duration, offset, remove))
    if not prepared:
        return seq_state_view(sim, phrase)
    lane.setdefault("undo", []).append(deep(lane.get("notes", [])))
    lane["redo"] = []
    notes = lane.get("notes", [])
    for step, note, velocity, duration, offset, remove in prepared:
        notes = [n for n in notes if not (n.get("step") == step and n.get("note") == note)]
        if not remove:
            notes.append(
                {
                    "step": step,
                    "note": note,
                    "velocity": velocity,
                    "duration": duration,
                    "offset": offset,
                }
            )
    lane["notes"] = notes
    touch(sim)
    return seq_state_view(sim, phrase)


def seq_clear(sim: dict, body: dict) -> dict:
    phrase = body.get("phrase", 0)
    if isinstance(phrase, bool) or not isinstance(phrase, int) or not (0 <= phrase < len(sim["seq"]["scenes"])):
        raise ApiError(400, f"phrase {phrase} out of range (0..{len(sim['seq']['scenes'])})")
    if "chan" in body and body["chan"] is not None:
        chan = body["chan"]
        if isinstance(chan, bool) or not isinstance(chan, int) or not (0 <= chan <= 15):
            raise ApiError(400, f"chan {chan} out of range 0..15")
        channels = [chan]
    else:
        channels = live_deck_channels(sim)
    for chan in channels:
        lane = scene_lane(sim, phrase, chan)
        if lane.get("notes"):
            lane.setdefault("undo", []).append(deep(lane["notes"]))
            lane["redo"] = []
            lane["notes"] = []
    touch(sim)
    return seq_state_view(sim, phrase)


def seq_length(sim: dict, body: dict) -> dict:
    phrase = body.get("phrase", 0)
    if isinstance(phrase, bool) or not isinstance(phrase, int) or not (0 <= phrase < len(sim["seq"]["scenes"])):
        raise ApiError(400, f"phrase {phrase} out of range (0..{len(sim['seq']['scenes'])})")
    chan = body.get("chan")
    steps = body.get("steps")
    if isinstance(chan, bool) or not isinstance(chan, int) or not (0 <= chan <= 15):
        raise ApiError(400, f"chan {chan} out of range 0..15")
    if isinstance(steps, bool) or not isinstance(steps, int) or not (1 <= steps <= 4096):
        raise ApiError(400, f"steps {steps} out of range 1..4096")
    if steps % STEPS_PER_BEAT != 0:
        raise ApiError(400, f"steps {steps} must be a multiple of steps_per_beat {STEPS_PER_BEAT}")
    lane = scene_lane(sim, phrase, chan)
    lane["steps"] = steps
    lane["notes"] = [n for n in lane.get("notes", []) if n.get("step", 0) < steps]
    lane["undo"] = []
    lane["redo"] = []
    touch(sim)
    return seq_state_view(sim, phrase)


def seq_undo_redo(sim: dict, body: dict, redo: bool) -> dict:
    phrase = body.get("phrase")
    chan = body.get("chan")
    if isinstance(phrase, bool) or not isinstance(phrase, int) or not (0 <= phrase < len(sim["seq"]["scenes"])):
        raise ApiError(400, f"phrase {phrase} out of range (0..{len(sim['seq']['scenes'])})")
    if isinstance(chan, bool) or not isinstance(chan, int) or not (0 <= chan <= 15):
        raise ApiError(400, f"chan {chan} out of range 0..15")
    lane = scene_lane(sim, phrase, chan)
    stack = lane.setdefault("redo" if redo else "undo", [])
    other = lane.setdefault("undo" if redo else "redo", [])
    if not stack:
        changed = False
    else:
        other.append(deep(lane.get("notes", [])))
        lane["notes"] = deep(stack.pop())
        changed = True
    touch(sim)
    return {"ok": True, "changed": changed, "view": seq_state_view(sim, phrase)}


def seq_tempo(sim: dict, body: dict) -> dict:
    bpm = body.get("bpm")
    if isinstance(bpm, bool) or not isinstance(bpm, (int, float)):
        raise ApiError(400, "bpm must be a number")
    bpm = float(bpm)
    if not math.isfinite(bpm) or not (10.0 <= bpm < 500.0):
        raise ApiError(400, f"bpm {bpm} out of range (10 <= bpm < 500)")
    sim["seq"]["tempo"] = bpm
    touch(sim)
    return seq_state_view(sim, 0)


def seq_timing(sim: dict) -> dict:
    timing = sim["seq"]["timing"]
    return {
        "ok": True,
        "metronomeMode": int(timing["metronomeMode"]),
        "metronomeVolume": float(timing["metronomeVolume"]),
        "swingAmount": float(timing["swingAmount"]),
        "swingDiv": int(timing["swingDiv"]),
        "quantize": int(timing["quantize"]),
    }


def seq_set_timing(sim: dict, body: dict) -> dict:
    timing = sim["seq"]["timing"]
    if "metronomeMode" in body and body["metronomeMode"] is not None:
        v = body["metronomeMode"]
        if isinstance(v, bool) or not isinstance(v, int) or not (0 <= v <= 5):
            raise ApiError(400, f"metronomeMode {v} out of range 0..5")
        timing["metronomeMode"] = v
    if "metronomeVolume" in body and body["metronomeVolume"] is not None:
        v = body["metronomeVolume"]
        if isinstance(v, bool) or not isinstance(v, (int, float)) or not math.isfinite(float(v)) or not (0 <= float(v) <= 1):
            raise ApiError(400, f"metronomeVolume {v} out of range 0..1")
        timing["metronomeVolume"] = float(v)
    if "swingAmount" in body and body["swingAmount"] is not None:
        v = body["swingAmount"]
        if isinstance(v, bool) or not isinstance(v, (int, float)) or not math.isfinite(float(v)) or not (0 <= float(v) <= 1):
            raise ApiError(400, f"swingAmount {v} out of range 0..1")
        timing["swingAmount"] = float(v)
    if "swingDiv" in body and body["swingDiv"] is not None:
        v = body["swingDiv"]
        if isinstance(v, bool) or not isinstance(v, int) or not (1 <= v <= STEPS_PER_BEAT):
            raise ApiError(400, f"swingDiv {v} out of range 1..={STEPS_PER_BEAT}")
        timing["swingDiv"] = v
    if "quantize" in body and body["quantize"] is not None:
        v = body["quantize"]
        if isinstance(v, bool) or not isinstance(v, int) or not (0 <= v <= 16):
            raise ApiError(400, f"quantize {v} out of range 0..16")
        timing["quantize"] = v
    touch(sim)
    return seq_timing(sim)


def quantize_note(
    raw_start: float, raw_end: float, quantize: float, lane_steps: int
) -> tuple[int, float, float]:
    """Mirror seq_record.rs: snap start/end to the grid, wrap start into step+offset."""
    lane = max(1, int(lane_steps))
    grid = min(float(quantize), float(lane)) if math.isfinite(quantize) and quantize > 0 else min(1.0, float(lane))
    start = raw_start if math.isfinite(raw_start) and raw_start > 0 else 0.0
    end = raw_end if math.isfinite(raw_end) and raw_end > start else start
    start_units = int(start / grid + 0.5)
    end_units = int(end / grid + 0.5)
    if end_units <= start_units:
        end_units = start_units + 1
    wrapped = (start_units * grid) % lane
    step = int(math.floor(wrapped))
    offset = wrapped - step
    if offset < 1e-4:
        offset = 0.0
    elif offset > 0.9999:
        step = (step + 1) % lane
        offset = 0.0
    unit = min(grid, float(lane))
    span = max(min((end_units - start_units) * grid, float(lane)), unit)
    return step, round(offset, 6), round(float(span), 6)


def record_step_secs(sim: dict) -> float:
    tempo = float(sim["seq"].get("tempo", 120.0) or 120.0)
    if not math.isfinite(tempo) or tempo <= 0:
        tempo = 120.0
    return 60.0 / tempo / float(STEPS_PER_BEAT)


def record_count_in_secs(sim: dict, rec: dict) -> float:
    bpb = int(sim["seq"].get("bpb", 4) or 4)
    tempo = float(sim["seq"].get("tempo", 120.0) or 120.0)
    if not math.isfinite(tempo) or tempo <= 0:
        tempo = 120.0
    return float(rec.get("countIn", 0)) * float(max(1, bpb)) * 60.0 / tempo


def record_accepts_chan(sim: dict, rec: dict, chan: int) -> bool:
    if chan not in live_deck_channels(sim):
        return False
    only = rec.get("chan")
    return only is None or int(only) == int(chan)


def record_elapsed(sim: dict, rec: dict, now: float | None = None) -> float:
    if rec.get("recording") and rec.get("started_at") is not None:
        return max(0.0, (now if now is not None else time.time()) - float(rec["started_at"]))
    return max(0.0, float(rec.get("elapsed_secs", 0.0) or 0.0))


def record_complete_note(sim: dict, rec: dict, chan: int, note: int, held: dict, elapsed: float) -> None:
    phrase = int(rec["phrase"])
    lane = scene_lane(sim, phrase, chan)
    steps = int(lane.get("steps", DEFAULT_STEPS) or DEFAULT_STEPS)
    step_secs = record_step_secs(sim)
    start = float(held.get("started", 0.0))
    step, offset, duration = quantize_note(
        start / step_secs, max(elapsed, start) / step_secs, float(rec["quantize"]), steps
    )
    rec.setdefault("notes", []).append(
        {
            "chan": int(chan),
            "step": int(step),
            "note": int(note),
            "velocity": int(max(1, min(127, int(held.get("velocity", 100))))),
            "duration": float(duration),
            "offset": float(offset),
        }
    )
    rec["recorded"] = len(rec["notes"])


def record_finish_held(sim: dict, rec: dict, elapsed: float, chan: int | None = None) -> None:
    held = rec.setdefault("held", {})
    keys = [key for key in held if chan is None or key[0] == chan]
    for key in keys:
        h = held.pop(key)
        record_complete_note(sim, rec, key[0], key[1], h, elapsed)


def record_preview_notes(sim: dict, rec: dict) -> list[dict]:
    if not rec.get("recording"):
        return []
    elapsed = record_elapsed(sim, rec)
    notes = [deep(n) for n in rec.get("notes", [])]
    phrase = int(rec["phrase"])
    step_secs = record_step_secs(sim)
    for (chan, note), held in rec.get("held", {}).items():
        if not record_accepts_chan(sim, rec, chan):
            continue
        lane = scene_lane(sim, phrase, chan)
        steps = int(lane.get("steps", DEFAULT_STEPS) or DEFAULT_STEPS)
        start = float(held.get("started", 0.0))
        step, offset, duration = quantize_note(
            start / step_secs,
            max(elapsed, start) / step_secs,
            float(rec["quantize"]),
            steps,
        )
        notes.append(
            {
                "chan": int(chan),
                "step": int(step),
                "note": int(note),
                "velocity": int(max(1, min(127, int(held.get("velocity", 100))))),
                "duration": float(duration),
                "offset": float(offset),
            }
        )
    by_key = {}
    for note in notes:
        by_key[(int(note["chan"]), int(note["step"]), int(note["note"]))] = note
    return [by_key[k] for k in sorted(by_key)]


def record_status(sim: dict) -> dict:
    rec = sim["seq"]["record"]
    elapsed = record_elapsed(sim, rec)
    return {
        "ok": True,
        "recording": bool(rec["recording"]),
        "phrase": int(rec["phrase"]),
        "chan": rec["chan"],
        "countIn": int(rec["countIn"]),
        "quantize": float(rec["quantize"]),
        "replace": bool(rec["replace"]),
        "recorded": int(rec["recorded"]),
        "elapsedSecs": float(elapsed),
        "notes": record_preview_notes(sim, rec),
    }


def record_ws_midi(sim: dict, raw: bytes, now: float) -> None:
    """Capture channel MIDI sent from a browser keyboard into an active take."""
    rec = sim["seq"]["record"]
    if not rec.get("recording") or rec.get("clientCapture"):
        return
    elapsed = record_elapsed(sim, rec, now)
    if elapsed < record_count_in_secs(sim, rec):
        return
    i = 0
    while i < len(raw):
        status = raw[i]
        if status >= 0xF8:
            i += 1
            continue
        if status < 0x80 or status >= 0xF0:
            break
        kind = status & 0xF0
        chan = status & 0x0F
        length = 2 if kind in (0xC0, 0xD0) else 3
        if i + length > len(raw):
            break
        if kind == 0x90:
            note = raw[i + 1] & 0x7F
            velocity = raw[i + 2] & 0x7F
            if velocity == 0:
                if record_accepts_chan(sim, rec, chan):
                    held = rec.setdefault("held", {}).pop((chan, note), None)
                    if held is not None:
                        record_complete_note(sim, rec, chan, note, held, elapsed)
            elif record_accepts_chan(sim, rec, chan):
                rec.setdefault("held", {})[(chan, note)] = {
                    "started": elapsed,
                    "velocity": velocity,
                }
        elif kind == 0x80:
            note = raw[i + 1] & 0x7F
            if record_accepts_chan(sim, rec, chan):
                held = rec.setdefault("held", {}).pop((chan, note), None)
                if held is not None:
                    record_complete_note(sim, rec, chan, note, held, elapsed)
        elif kind == 0xB0 and (raw[i + 1] & 0x7F) in (120, 123):
            record_finish_held(sim, rec, elapsed, chan)
        i += length
    notify_events()


def record_ws_release_all(sim: dict, now: float) -> None:
    rec = sim["seq"]["record"]
    if not rec.get("recording"):
        return
    record_finish_held(sim, rec, record_elapsed(sim, rec, now))
    notify_events()


def parse_client_notes_sim(raw, default_chan: int | None = None) -> list[dict]:
    if raw is None:
        return []
    if not isinstance(raw, list):
        raise ApiError(400, "notes must be an array")
    if len(raw) > 4096:
        raise ApiError(400, "client notes batch too large (max 4096)")
    out = []
    for entry in raw:
        if not isinstance(entry, dict):
            raise ApiError(400, "each note must be an object")
        chan = entry.get("chan", default_chan)
        step = entry.get("step")
        note = entry.get("note")
        if not isinstance(chan, int) or isinstance(chan, bool) or not (0 <= chan <= 15):
            raise ApiError(400, "note chan out of range 0..15")
        if not isinstance(step, int) or isinstance(step, bool) or not (0 <= step <= 4095):
            raise ApiError(400, "note step out of range 0..4095")
        if not isinstance(note, int) or isinstance(note, bool) or not (0 <= note <= 127):
            raise ApiError(400, "note pitch out of range 0..127")
        velocity = entry.get("velocity", 100)
        if isinstance(velocity, bool) or not isinstance(velocity, (int, float)) or not math.isfinite(velocity):
            raise ApiError(400, "note velocity out of range 0..127")
        velocity = max(1, min(127, int(velocity)))
        duration = entry.get("duration")
        if isinstance(duration, bool) or not isinstance(duration, (int, float)):
            raise ApiError(400, "note duration must be a number")
        duration = float(duration)
        if not math.isfinite(duration) or not (0 < duration <= 1024):
            raise ApiError(400, f"note duration {duration} out of range (0, 1024]")
        offset = entry.get("offset", 0.0)
        if offset is None:
            offset = 0.0
        if isinstance(offset, bool) or not isinstance(offset, (int, float)):
            raise ApiError(400, "note offset must be a number")
        offset = float(offset)
        if not math.isfinite(offset) or not (0 <= offset < 1):
            raise ApiError(400, f"note offset {offset} out of range [0, 1)")
        out.append(
            {
                "chan": int(chan),
                "step": int(step),
                "note": int(note),
                "velocity": velocity,
                "duration": duration,
                "offset": offset,
            }
        )
    return out


def seq_record(sim: dict, body: dict) -> dict:
    action = body.get("action")
    rec = sim["seq"]["record"]
    if action == "start":
        if rec["recording"]:
            raise ApiError(400, "recording is already in progress")
        if not live_deck_channels(sim):
            raise ApiError(400, "no live decks to record into")
        phrase = body.get("phrase", 0)
        if isinstance(phrase, bool) or not isinstance(phrase, int) or not (0 <= phrase < len(sim["seq"]["scenes"])):
            raise ApiError(400, f"phrase {phrase} out of range (0..{len(sim['seq']['scenes'])})")
        chan = body.get("chan")
        if chan is not None and (isinstance(chan, bool) or not isinstance(chan, int) or not (0 <= chan <= 15)):
            raise ApiError(400, "chan must be 0..15")
        count_in = body.get("countIn", 0)
        if isinstance(count_in, bool) or not isinstance(count_in, int) or not (0 <= count_in <= 4):
            raise ApiError(400, "countIn must be 0..4")
        quantize = body.get("quantize", 1)
        if quantize is None:
            quantize = 1
        if (
            isinstance(quantize, bool)
            or not isinstance(quantize, (int, float))
            or not math.isfinite(float(quantize))
            or not any(abs(float(quantize) - v) < 1e-9 for v in (0.25, 0.5, 1, 2, 3, 4, 6, 8, 16))
        ):
            raise ApiError(400, "quantize must be one of 0.25,0.5,1,2,3,4,6,8,16")
        quantize = float(quantize)
        replace = body.get("replace", False) is True
        client_capture = body.get("clientCapture", False) is True
        play_scene(sim, phrase)
        rec.update(
            {
                "recording": True,
                "phrase": phrase,
                "chan": chan,
                "countIn": count_in,
                "quantize": quantize,
                "replace": replace,
                "recorded": 0,
                "elapsed_secs": 0.0,
                "started_at": time.time(),
                "clientCapture": client_capture,
                "held": {},
                "notes": [],
            }
        )
        touch(sim)
        return record_status(sim)
    if action == "stop":
        if not rec["recording"]:
            status = record_status(sim)
            status.update({"recorded": 0, "channels": [], "view": None})
            return status
        now = time.time()
        elapsed = record_elapsed(sim, rec, now)
        record_finish_held(sim, rec, elapsed)
        phrase = int(rec["phrase"])
        client_notes = parse_client_notes_sim(body.get("notes"))
        for note in client_notes:
            if rec.get("chan") is not None and int(note["chan"]) != int(rec["chan"]):
                continue
            if int(note["chan"]) not in live_deck_channels(sim):
                continue
            lane = scene_lane(sim, phrase, int(note["chan"]))
            steps = max(1, int(lane.get("steps", DEFAULT_STEPS) or DEFAULT_STEPS))
            note["step"] = int(note["step"]) % steps
            note["duration"] = float(max(0.001, min(float(steps), float(note["duration"]))))
            note["offset"] = float(max(0.0, min(0.999, float(note.get("offset", 0.0)))))
            rec.setdefault("notes", []).append(note)
        by_key = {}
        for note in rec.get("notes", []):
            by_key[(int(note["chan"]), int(note["step"]), int(note["note"]))] = deep(note)
        notes = [by_key[k] for k in sorted(by_key)]
        channels = sorted({int(n["chan"]) for n in notes})
        if notes:
            for chan in channels:
                lane = scene_lane(sim, phrase, chan)
                lane.setdefault("undo", []).append(deep(lane.get("notes", [])))
                lane["redo"] = []
                existing = [] if rec["replace"] else [deep(n) for n in lane.get("notes", [])]
                for note in [n for n in notes if int(n["chan"]) == chan]:
                    existing = [
                        n
                        for n in existing
                        if not (n.get("step") == note["step"] and n.get("note") == note["note"])
                    ]
                    existing.append(
                        {
                            "step": int(note["step"]),
                            "note": int(note["note"]),
                            "velocity": int(note["velocity"]),
                            "duration": float(note["duration"]),
                            "offset": float(note.get("offset", 0.0)),
                        }
                    )
                existing.sort(
                    key=lambda n: (n.get("step", 0), n.get("offset", 0.0), n.get("note", 0))
                )
                lane["notes"] = existing
            touch(sim)
        rec["recording"] = False
        rec["recorded"] = len(notes)
        rec["elapsed_secs"] = elapsed
        rec["started_at"] = None
        rec["held"] = {}
        rec["notes"] = []
        rec["clientCapture"] = False
        status = record_status(sim)
        status.update(
            {
                "recorded": len(notes),
                "phrase": phrase,
                "channels": channels,
                "view": seq_state_view(sim, phrase),
            }
        )
        return status
    if action == "cancel":
        rec["recording"] = False
        rec["recorded"] = 0
        rec["elapsed_secs"] = 0.0
        rec["started_at"] = None
        rec["clientCapture"] = False
        rec["held"] = {}
        rec["notes"] = []
        touch(sim)
        return record_status(sim)
    raise ApiError(400, f"unknown action '{action}'")

def arrangement_view(sim: dict) -> dict:
    arr = sim["seq"]["arrangement"]
    return {
        "ok": True,
        "items": deep(arr["items"]),
        "loop": bool(arr["loop"]),
        "playing": bool(arr["playing"]),
        "currentIndex": arr["current_index"],
        "currentRepeat": int(arr["current_repeat"]),
    }


def seq_arrangement_save(sim: dict, body: dict) -> dict:
    if "items" not in body or not isinstance(body["items"], list):
        raise ApiError(400, "items must be an array")
    items = body["items"]
    if len(items) > MAX_ARRANGEMENT_ITEMS:
        raise ApiError(400, f"arrangement supports at most {MAX_ARRANGEMENT_ITEMS} items")
    count = len(sim["seq"]["scenes"])
    out = []
    for index, item in enumerate(items):
        if not isinstance(item, dict):
            raise ApiError(400, f"arrangement item {index} must be an object")
        phrase = item.get("phrase")
        repeats = item.get("repeats")
        if isinstance(phrase, bool) or not isinstance(phrase, int) or not (0 <= phrase <= 255):
            raise ApiError(400, f"arrangement item {index} phrase must be an integer 0..255")
        if phrase >= count:
            raise ApiError(400, f"arrangement item {index} phrase {phrase} out of range (0..{count})")
        if isinstance(repeats, bool) or not isinstance(repeats, int) or not (1 <= repeats <= MAX_ARRANGEMENT_REPEATS):
            raise ApiError(400, f"arrangement item {index} repeats {repeats} out of range 1..={MAX_ARRANGEMENT_REPEATS}")
        out.append({"phrase": phrase, "repeats": repeats})
    loop = body.get("loop", False)
    if not isinstance(loop, bool):
        raise ApiError(400, "loop must be a boolean")
    arr = sim["seq"]["arrangement"]
    arr["items"] = out
    arr["loop"] = loop
    arr["playing"] = False
    arr["current_index"] = None
    arr["current_repeat"] = 0
    touch(sim)
    return arrangement_view(sim)


def seq_arrangement_play(sim: dict) -> dict:
    arr = sim["seq"]["arrangement"]
    if not arr["items"]:
        raise ApiError(400, "arrangement is empty")
    count = len(sim["seq"]["scenes"])
    for index, item in enumerate(arr["items"]):
        if item["phrase"] >= count:
            raise ApiError(400, f"arrangement item {index} phrase {item['phrase']} out of range (0..{count})")
    play_scene(sim, arr["items"][0]["phrase"])
    arr["playing"] = True
    arr["current_index"] = 0
    arr["current_repeat"] = 1
    touch(sim)
    return arrangement_view(sim)


def seq_arrangement_stop(sim: dict) -> dict:
    arr = sim["seq"]["arrangement"]
    stop_all_playback(sim)
    arr["playing"] = False
    arr["current_index"] = None
    arr["current_repeat"] = 0
    touch(sim)
    return arrangement_view(sim)


# ---------------------------------------------------------------------------
# Snapshots / ZS3 / setlist

def current_zs3_list(sim: dict) -> list[dict]:
    snap = sim["snapshots"]
    current = snap["current"]
    if current is None:
        return []
    return snap["zs3_by_snapshot"].setdefault(current, [])


def snapshot_view(sim: dict) -> dict:
    snap = sim["snapshots"]
    return {
        "snapshots": list(snap["names"]),
        "current": snap["current"],
        "zs3": deep(current_zs3_list(sim)),
        "current_zs3": snap["current_zs3"],
    }


def validate_snapshot_name(raw) -> str:
    if not isinstance(raw, str):
        raise ApiError(400, "invalid snapshot name")
    name = raw.strip()
    if not SNAPSHOT_NAME_RE.match(name) or ".." in name or "/" in name or "\\" in name or "\0" in name:
        raise ApiError(
            400,
            "invalid snapshot name: use a basename matching [A-Za-z0-9][A-Za-z0-9 ._-]{0,63}.zss (no '/', no '..')",
        )
    return name


def snapshot_save(sim: dict, body: dict) -> dict:
    name = validate_snapshot_name(body.get("name"))
    overwrite = body.get("overwrite", False) is True
    snap = sim["snapshots"]
    exists = name in snap["names"]
    if exists and not overwrite:
        raise ApiError(400, f"snapshot '{name}' already exists (overwrite required)")
    if not exists:
        snap["names"].append(name)
    snap["zs3_by_snapshot"].setdefault(name, [])
    snap["current"] = name
    snap["current_zs3"] = None
    touch(sim)
    reply = {"ok": True, **snapshot_view(sim), "saved": name}
    return reply


def snapshot_load(sim: dict, body: dict) -> dict:
    raw = body.get("name")
    if not isinstance(raw, str) or not raw.strip():
        raise ApiError(400, "name is required")
    name = raw.strip()
    snap = sim["snapshots"]
    if name not in snap["names"]:
        raise ApiError(400, f"unknown snapshot '{name}'")
    snap["current"] = name
    snap["current_zs3"] = None
    touch(sim)
    return {"ok": True, **snapshot_view(sim), "loaded": name}


def zs3_save(sim: dict, body: dict) -> dict:
    snap = sim["snapshots"]
    if snap["current"] is None:
        raise ApiError(400, "no current snapshot: save or load a snapshot before saving a ZS3")
    title = body.get("title")
    if title is not None:
        if not isinstance(title, str):
            raise ApiError(400, "title must be a string")
        title = title.strip()
        if len(title) > 120:
            raise ApiError(400, "title too long (max 120 characters)")
    else:
        title = ""
    snap["zs3_counter"] += 1
    zs3_id = f"zs3-{snap['zs3_counter']}"
    items = current_zs3_list(sim)
    index = len(items)
    final_title = title if title else f"ZS3 {index + 1}"
    items.append({"id": zs3_id, "title": final_title, "index": index})
    snap["current_zs3"] = zs3_id
    touch(sim)
    return {
        "ok": True,
        **snapshot_view(sim),
        "saved_zs3": zs3_id,
        "title": final_title,
        "index": index,
    }


def zs3_load(sim: dict, body: dict) -> dict:
    raw = body.get("id")
    if not isinstance(raw, str) or not raw.strip():
        raise ApiError(400, "id is required")
    zs3_id = raw.strip()
    items = current_zs3_list(sim)
    if not any(z["id"] == zs3_id for z in items):
        raise ApiError(400, f"unknown ZS3 '{zs3_id}'")
    sim["snapshots"]["current_zs3"] = zs3_id
    touch(sim)
    return {"ok": True, **snapshot_view(sim), "loaded_zs3": zs3_id, "changed": True}


def zs3_step(sim: dict, forward: bool) -> dict:
    snap = sim["snapshots"]
    items = current_zs3_list(sim)
    if not items:
        return {"ok": True, **snapshot_view(sim), "changed": False, "message": "no ZS3 in current snapshot"}
    current = snap["current_zs3"]
    idx = next((i for i, z in enumerate(items) if z["id"] == current), None)
    if idx is None:
        target = 0 if forward else len(items) - 1
    elif forward:
        if idx + 1 >= len(items):
            return {"ok": True, **snapshot_view(sim), "changed": False, "message": "end of ZS3 list"}
        target = idx + 1
    else:
        if idx <= 0:
            return {"ok": True, **snapshot_view(sim), "changed": False, "message": "start of ZS3 list"}
        target = idx - 1
    new_id = items[target]["id"]
    snap["current_zs3"] = new_id
    touch(sim)
    return {"ok": True, **snapshot_view(sim), "changed": True, "loaded_zs3": new_id}


def snapshot_title(name: str) -> str:
    base = name.rsplit("/", 1)[-1].strip()
    if base.lower().endswith(".zss"):
        stem = base[:-4].strip()
        if stem:
            return stem
    return base


def setlist_available(sim: dict) -> dict:
    view = snapshot_view(sim)
    return {"snapshots": view["snapshots"], "current": view["current"], "zs3": view["zs3"]}


def setlist_view(sim: dict) -> dict:
    setlist = sim["setlist"]
    return {
        "ok": True,
        "items": deep(setlist["items"]),
        "activeId": setlist["active_id"],
        "available": setlist_available(sim),
    }


def setlist_next_id(sim: dict) -> str:
    items = sim["setlist"]["items"]
    next_n = 1
    for item in items:
        if item["id"].startswith("sl-"):
            try:
                next_n = max(next_n, int(item["id"][3:]) + 1)
            except ValueError:
                pass
    while any(i["id"] == f"sl-{next_n}" for i in items):
        next_n += 1
    return f"sl-{next_n}"


def setlist_add(sim: dict, body: dict) -> dict:
    if not isinstance(body, dict):
        raise ApiError(400, "invalid setlist add request body: expected an object")
    kind = body.get("kind")
    if not isinstance(kind, str):
        raise ApiError(400, 'kind is required ("snapshot" or "zs3")')
    kind = kind.strip()
    available = setlist_available(sim)
    if kind == "snapshot":
        name = body.get("snapshot")
        if not isinstance(name, str) or not name.strip():
            raise ApiError(400, "snapshot is required")
        name = name.strip()
        if name not in available["snapshots"]:
            raise ApiError(400, f"unknown snapshot '{name}'")
        item = {
            "id": setlist_next_id(sim),
            "kind": "snapshot",
            "snapshot": name,
            "title": snapshot_title(name),
        }
    elif kind == "zs3":
        zs3_id = body.get("zs3Id")
        if not isinstance(zs3_id, str) or not zs3_id.strip():
            raise ApiError(400, "zs3Id is required")
        zs3_id = zs3_id.strip()
        if available["current"] is None:
            raise ApiError(400, "no current snapshot: save or load a snapshot before adding a ZS3")
        zs3 = next((z for z in available["zs3"] if z["id"] == zs3_id), None)
        if zs3 is None:
            raise ApiError(400, f"unknown ZS3 '{zs3_id}' in snapshot '{available['current']}'")
        item = {
            "id": setlist_next_id(sim),
            "kind": "zs3",
            "snapshot": available["current"],
            "zs3Id": zs3_id,
            "title": zs3.get("title") or zs3_id,
        }
    else:
        raise ApiError(400, f"unknown setlist item kind '{kind}'")
    if len(sim["setlist"]["items"]) >= MAX_SETLIST_ITEMS:
        raise ApiError(400, f"setlist is full (max {MAX_SETLIST_ITEMS} items)")
    sim["setlist"]["items"].append(item)
    touch(sim)
    reply = setlist_view(sim)
    reply["item"] = deep(item)
    return reply


def setlist_find(sim: dict, body: dict) -> tuple[int, dict]:
    raw = body.get("id")
    if not isinstance(raw, str) or not raw.strip():
        raise ApiError(400, "id is required")
    item_id = raw.strip()
    items = sim["setlist"]["items"]
    for i, item in enumerate(items):
        if item["id"] == item_id:
            return i, item
    raise ApiError(404, f"unknown setlist item '{item_id}'")


def setlist_remove(sim: dict, body: dict) -> dict:
    index, item = setlist_find(sim, body)
    sim["setlist"]["items"].pop(index)
    if sim["setlist"]["active_id"] == item["id"]:
        sim["setlist"]["active_id"] = None
    touch(sim)
    reply = setlist_view(sim)
    reply["item"] = deep(item)
    return reply


def setlist_move(sim: dict, body: dict) -> dict:
    index, item = setlist_find(sim, body)
    delta = body.get("delta")
    if isinstance(delta, bool) or not isinstance(delta, int) or delta not in (-1, 1):
        raise ApiError(400, "delta must be -1 or 1")
    items = sim["setlist"]["items"]
    target = max(0, min(len(items) - 1, index + delta))
    if target != index:
        moved = items.pop(index)
        items.insert(target, moved)
        touch(sim)
    reply = setlist_view(sim)
    reply["item"] = deep(item)
    return reply


def load_setlist_item(sim: dict, item_id: str) -> tuple[dict, dict]:
    items = sim["setlist"]["items"]
    item = next((i for i in items if i["id"] == item_id), None)
    if item is None:
        raise ApiError(404, f"unknown setlist item '{item_id}'")
    if item["kind"] == "snapshot":
        if item["snapshot"] not in sim["snapshots"]["names"]:
            raise ApiError(400, f"unknown snapshot '{item['snapshot']}'")
        sim["snapshots"]["current"] = item["snapshot"]
        sim["snapshots"]["current_zs3"] = None
    else:
        if item["snapshot"] not in sim["snapshots"]["names"]:
            raise ApiError(400, f"unknown snapshot '{item['snapshot']}'")
        sim["snapshots"]["current"] = item["snapshot"]
        zs3_items = current_zs3_list(sim)
        if not any(z["id"] == item.get("zs3Id") for z in zs3_items):
            raise ApiError(400, f"unknown ZS3 '{item.get('zs3Id')}'")
        sim["snapshots"]["current_zs3"] = item.get("zs3Id")
    sim["setlist"]["active_id"] = item_id
    touch(sim)
    return item, snapshot_view(sim)


def setlist_load(sim: dict, body: dict) -> dict:
    if not isinstance(body, dict):
        raise ApiError(400, "invalid setlist load request body")
    raw = body.get("id")
    if not isinstance(raw, str) or not raw.strip():
        raise ApiError(400, "id is required")
    item, snapshot = load_setlist_item(sim, raw.strip())
    reply = setlist_view(sim)
    reply.update({"item": deep(item), "changed": True, "snapshot": snapshot})
    return reply


def setlist_step(sim: dict, forward: bool) -> dict:
    items = sim["setlist"]["items"]
    if not items:
        reply = setlist_view(sim)
        reply.update({"changed": False, "item": None})
        return reply
    active = sim["setlist"]["active_id"]
    idx = next((i for i, item in enumerate(items) if item["id"] == active), None)
    if idx is None:
        target = 0 if forward else len(items) - 1
    elif forward:
        target = idx + 1 if idx + 1 < len(items) else None
    else:
        target = idx - 1 if idx > 0 else None
    if target is None:
        current_item = deep(items[idx]) if idx is not None else None
        reply = setlist_view(sim)
        reply.update({"changed": False, "item": current_item})
        return reply
    item, snapshot = load_setlist_item(sim, items[target]["id"])
    reply = setlist_view(sim)
    reply.update({"item": deep(item), "changed": True, "snapshot": snapshot})
    return reply


# ---------------------------------------------------------------------------
# Routes / favorites / backup / recovery / health

def parse_route_request(body) -> tuple[int, str, list[dict] | None]:
    if not isinstance(body, dict):
        raise ApiError(400, "route request must be a JSON object")
    dev = body.get("dev")
    if isinstance(dev, bool) or not isinstance(dev, int):
        raise ApiError(400, "dev is required")
    if not (0 <= dev <= 255):
        raise ApiError(400, "dev must be 0..255")
    clear = body.get("clear")
    if clear is not None and not isinstance(clear, bool):
        raise ApiError(400, "clear must be a boolean")
    if clear is True:
        return dev, "clear", None
    zones = body.get("zones")
    if zones is not None:
        if not isinstance(zones, list):
            raise ApiError(400, "zones must be an array")
        if len(zones) > MAX_ZONES:
            raise ApiError(400, f"at most {MAX_ZONES} zones per capture")
        out = []
        for i, zone in enumerate(zones):
            if not isinstance(zone, dict):
                raise ApiError(400, f"zone {i} must be an object")
            lo = zone.get("lo")
            hi = zone.get("hi")
            chan = zone.get("chan")
            for name, v in ((f"zone {i} lo", lo), (f"zone {i} hi", hi), (f"zone {i} chan", chan)):
                if isinstance(v, bool) or not isinstance(v, int):
                    raise ApiError(400, f"{name} must be an integer")
            if not (0 <= lo <= 127):
                raise ApiError(400, f"zone {i} lo must be 0..127")
            if not (0 <= hi <= 127):
                raise ApiError(400, f"zone {i} hi must be 0..127")
            if not (0 <= chan <= 15):
                raise ApiError(400, f"zone {i} chan must be 0..15")
            if lo > hi:
                raise ApiError(400, f"zone {i}: lo must be <= hi")
            if any(z["lo"] == lo and z["hi"] == hi and z["chan"] == chan for z in out):
                raise ApiError(400, f"duplicate zone (lo {lo}, hi {hi}, chan {chan})")
            out.append({"lo": lo, "hi": hi, "chan": chan})
        return dev, ("clear" if not out else "set"), out
    chan = body.get("chan")
    if isinstance(chan, bool) or not isinstance(chan, int):
        raise ApiError(400, "chan, zones or clear is required")
    if not (-1 <= chan <= 15):
        raise ApiError(400, "chan must be -1..15")
    lo = body.get("lo", 0)
    hi = body.get("hi", 127)
    if lo is None:
        lo = 0
    if hi is None:
        hi = 127
    if isinstance(lo, bool) or not isinstance(lo, int) or not (0 <= lo <= 127):
        raise ApiError(400, "lo must be 0..127")
    if isinstance(hi, bool) or not isinstance(hi, int) or not (0 <= hi <= 127):
        raise ApiError(400, "hi must be 0..127")
    if lo > hi:
        raise ApiError(400, "lo must be <= hi")
    return dev, "set", [{"lo": lo, "hi": hi, "chan": chan}]


def routes_set(sim: dict, body) -> list[dict]:
    dev, mode, zones = parse_route_request(body)
    rules = [r for r in sim["routes"] if r.get("dev") != dev]
    if mode == "set" and zones is not None:
        label = next(
            (d["name"] for d in bridge_devices(sim) if d.get("index") == dev), None
        )
        for z in zones:
            rule = {"dev": dev, "lo": z["lo"], "hi": z["hi"], "chan": z["chan"]}
            if label is not None:
                rule["device"] = label
            rules.append(rule)
    rules.sort(key=lambda r: (r.get("dev", 0), r.get("lo", 0), r.get("hi", 0), r.get("chan", 0)))
    sim["routes"] = rules
    touch(sim)
    return deep(rules)


def favorite_input(body) -> dict:
    if not isinstance(body, dict):
        raise ApiError(400, "request body must be a JSON object")
    for key in body.keys():
        if key not in ("engine", "bank", "preset", "name"):
            raise ApiError(400, f"unexpected field '{key}'")
    out = {}
    for key in ("engine", "bank", "preset"):
        value = body.get(key)
        if not isinstance(value, str) or not value.strip():
            raise ApiError(400, f"{key} is required")
        trimmed = value.strip()
        if len(trimmed) > 128:
            raise ApiError(400, f"{key} must be at most 128 characters")
        out[key] = trimmed
    name = body.get("name")
    if name is None:
        out["name"] = f"{out['bank']}/{out['preset']}"
    elif isinstance(name, str):
        trimmed = name.strip()
        if len(trimmed) > 128:
            raise ApiError(400, "name must be at most 128 characters")
        out["name"] = trimmed if trimmed else f"{out['bank']}/{out['preset']}"
    else:
        raise ApiError(400, "name must be a string")
    return out


def favorites_view(sim: dict) -> dict:
    return {
        "ok": True,
        "favorites": deep(sim["favorites"]["favorites"]),
        "recents": deep(sim["favorites"]["recents"]),
    }


def favorites_toggle(sim: dict, body) -> dict:
    entry = favorite_input(body)
    favorites = sim["favorites"]["favorites"]
    index = next(
        (
            i
            for i, e in enumerate(favorites)
            if e["engine"] == entry["engine"]
            and e["bank"] == entry["bank"]
            and e["preset"] == entry["preset"]
        ),
        None,
    )
    if index is not None:
        favorites.pop(index)
        favorite = False
    else:
        if len(favorites) >= MAX_FAVORITES:
            raise ApiError(400, f"favorites is full (max {MAX_FAVORITES})")
        favorites.append(entry)
        favorite = True
    touch(sim)
    reply = favorites_view(sim)
    reply["favorite"] = favorite
    return reply


def favorites_recent(sim: dict, body) -> dict:
    entry = favorite_input(body)
    recents = sim["favorites"]["recents"]
    recents[:] = [
        e
        for e in recents
        if not (
            e["engine"] == entry["engine"]
            and e["bank"] == entry["bank"]
            and e["preset"] == entry["preset"]
        )
    ]
    recents.insert(0, entry)
    del recents[MAX_RECENTS:]
    touch(sim)
    return favorites_view(sim)


def backup_files(sim: dict) -> dict:
    files = {
        "webui-decks.json": {
            "decks": [
                {
                    "midi_chan": c.get("midi_chan"),
                    "title": deck_title(c),
                    "engine": (synth_of(c) or {}).get("eng_code") or "ZY",
                }
                for c in non_main_chains(sim)
            ]
        },
        "webui-deck-recovery.zss": {"chains": {}, "zs3": {}},
        "webui-routes.json": deep(sim["routes"]),
        "webui-seq.json": {
            "names": [s["name"] for s in sim["seq"]["scenes"]],
            "active": int(sim["seq"]["active"]),
            "arrangement": deep(sim["seq"]["arrangement"]["items"]),
            "arrangementLoop": bool(sim["seq"]["arrangement"]["loop"]),
        },
        "webui-setlist.json": {
            "items": deep(sim["setlist"]["items"]),
            "activeId": sim["setlist"]["active_id"],
        },
        "webui-launchpad.json": {
            "padMode": sim["lp"]["pad_mode"],
            "mixFn": sim["lp"]["mix_fn"],
            "armedChan": sim["lp"]["armed_chan"],
            "root": sim["lp"]["root"],
            "scale": sim["lp"]["scale"],
            "octave": sim["lp"]["octave"],
            "padPage": sim["lp"]["pad_page"],
            "rollBase": sim["lp"]["roll_base"],
            "setlistPage": sim["lp"]["setlist_page"],
        },
        "webui-favorites.json": deep(sim["favorites"]),
        "webui-mpk.json": {
            "keysChan": sim["mpk"]["keys_chan"],
            "padsChan": sim["mpk"]["pads_chan"],
            "knobActions": list(sim["mpk"]["knob_actions"]),
        },
    }
    return files


def backup_envelope(sim: dict) -> dict:
    return {
        "format": BACKUP_FORMAT,
        "version": BACKUP_VERSION,
        "createdAt": int(time.time()),
        "files": backup_files(sim),
    }


def validate_backup_file_shape(name: str, value) -> None:
    def bad(detail: str):
        raise ApiError(400, f"{name}: {detail}")

    if name == "webui-routes.json":
        if not isinstance(value, list):
            bad("expected a JSON array of route rules")
        for rule in value:
            if not isinstance(rule, dict):
                bad("route rules are malformed")
            for key in ("dev", "lo", "hi", "chan"):
                v = rule.get(key)
                if isinstance(v, bool) or not isinstance(v, int):
                    bad("route rules are malformed")
    elif name == "webui-decks.json":
        if not isinstance(value, dict) or not isinstance(value.get("decks"), list):
            bad('expected a JSON object with a "decks" array')
    elif name == "webui-deck-recovery.zss":
        if not isinstance(value, dict):
            bad('expected a JSON object snapshot with "chains" and "zs3" objects')
        if not isinstance(value.get("chains"), dict):
            bad('expected a "chains" object in the recovery snapshot')
        if not isinstance(value.get("zs3"), dict):
            bad('expected a "zs3" object in the recovery snapshot')
    else:
        if not isinstance(value, dict):
            bad("expected a JSON object")


def restore_backup(sim: dict, body) -> dict:
    if not isinstance(body, dict):
        raise ApiError(400, "restore body must be a JSON object")
    if body.get("confirm") is not True:
        raise ApiError(400, 'restore requires "confirm": true')
    backup = body.get("backup")
    if not isinstance(backup, dict):
        raise ApiError(400, "backup must be a JSON object")
    if backup.get("format") != BACKUP_FORMAT:
        raise ApiError(400, f'backup format must be "{BACKUP_FORMAT}"')
    version = backup.get("version")
    if isinstance(version, bool) or version != BACKUP_VERSION:
        raise ApiError(400, f"backup version must be {BACKUP_VERSION}")
    files = backup.get("files")
    if not isinstance(files, dict):
        raise ApiError(400, "backup files must be a JSON object")
    if not files:
        raise ApiError(400, "backup contains no files")
    for key in files.keys():
        if key not in ALLOWED_FILES:
            raise ApiError(400, f"unexpected file in backup: {key}")
    total = 0
    staged = []
    for name in ALLOWED_FILES:
        if name not in files:
            continue
        value = files[name]
        validate_backup_file_shape(name, value)
        text = json.dumps(value, indent=2)
        total += len(text.encode("utf-8"))
        if total > MAX_BACKUP_BYTES:
            raise ApiError(400, f"backup is too large (limit {MAX_BACKUP_BYTES} bytes of file contents)")
        staged.append((name, value))
    if not staged:
        raise ApiError(400, "backup contains no files")
    if "webui-routes.json" in files:
        sim["routes"] = [
            deep(r) for r in files["webui-routes.json"] if isinstance(r, dict)
        ]
    touch(sim)
    restored = [name for name, _ in staged]
    restart = [name for name in restored if name not in LIVE_FILES]
    return {"ok": True, "restored": restored, "restart_required": restart}


def recovery_status(sim: dict) -> dict:
    rec = sim["recovery"]
    decks = sum(
        1
        for c in non_main_chains(sim)
        if synth_of(c) is not None
    )
    return {
        "ok": True,
        "path": "/zynthian/zynthian-my-data/webui-deck-recovery.zss",
        "exists": bool(rec["exists"]),
        "size": int(rec["size"]),
        "modified": rec["modified"],
        "decks": decks,
    }


def recovery_save(sim: dict) -> dict:
    rec = sim["recovery"]
    rec["exists"] = True
    rec["saves"] = int(rec.get("saves", 0)) + 1
    rec["size"] = 4096 + rec["saves"] * 64
    rec["modified"] = time.time()
    touch(sim)
    reply = recovery_status(sim)
    reply["saved"] = True
    return reply


def recovery_restore(sim: dict, body) -> dict:
    if not isinstance(body, dict):
        raise ApiError(400, "request body must be a JSON object")
    if body.get("confirm") is not True:
        raise ApiError(400, 'restore requires "confirm": true')
    if not sim["recovery"]["exists"]:
        raise ApiError(502, "no recovery snapshot available")
    touch(sim)
    reply = recovery_status(sim)
    reply["loaded"] = True
    return reply


def health_payload(sim: dict) -> dict:
    decks = non_main_chains(sim)
    checks = [
        {"id": "jack", "label": "JACK", "level": "ok", "detail": f"{len(bridge_devices(sim))} device(s), {len(ports(sim))} port(s), webui client present"},
        {"id": "bridge", "label": "Bridge", "level": "ok", "detail": "zynthian-bridge ping ok"},
        {"id": "ctrldev", "label": "Controller", "level": "ok", "detail": "age 0s, 0 device(s), zmip 0"},
        {"id": "decks", "label": "Decks", "level": "ok", "detail": f"{len(decks)} deck(s)"},
        {"id": "routes", "label": "Routes", "level": "ok", "detail": f"{len(sim['routes'])} route(s) resolved"},
        {"id": "audio", "label": "Audio", "level": "ok", "detail": f"{sim['audio_listeners']} listener(s)"},
        {"id": "power", "label": "Power", "level": "ok", "detail": "throttled=0x0"},
    ]
    return {
        "ok": True,
        "summary": "all systems ok",
        "ts": int(time.time()),
        "checks": checks,
    }


# ---------------------------------------------------------------------------
# `/api/cmd`

def cmd_reply(sim: dict, body, req_id) -> dict:
    if not isinstance(body, dict):
        raise ApiError(400, "command body must be a JSON object")
    cmd = body.get("cmd")
    if not isinstance(cmd, str):
        raise ApiError(400, "cmd is required")
    chain_id = body.get("chain_id")
    chain = find_chain(sim, chain_id)
    if chain is None and cmd in (
        "banks",
        "presets",
        "set_preset",
        "preset_step",
        "set_param",
        "mixer",
        "add_fx",
        "remove_fx",
        "rename",
        "set_engine",
    ):
        chain = focused_chain(sim)
    if cmd == "engines":
        sim["catalog"]["engines"] = copy.deepcopy(ENGINES)
        touch(sim)
    elif cmd == "banks":
        engine = deck_engine_name(chain) or "ZynAddSubFX"
        sim["catalog"]["banks"] = banks_for(engine)
        touch(sim)
    elif cmd == "presets":
        engine = deck_engine_name(chain) or "ZynAddSubFX"
        bank = body.get("bank", 0)
        if isinstance(bank, bool) or not isinstance(bank, int):
            bank = 0
        sim["catalog"]["presets"] = presets_for(engine, bank)
        touch(sim)
    elif cmd == "focus":
        target = find_chain(sim, chain_id)
        if target is not None:
            sim["zynthian"]["active_chain_id"] = target.get("id")
            touch(sim)
    elif cmd == "rename":
        target = find_chain(sim, chain_id)
        if target is not None and isinstance(body.get("title"), str):
            target["title"] = body["title"]
            touch(sim)
    elif cmd == "add_chain":
        engine_raw = body.get("engine", "ZY")
        if not isinstance(engine_raw, str):
            engine_raw = "ZY"
        info = engine_by_code_or_name(engine_raw)
        engine_name = info["name"] if info else engine_raw
        engine_code = info["code"] if info else engine_raw
        ids = [c.get("id", 0) for c in sim["zynthian"]["chains"]]
        new_id = max(ids + [0]) + 1
        used = {
            c.get("midi_chan")
            for c in non_main_chains(sim)
            if isinstance(c.get("midi_chan"), int)
        }
        midi_chan = body.get("midi_chan")
        if isinstance(midi_chan, bool) or not isinstance(midi_chan, int) or not (0 <= midi_chan <= 15) or midi_chan in used:
            midi_chan = next((ch for ch in range(16) if ch not in used), 0)
        title = body.get("title") if isinstance(body.get("title"), str) and body.get("title") else engine_name
        max_proc = max(
            [p.get("id", 0) for c in sim["zynthian"]["chains"] for p in c.get("processors", [])] + [0]
        )
        first_preset = presets_for(engine_name, 0)[0]["name"]
        sim["zynthian"]["chains"].append(
            {
                "id": new_id,
                "title": title,
                "midi_chan": midi_chan,
                "mixer": make_mixer(),
                "processors": [
                    make_synth(
                        max_proc + 1,
                        engine_name,
                        first_preset,
                        bank_name_for(engine_name, 0),
                        engine_code,
                    )
                ],
            }
        )
        touch(sim)
    elif cmd == "remove_chain":
        target = find_chain(sim, chain_id)
        if target is not None and target.get("id") != 0:
            sim["zynthian"]["chains"] = [
                c for c in sim["zynthian"]["chains"] if c.get("id") != target.get("id")
            ]
            if sim["zynthian"].get("active_chain_id") == target.get("id"):
                decks = non_main_chains(sim)
                sim["zynthian"]["active_chain_id"] = decks[0]["id"] if decks else None
            touch(sim)
    elif cmd == "set_engine":
        target = find_chain(sim, chain_id) or chain
        synth = synth_of(target)
        if synth is not None:
            raw = body.get("engine", "ZY")
            if not isinstance(raw, str):
                raw = "ZY"
            info = engine_by_code_or_name(raw)
            name = info["name"] if info else raw
            code = info["code"] if info else raw
            first_preset = presets_for(name, 0)[0]["name"]
            synth["name"] = name
            synth["eng_code"] = code
            synth["preset"] = first_preset
            synth["bank"] = bank_name_for(name, 0) if info else None
            synth["controllers"] = controllers()
            touch(sim)
    elif cmd == "set_preset":
        target = find_chain(sim, chain_id) or chain
        synth = synth_of(target)
        if synth is not None:
            engine = opt_label(synth.get("name")) or ""
            bank = body.get("bank", 0)
            if isinstance(bank, bool) or not isinstance(bank, int):
                bank = 0
            index = body.get("index", 0)
            if isinstance(index, bool) or not isinstance(index, int):
                index = 0
            presets = presets_for(engine, bank)
            chosen = next((p for p in presets if p["index"] == index), None)
            if chosen is None:
                chosen = presets[index] if 0 <= index < len(presets) else None
            synth["preset"] = chosen["name"] if chosen else f"Preset {index}"
            synth["bank"] = bank_name_for(engine, bank)
            touch(sim)
    elif cmd == "preset_step":
        target = find_chain(sim, chain_id) or chain
        step = body.get("step", 0)
        if isinstance(step, bool) or not isinstance(step, int) or step == 0:
            raise ApiError(400, "step must be a non-zero integer")
        if target is not None:
            preset_step_for_chain(sim, target, step)
            touch(sim)
    elif cmd == "set_param":
        target = find_chain(sim, chain_id) or chain
        if target is not None:
            proc_id = body.get("proc_id")
            proc = None
            if isinstance(proc_id, int) and not isinstance(proc_id, bool):
                proc = next(
                    (p for p in target.get("processors", []) if p.get("id") == proc_id), None
                )
            if proc is None:
                proc = synth_of(target)
            symbol = body.get("symbol")
            value = body.get("value")
            if proc is not None and isinstance(symbol, str) and isinstance(value, (int, float)) and not isinstance(value, bool):
                ctrl = next(
                    (c for c in proc.get("controllers", []) if c.get("symbol") == symbol), None
                )
                if ctrl is not None:
                    v = float(value)
                    if math.isfinite(v):
                        v = max(float(ctrl.get("min", 0)), min(float(ctrl.get("max", 127)), v))
                        ctrl["value"] = int(v) if v.is_integer() else v
                        touch(sim)
    elif cmd == "mixer":
        target = find_chain(sim, chain_id) or chain
        if target is not None:
            mixer = target.setdefault("mixer", make_mixer())
            changed = False
            for field in ("level", "balance"):
                if field in body and isinstance(body[field], (int, float)) and not isinstance(body[field], bool):
                    v = float(body[field])
                    if math.isfinite(v):
                        mixer[field] = max(-1.0, min(1.0, v)) if field == "balance" else max(0.0, min(1.0, v))
                        changed = True
            for field in ("mute", "solo"):
                if field in body and isinstance(body[field], bool):
                    mixer[field] = body[field]
                    changed = True
            if changed:
                touch(sim)
    elif cmd == "add_fx":
        target = find_chain(sim, chain_id) or chain
        if target is not None:
            raw = body.get("engine", "JV/Reverb")
            if not isinstance(raw, str):
                raw = "JV/Reverb"
            info = engine_by_code_or_name(raw)
            name = info["name"] if info else raw
            code = info["code"] if info else raw
            max_proc = max(
                [p.get("id", 0) for c in sim["zynthian"]["chains"] for p in c.get("processors", [])] + [0]
            )
            procs = target.setdefault("processors", [])
            procs.append(make_fx(max_proc + 1, name, len(procs) + 1))
            if info:
                procs[-1]["eng_code"] = code
            touch(sim)
    elif cmd == "remove_fx":
        target = find_chain(sim, chain_id) or chain
        if target is not None:
            proc_id = body.get("proc_id")
            if isinstance(proc_id, int) and not isinstance(proc_id, bool):
                before = len(target.get("processors", []))
                target["processors"] = [
                    p
                    for p in target.get("processors", [])
                    if not (p.get("id") == proc_id and p.get("kind") == "fx")
                ]
                if len(target["processors"]) != before:
                    touch(sim)
    # follow / unroute / route / lp_own / mpk_own / mpk_release / state: no-op
    req_id_out = body.get("id", req_id)
    if isinstance(req_id_out, bool) or not isinstance(req_id_out, int):
        req_id_out = req_id
    return {
        "sent": True,
        "id": req_id_out,
        "zynthian": zynthian_payload(sim),
    }


# ---------------------------------------------------------------------------
# HTTP handler

class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    server_version = "ZynthianSim/1.0"

    def log_message(self, fmt, *args):  # noqa: D401 - quiet access log
        if os.environ.get("SIM_VERBOSE"):
            super().log_message(fmt, *args)

    # -- helpers ------------------------------------------------------------

    def send_json(self, obj, status: int = 200, extra_headers: dict | None = None) -> None:
        data = json.dumps(obj).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Cache-Control", "no-store")
        self.send_header("Content-Length", str(len(data)))
        if extra_headers:
            for key, value in extra_headers.items():
                self.send_header(key, value)
        self.end_headers()
        self.wfile.write(data)

    def send_error_json(self, status: int, message: str) -> None:
        self.close_connection = True
        self.send_json({"ok": False, "error": message}, status=status)

    def send_bytes(self, data: bytes, content_type: str, status: int = 200) -> None:
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Cache-Control", "no-store")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def read_body(self) -> bytes:
        if getattr(self, "_body_read", False):
            return getattr(self, "_raw_body", b"")
        length = self.headers.get("Content-Length")
        if not length:
            self._raw_body = b""
            self._body_read = True
            return self._raw_body
        try:
            n = int(length)
        except ValueError:
            raise ApiError(400, "invalid Content-Length")
        if n <= 0:
            self._raw_body = b""
            self._body_read = True
            return self._raw_body
        if n > 8 * 1024 * 1024:
            raise ApiError(400, "request body too large")
        self._raw_body = self.rfile.read(n)
        self._body_read = True
        return self._raw_body

    def read_json(self, allow_empty: bool = False):
        raw = self.read_body()
        if not raw.strip():
            if allow_empty:
                return {}
            raise ApiError(400, "invalid JSON body: empty")
        try:
            return json.loads(raw.decode("utf-8"))
        except Exception as exc:
            raise ApiError(400, f"invalid JSON body: {exc}")

    def query(self) -> dict:
        parsed = urlparse(self.path)
        return parse_qs(parsed.query, keep_blank_values=True)

    def path_only(self) -> str:
        return urlparse(self.path).path

    # -- WebSocket ----------------------------------------------------------

    def _ws_recv_exact(self, n: int) -> bytes | None:
        buf = b""
        while len(buf) < n:
            chunk = self.connection.recv(n - len(buf))
            if not chunk:
                return None
            buf += chunk
        return buf

    def _ws_read_frame(self) -> tuple[int, bytes] | None:
        hdr = self._ws_recv_exact(2)
        if hdr is None:
            return None
        b0, b1 = hdr[0], hdr[1]
        opcode = b0 & 0x0F
        masked = bool(b1 & 0x80)
        length = b1 & 0x7F
        if length == 126:
            ext = self._ws_recv_exact(2)
            if ext is None:
                return None
            length = struct.unpack("!H", ext)[0]
        elif length == 127:
            ext = self._ws_recv_exact(8)
            if ext is None:
                return None
            length = struct.unpack("!Q", ext)[0]
        mask = self._ws_recv_exact(4) if masked else None
        if masked and mask is None:
            return None
        payload = self._ws_recv_exact(length) if length else b""
        if payload is None:
            return None
        if mask is not None:
            payload = bytes(p ^ mask[i % 4] for i, p in enumerate(payload))
        return opcode, payload

    @staticmethod
    def _ws_encode_text(text: str) -> bytes:
        data = text.encode("utf-8")
        n = len(data)
        if n < 126:
            header = bytes([0x81, n])
        elif n < 65536:
            header = bytes([0x81, 126]) + struct.pack("!H", n)
        else:
            header = bytes([0x81, 127]) + struct.pack("!Q", n)
        return header + data

    def ws_events_loop(self) -> None:
        closed = threading.Event()
        watches = {0}
        watch_lock = threading.Lock()
        send_lock = threading.Lock()

        def send_obj(obj: dict) -> None:
            frame = self._ws_encode_text(json.dumps(obj))
            with send_lock:
                try:
                    self.connection.sendall(frame)
                except OSError:
                    closed.set()

        def sender() -> None:
            known: dict[str, str] = {}
            while not closed.is_set():
                phrases = []
                snapshots = []
                with LOCK:
                    phrases = sorted(watches)
                    state = {"type": "state", "state": api_state_payload(SIM)}
                    lp = {"type": "lp", "state": lp_view(SIM)}
                    mpk = {"type": "mpk", "state": mpk_view(SIM, bump=False)}
                    arrangement = {"type": "arrangement", "view": arrangement_view(SIM)}
                    record = {"type": "record", "status": record_status(SIM)}
                    scenes_sig = json.dumps(seq_scenes_reply(SIM), sort_keys=True)
                    seq_events = []
                    for phrase in phrases:
                        try:
                            seq_events.append(
                                {
                                    "type": "seq",
                                    "phrase": phrase,
                                    "state": seq_state_view(SIM, phrase),
                                }
                            )
                        except ApiError as err:
                            seq_events.append(
                                {"type": "seq", "phrase": phrase, "error": err.message}
                            )
                    playhead_events = []
                    for phrase in phrases:
                        try:
                            playhead_events.append(
                                {
                                    "type": "playhead",
                                    "phrase": phrase,
                                    "view": seq_playhead_view(SIM, phrase),
                                }
                            )
                        except ApiError:
                            pass
                frames = [
                    ("state", state),
                    ("lp", lp),
                    ("mpk", mpk),
                    ("arrangement", arrangement),
                    ("record", record),
                ]
                for key, payload in frames:
                    text = json.dumps(payload, sort_keys=True)
                    if known.get(key) != text:
                        known[key] = text
                        send_obj(payload)
                if known.get("scenes") != scenes_sig:
                    known["scenes"] = scenes_sig
                    send_obj({"type": "scenes"})
                for payload in seq_events:
                    key = f"seq:{payload['phrase']}"
                    text = json.dumps(payload, sort_keys=True)
                    if known.get(key) != text:
                        known[key] = text
                        send_obj(payload)
                for payload in playhead_events:
                    key = f"playhead:{payload['phrase']}"
                    text = json.dumps(payload, sort_keys=True)
                    if known.get(key) != text:
                        known[key] = text
                        send_obj(payload)
                with EVENTS_COND:
                    ver = EVENTS_VERSION
                    if not closed.is_set():
                        EVENTS_COND.wait(timeout=0.15)
                    # If another notification raced in, loop immediately;
                    # otherwise the timeout refreshes clock/playhead state.

        thread = threading.Thread(target=sender, daemon=True)
        thread.start()
        self.connection.settimeout(1.0)
        try:
            while not closed.is_set():
                try:
                    frame = self._ws_read_frame()
                except (TimeoutError, socket.timeout):
                    continue
                except OSError:
                    break
                if frame is None:
                    break
                opcode, payload = frame
                if opcode == 0x8:
                    break
                if opcode != 0x1 or not payload:
                    continue
                try:
                    msg = json.loads(payload.decode("utf-8"))
                except Exception:
                    continue
                if isinstance(msg, dict) and msg.get("type") == "watch":
                    phrase = msg.get("phrase")
                    if isinstance(phrase, int) and not isinstance(phrase, bool) and 0 <= phrase <= 255:
                        with watch_lock:
                            watches.add(phrase)
                        notify_events()
        finally:
            closed.set()
            notify_events()

    def handle_websocket(self, path: str) -> bool:
        if self.headers.get("Upgrade", "").lower() != "websocket":
            return False
        if path not in ("/ws/midi", "/ws/audio", "/ws/vnc", "/ws/events"):
            return False
        key = self.headers.get("Sec-WebSocket-Key", "")
        accept = base64.b64encode(
            hashlib.sha1((key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").encode()).digest()
        ).decode()
        self.send_response(101, "Switching Protocols")
        self.send_header("Upgrade", "websocket")
        self.send_header("Connection", "Upgrade")
        self.send_header("Sec-WebSocket-Accept", accept)
        self.end_headers()
        self.close_connection = True
        try:
            self.connection.settimeout(60)
            if path == "/ws/midi":
                while True:
                    frame = self._ws_read_frame()
                    if frame is None:
                        break
                    opcode, payload = frame
                    if opcode == 0x8:
                        break
                    if opcode != 0x2 or not payload:
                        continue
                    code = payload[0]
                    body = payload[1:]
                    if code == 0x01:
                        with LOCK:
                            record_ws_midi(SIM, body, time.time())
                    elif code == 0x03:
                        with LOCK:
                            record_ws_release_all(SIM, time.time())
            elif path == "/ws/events":
                self.ws_events_loop()
            else:
                while True:
                    data = self.connection.recv(4096)
                    if not data:
                        break
        except Exception:
            pass
        finally:
            if path == "/ws/midi":
                try:
                    with LOCK:
                        record_ws_release_all(SIM, time.time())
                except Exception:
                    pass
        return True

    # -- static -------------------------------------------------------------

    def serve_static(self, path: str) -> bool:
        if path in ("/", "/index.html"):
            shell = (
                "<!DOCTYPE html><html lang=\"en\"><head><meta charset=\"utf-8\"/>"
                "<meta name=\"viewport\" content=\"width=device-width, initial-scale=1, viewport-fit=cover\"/>"
                "<title>Zynthian Web UI (simulator)</title>"
                "<link rel=\"icon\" href=\"data:,\"/>"
                "<link rel=\"manifest\" href=\"/manifest.webmanifest\"/>"
                "<link rel=\"stylesheet\" href=\"/style.css\"/>"
                "</head><body><div id=\"app\"></div>"
                "<script type=\"module\" src=\"/app.js\"></script></body></html>"
            ).encode("utf-8")
            self.send_bytes(shell, "text/html; charset=utf-8")
            return True
        rel = unquote(path.lstrip("/"))
        if rel == "" or ".." in Path(rel).parts:
            return False
        target = (PUBLIC / rel).resolve()
        try:
            target.relative_to(PUBLIC)
        except ValueError:
            return False
        if not target.is_file():
            return False
        suffix = target.suffix.lower()
        content_type = {
            ".html": "text/html; charset=utf-8",
            ".css": "text/css; charset=utf-8",
            ".js": "text/javascript; charset=utf-8",
            ".json": "application/json",
            ".webmanifest": "application/manifest+json",
            ".png": "image/png",
            ".svg": "image/svg+xml",
            ".ico": "image/x-icon",
        }.get(suffix, "application/octet-stream")
        self.send_bytes(target.read_bytes(), content_type)
        return True

    # -- GET ----------------------------------------------------------------

    def do_GET(self) -> None:
        self._raw_body = b""
        self._body_read = False
        path = self.path_only()
        try:
            if self.handle_websocket(path):
                return
            if path.startswith("/__sim/"):
                self.handle_sim_get(path)
                return
            if path.startswith("/api/"):
                self.handle_api_get(path)
                return
            if self.serve_static(path):
                return
            self.send_error_json(404, "not found")
        except ApiError as err:
            self.send_error_json(err.status, err.message)
        except Exception as exc:  # pragma: no cover - defensive
            print(f"sim GET error: {exc!r}", file=sys.stderr)
            self.send_error_json(500, f"simulator error: {exc}")

    def handle_sim_get(self, path: str) -> None:
        if path == "/__sim/state":
            with LOCK:
                payload = {
                    "ok": True,
                    "state": api_state_payload(SIM),
                    "lp": lp_view(SIM),
                    "mpk": mpk_view(SIM, bump=False),
                    "seq": seq_scenes_reply(SIM),
                    "routes": deep(SIM["routes"]),
                    "injected": deep(SIM["injected"]),
                    "delay_state": deep(SIM["delay_state"]),
                }
            self.send_json(payload)
            return
        self.send_error_json(404, "unknown /__sim endpoint")

    def handle_api_get(self, path: str) -> None:
        if path == "/api/state":
            with LOCK:
                snapshot = api_state_payload(SIM)
                delay = SIM["delay_state"]
                sleep_ms = 0
                if delay["ms"] > 0 and delay["times"] != 0:
                    sleep_ms = delay["ms"]
                    if delay["times"] > 0:
                        delay["times"] -= 1
            if sleep_ms > 0:
                time.sleep(sleep_ms / 1000.0)
            self.send_json(snapshot)
            return
        with LOCK:
            if path == "/api/version":
                self.send_json({"ok": True, "version": "sim"})
            elif path == "/api/health":
                self.send_json(health_payload(SIM))
            elif path == "/api/catalog/engines":
                self.send_json({"engines": deep(SIM["catalog"]["engines"])})
            elif path == "/api/catalog/banks":
                self.send_json({"banks": deep(SIM["catalog"]["banks"])})
            elif path == "/api/catalog/presets":
                self.send_json({"presets": deep(SIM["catalog"]["presets"])})
            elif path.startswith("/api/catalog/"):
                self.send_json(None)
            elif path == "/api/routes":
                self.send_json({"routes": deep(SIM["routes"])})
            elif path == "/api/favorites":
                self.send_json(favorites_view(SIM))
            elif path == "/api/lp/state":
                self.send_json(lp_view(SIM))
            elif path == "/api/mpk/state":
                self.send_json(mpk_view(SIM, bump=True))
            elif path == "/api/snapshots":
                self.send_json({"ok": True, **snapshot_view(SIM)})
            elif path == "/api/setlist":
                self.send_json(setlist_view(SIM))
            elif path == "/api/decks/recovery":
                self.send_json(recovery_status(SIM))
            elif path == "/api/backup":
                self.send_json(
                    backup_envelope(SIM),
                    extra_headers={
                        "Content-Disposition": 'attachment; filename="zynthian-webui-backup.json"'
                    },
                )
            elif path == "/api/seq/state":
                self.send_json(seq_state_view(SIM, 0))
            elif path == "/api/seq/scenes":
                self.send_json(seq_scenes_reply(SIM))
            elif path.startswith("/api/seq/scene/"):
                raw = path[len("/api/seq/scene/"):]
                if not raw.isdigit():
                    raise ApiError(400, f"invalid scene index '{raw}'")
                index = int(raw)
                self.send_json(seq_state_view(SIM, index))
            elif path == "/api/seq/playhead":
                query = self.query()
                phrase = 0
                if "phrase" in query:
                    raw = query["phrase"][0] if query["phrase"] else ""
                    if not raw.isdigit():
                        raise ApiError(400, f"invalid phrase query '{raw}' (expected an integer 0..255)")
                    phrase = int(raw)
                self.send_json(seq_playhead_view(SIM, phrase))
            elif path == "/api/seq/timing":
                self.send_json(seq_timing(SIM))
            elif path == "/api/seq/record":
                self.send_json(record_status(SIM))
            elif path == "/api/seq/arrangement":
                self.send_json(arrangement_view(SIM))
            else:
                self.send_error_json(404, "not found")

    # -- POST ---------------------------------------------------------------

    def do_POST(self) -> None:
        self._raw_body = b""
        self._body_read = False
        path = self.path_only()
        try:
            # Always drain the request body before dispatch so keep-alive
            # connections cannot desync when a handler ignores the payload.
            self.read_body()
            if path.startswith("/__sim/"):
                self.handle_sim_post(path)
                return
            if path.startswith("/api/"):
                self.handle_api_post(path)
                return
            self.send_error_json(404, "not found")
        except ApiError as err:
            self.send_error_json(err.status, err.message)
        except Exception as exc:  # pragma: no cover - defensive
            print(f"sim POST error: {exc!r}", file=sys.stderr)
            self.send_error_json(500, f"simulator error: {exc}")

    def do_DELETE(self) -> None:
        self._raw_body = b""
        self._body_read = False
        path = self.path_only()
        try:
            if path == "/__sim/devices":
                with LOCK:
                    SIM["injected"]["mpk"] = False
                    SIM["injected"]["launchpad"] = False
                    touch(SIM)
                    payload = {"ok": True, "devices": deep(SIM["injected"])}
                self.send_json(payload)
                return
            if path.startswith("/__sim/"):
                self.send_error_json(404, "unknown /__sim endpoint")
                return
            self.send_error_json(404, "not found")
        except ApiError as err:
            self.send_error_json(err.status, err.message)
        except Exception as exc:
            print(f"sim DELETE error: {exc!r}", file=sys.stderr)
            self.send_error_json(500, f"simulator error: {exc}")

    def handle_sim_post(self, path: str) -> None:
        global SIM
        if path == "/__sim/reset":
            with LOCK:
                SIM = build_seed()
            self.send_json({"ok": True})
            return
        if path == "/__sim/delay_state":
            body = self.read_json()
            if not isinstance(body, dict):
                raise ApiError(400, "delay body must be a JSON object")
            ms = body.get("ms")
            if isinstance(ms, bool) or not isinstance(ms, int) or ms < 0 or ms > 60000:
                raise ApiError(400, "ms must be an integer 0..60000")
            times = body.get("times", 1)
            if isinstance(times, bool) or not isinstance(times, int) or times < -1:
                raise ApiError(400, "times must be an integer (>=0, or -1 for always)")
            with LOCK:
                SIM["delay_state"] = {"ms": ms, "times": times}
            self.send_json({"ok": True, "delay": {"ms": ms, "times": times}})
            return
        if path == "/__sim/devices":
            body = self.read_json(allow_empty=True)
            if not isinstance(body, dict):
                raise ApiError(400, "devices body must be a JSON object")
            with LOCK:
                SIM["injected"]["mpk"] = body.get("mpk") is True
                SIM["injected"]["launchpad"] = body.get("launchpad") is True
                touch(SIM)
                payload = {"ok": True, "devices": deep(SIM["injected"])}
            self.send_json(payload)
            return
        if path == "/__sim/state":
            body = self.read_json()
            if not isinstance(body, dict):
                raise ApiError(400, "state body must be a JSON object")
            with LOCK:
                z = body.get("zynthian")
                if isinstance(z, dict):
                    if isinstance(z.get("chains"), list):
                        SIM["zynthian"]["chains"] = deep(z["chains"])
                    if "active_chain_id" in z:
                        SIM["zynthian"]["active_chain_id"] = z["active_chain_id"]
                    if isinstance(z.get("devices"), list):
                        SIM["zynthian"]["devices"] = deep(z["devices"])
                    touch(SIM)
                payload = {"ok": True, "state": api_state_payload(SIM)}
            self.send_json(payload)
            return
        self.send_error_json(404, "unknown /__sim endpoint")

    def handle_api_post(self, path: str) -> None:
        with LOCK:
            if path == "/api/panic":
                self.read_body()
                self.send_json({"ok": True})
                return
            if path == "/api/cmd":
                body = self.read_json()
                SIM["counters"]["cmd_id"] += 1
                reply = cmd_reply(SIM, body, SIM["counters"]["cmd_id"])
                self.send_json(reply)
                return
            if path == "/api/lp/action":
                body = self.read_json()
                self.send_json(lp_action(SIM, body))
                return
            if path == "/api/mpk/action":
                body = self.read_json()
                self.send_json(mpk_action(SIM, body))
                return
            if path == "/api/routes":
                body = self.read_json()
                self.send_json({"routes": routes_set(SIM, body)})
                return
            if path == "/api/favorites/toggle":
                body = self.read_json()
                self.send_json(favorites_toggle(SIM, body))
                return
            if path == "/api/favorites/recent":
                body = self.read_json()
                self.send_json(favorites_recent(SIM, body))
                return
            if path == "/api/snapshots/save":
                body = self.read_json()
                self.send_json(snapshot_save(SIM, body))
                return
            if path == "/api/snapshots/load":
                body = self.read_json()
                self.send_json(snapshot_load(SIM, body))
                return
            if path == "/api/zs3/save":
                body = self.read_json()
                self.send_json(zs3_save(SIM, body))
                return
            if path == "/api/zs3/load":
                body = self.read_json()
                self.send_json(zs3_load(SIM, body))
                return
            if path == "/api/zs3/next":
                self.read_body()
                self.send_json(zs3_step(SIM, True))
                return
            if path == "/api/zs3/prev":
                self.read_body()
                self.send_json(zs3_step(SIM, False))
                return
            if path == "/api/decks/recovery/save":
                self.read_body()
                self.send_json(recovery_save(SIM))
                return
            if path == "/api/decks/recovery/restore":
                body = self.read_json()
                self.send_json(recovery_restore(SIM, body))
                return
            if path == "/api/setlist/add":
                body = self.read_json()
                self.send_json(setlist_add(SIM, body))
                return
            if path == "/api/setlist/remove":
                body = self.read_json()
                self.send_json(setlist_remove(SIM, body))
                return
            if path == "/api/setlist/move":
                body = self.read_json()
                self.send_json(setlist_move(SIM, body))
                return
            if path == "/api/setlist/load":
                body = self.read_json()
                self.send_json(setlist_load(SIM, body))
                return
            if path == "/api/setlist/next":
                self.read_body()
                self.send_json(setlist_step(SIM, True))
                return
            if path == "/api/setlist/prev":
                self.read_body()
                self.send_json(setlist_step(SIM, False))
                return
            if path == "/api/restore":
                body = self.read_json()
                self.send_json(restore_backup(SIM, body))
                return
            if path == "/api/seq/note":
                body = self.read_json()
                self.send_json(seq_note(SIM, body))
                return
            if path == "/api/seq/notes":
                body = self.read_json(allow_empty=True)
                self.send_json(seq_notes(SIM, body))
                return
            if path == "/api/seq/clear":
                body = self.read_json(allow_empty=True)
                self.send_json(seq_clear(SIM, body))
                return
            if path == "/api/seq/length":
                body = self.read_json()
                self.send_json(seq_length(SIM, body))
                return
            if path == "/api/seq/tempo":
                body = self.read_json()
                self.send_json(seq_tempo(SIM, body))
                return
            if path == "/api/seq/transport":
                body = self.read_json()
                action = body.get("action") if isinstance(body, dict) else None
                if not isinstance(action, str):
                    raise ApiError(400, "action is required")
                self.send_json(seq_transport(SIM, action))
                return
            if path == "/api/seq/scene/add":
                body = self.read_json(allow_empty=True)
                self.send_json(scene_add(SIM, body))
                return
            if path == "/api/seq/scene/duplicate":
                body = self.read_json()
                self.send_json(scene_duplicate(SIM, body))
                return
            if path == "/api/seq/scene/remove":
                body = self.read_json()
                self.send_json(scene_remove(SIM, body))
                return
            if path == "/api/seq/scene/rename":
                body = self.read_json()
                self.send_json(scene_rename(SIM, body))
                return
            if path == "/api/seq/scene/play":
                body = self.read_json(allow_empty=True)
                index = body.get("index")
                if isinstance(index, bool) or not isinstance(index, int):
                    raise ApiError(400, "index is required")
                self.send_json(play_scene(SIM, index))
                return
            if path == "/api/seq/scene/stop":
                self.read_body()
                view = stop_playback(SIM)
                self.send_json({"ok": True, "view": view})
                return
            if path == "/api/seq/undo":
                body = self.read_json()
                self.send_json(seq_undo_redo(SIM, body, False))
                return
            if path == "/api/seq/redo":
                body = self.read_json()
                self.send_json(seq_undo_redo(SIM, body, True))
                return
            if path == "/api/seq/timing":
                body = self.read_json(allow_empty=True)
                self.send_json(seq_set_timing(SIM, body))
                return
            if path == "/api/seq/record":
                body = self.read_json()
                self.send_json(seq_record(SIM, body))
                return
            if path == "/api/seq/arrangement":
                body = self.read_json()
                self.send_json(seq_arrangement_save(SIM, body))
                return
            if path == "/api/seq/arrangement/play":
                self.read_json(allow_empty=True)
                self.send_json(seq_arrangement_play(SIM))
                return
            if path == "/api/seq/arrangement/stop":
                self.read_body()
                self.send_json(seq_arrangement_stop(SIM))
                return
            self.send_error_json(404, "not found")


def main() -> None:
    server = ThreadingHTTPServer(("0.0.0.0", PORT), Handler)
    server.daemon_threads = True
    print(f"zynthian webui simulator listening on :{PORT} (public={PUBLIC})", flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()


if __name__ == "__main__":
    main()
