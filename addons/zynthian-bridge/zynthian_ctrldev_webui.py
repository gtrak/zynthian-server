# -*- coding: utf-8 -*-
# SPDX-License-Identifier: GPL-3.0-or-later
#
# Copyright (C) 2026 the zynthian-webui contributors
#
# Part of the zynthian-webui GPL addon (addons/zynthian-bridge/).  This driver
# runs inside the Zynthian UI process and subclasses Zynthian's own
# control-device base class (zyngine/ctrldev/zynthian_ctrldev_base.py), which
# is GPL-3.0-or-later - so it must be GPL-3.0-or-later too, not MIT like the
# zynthian-webui Rust server and web front end.  See ../../NOTICE.
# ******************************************************************************
# Zynthian Web UI bridge (ctrldev driver)
#
# The Rust server (zynthian-webui) speaks to this driver over SysEx on its
# virtual MIDI device, because Zynthian has no external state API: chain
# manager, engines, presets, effects and the mixer all live inside the UI
# process.  This driver is the one piece of Python we add (~300 lines) and it
# runs inside the existing Zynthian UI process - no extra service, no polling.
#
# Protocol
# --------
#   request :  SysEx  F0 7D <json utf-8> F7     (0x7D = non-commercial id)
#   replies :  the state snapshot file, rewritten after every command
#
# Commands
#   {"cmd":"state"}                                   refresh state file
#   {"cmd":"engines"}                                 engine catalogue (file)
#   {"cmd":"add_chain","engine":"ZY","preset":2,"midi_inputs":["webui:midi_out"]}
#   {"cmd":"remove_chain","chain_id":1}
#   {"cmd":"set_preset","chain_id":1,"index":5}       (or "name":"...")
#   {"cmd":"presets","chain_id":1}                    preset list (file)
#   {"cmd":"set_param","chain_id":1,"symbol":"cutoff","value":0.4}
#   {"cmd":"add_fx","chain_id":1,"engine":"JV/...","slot":1}
#   {"cmd":"remove_fx","chain_id":1,"proc_id":2}
#   {"cmd":"route","chain_id":1,"midi_inputs":["webui:midi_out"]}
#   {"cmd":"mixer","chain_id":1,"level":0.8,"balance":0.0,"mute":false,"solo":false}
#   {"cmd":"lp_own"}                                  take Launchpads away from Zynthian
#                                                      (unload built-in Launchpad driver +
#                                                      unroute from chains; idempotent)
#   {"cmd":"mpk_own"}                                 take MPK mini play away from Zynthian
#                                                      (unload built-in MPK driver +
#                                                      unroute from chains; idempotent)
#   {"cmd":"mpk_release"}                             return MPK mini play to Zynthian's
#                                                      router on service shutdown
#   {"cmd":"save_snapshot","path":"/tmp/x.zss"}       full snapshot incl. zynseq (issue 03 sync test)
#
# Snapshots + ZS3 (issue 06) - answered through a per-request response file
# /tmp/zynthian-webui/responses/resp-<id>.json (tagged with the request id)
# instead of rewriting the ~170 KB state.json:
#   {"cmd":"snapshot_list"}                            snapshots + current + ZS3 list
#   {"cmd":"snapshot_save","name":"song.zss","overwrite":false}
#                                                      full snapshot incl. zynseq; strict basename
#   {"cmd":"snapshot_load","name":"song.zss"}          restore a listed snapshot (or "dir/name.zss")
#   {"cmd":"zs3_list"}                                 ZS3 sub-snapshots of the current snapshot
#   {"cmd":"zs3_load","zs3_id":"zs3-1"}                restore a ZS3 ("zs3-0" = snapshot base state)
#                                                      (NB: "id" is the request tag, not the ZS3 id)
#   {"cmd":"zs3_next"} / {"cmd":"zs3_prev"}            step through the saved ZS3s
#   {"cmd":"zs3_save","title":"..."}                   store current state as a new ZS3 (in memory;
#                                                      persisted by the next snapshot_save)
# ******************************************************************************

import base64
import json
import logging
import os
import re
import time
import traceback

import zynautoconnect
from zyncoder.zyncore import lib_zyncore
from zyngine.ctrldev.zynthian_ctrldev_base import zynthian_ctrldev_base

STATE_DIR = "/tmp/zynthian-webui"
STATE_FILE = os.path.join(STATE_DIR, "state.json")
ENGINES_FILE = os.path.join(STATE_DIR, "engines.json")
PRESETS_FILE = os.path.join(STATE_DIR, "presets.json")
BANKS_FILE = os.path.join(STATE_DIR, "banks.json")
LOG_FILE = os.path.join(STATE_DIR, "driver.log")
RESPONSES_DIR = os.path.join(STATE_DIR, "responses")
# Decks survive a Zynthian UI restart: we own this little save file because
# Zynthian's own "last state" restore is broken on this box (zynseq UTF-8 bug).
# Topology only: midi_chan/title/engine per deck; live sound/mix state is
# derived from chain_manager every time.
DECKS_FILE = "/zynthian/zynthian-my-data/webui-decks.json"
# Hidden recovery snapshot: a real Zynthian .zss snapshot (chains/mixer/
# presets, sequences excluded on load) saved debounced after mutations.
RECOVERY_FILE = "/zynthian/zynthian-my-data/webui-deck-recovery.zss"
RECOVERY_INTERVAL = 2.0
RECOVERY_DIRTY_COMMANDS = (
    "add_chain", "remove_chain", "set_engine", "set_preset", "preset_step",
    "rename", "mixer", "set_param", "add_fx", "remove_fx", "focus", "route",
)

SNAPSHOT_DIR = "/zynthian/zynthian-my-data/snapshots"
# Internal snapshots Zynthian writes itself: never listed as user snapshots.
SNAPSHOT_RESERVED = ("last_state.zss", "recovery.zss")
# Strict user snapshot basename (no path separators, no '..').
SNAPSHOT_NAME_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9 ._-]{0,63}\.zss$")
SNAPSHOT_COMMANDS = ("snapshot_list", "snapshot_save", "snapshot_load",
                     "zs3_list", "zs3_load", "zs3_next", "zs3_prev", "zs3_save",
                     "deck_recovery_status", "deck_recovery_save", "deck_recovery_load")

SYSEX_MFR = 0x7D


class CmdError(Exception):
    """User-facing snapshot/ZS3 error.

    `kind` travels to the Rust server as `error_kind`: `validation`,
    `not_found` and `conflict` are client errors (HTTP 400); `internal` is a
    ctrldev failure (HTTP 502).
    """

    def __init__(self, message, kind="validation"):
        super().__init__(message)
        self.kind = kind


class zynthian_ctrldev_webui(zynthian_ctrldev_base):
    # Our JACK port carries the aliases "webui/WebUI" / "WebUI", so zynthian
    # derives dev_id "WebUI" for it (see src/jack.rs).
    dev_ids = ["WebUI", "webui:midi_out"]
    autoload_flag = True
    # Our device must keep reaching the chains: notes from the web keyboard
    # arrive on the same port as the control SysEx.
    unroute_from_chains = False
    driver_name = "WebUI"
    driver_description = "Zynthian Web UI (canvas instrument / MIDI bridge / VNC)"

    # ------------------------------------------------------------------ utils
    def clear_busy(self):
        """Drop the on-screen busy splash started by chain_manager/engines.
        Must be called explicitly between steps: engine set_preset/wait_busy
        spins forever if a previous start_busy is still pending."""
        try:
            self.state_manager.clear_busy()
        except Exception:
            pass

    def log(self, msg):
        # Engine/preset names can contain non-UTF-8 bytes; never let logging
        # itself raise (it would mask the real error).
        try:
            text = str(msg).encode("utf-8", "replace").decode("utf-8")
            line = "%s %s" % (time.strftime("%H:%M:%S"), text)
            logging.info("WEBUI: %s" % text)
            os.makedirs(STATE_DIR, exist_ok=True)
            with open(LOG_FILE, "a", encoding="utf-8", errors="replace") as f:
                f.write(line + "\n")
        except Exception:
            pass

    def write_json(self, path, data):
        os.makedirs(STATE_DIR, exist_ok=True)
        tmp = path + ".tmp"
        with open(tmp, "w") as f:
            json.dump(data, f)
        os.replace(tmp, path)

    # ------------------------------------------------------------------ setup
    def init(self):
        os.makedirs(STATE_DIR, exist_ok=True)
        self._init_ts = time.time()
        self._recovery_dirty = False
        self._recovery_last_save = time.time()
        self._recovery_saving = False
        self.managed = set()
        try:
            self.log("init izmip=%s dev_id=%s" % (self.idev, zynautoconnect.get_midi_in_devid(self.idev)))
        except Exception:
            pass
        try:
            # our device must reach the chains (notes + control SysEx), routed
            # by MIDI channel (MULTI), never by the active chain
            self.own_webui_input()
        except Exception as e:
            self.log("route self: %s" % e)
        # Launchpads are owned by the Rust Launchpad surface (issue 05): make
        # sure Zynthian's built-in Launchpad X driver is not attached and the
        # raw pads cannot double-trigger.  Idempotent; also re-run on demand
        # by the Rust server (it survives UI restarts).
        self.lp_own()
        # MPK mini play devices are owned by the Rust MPK profile (issue 017):
        # same deal - disable any built-in MPK driver, unroute the raw port so
        # the JACK realtime transform is the only path.
        self.mpk_own()
        self.respond()

    def end(self):
        pass

    # ------------------------------------------------------------- transport
    def midi_event(self, ev):
        if ev and ev[0] == 0xF0:
            self.handle_sysex(ev)
            return True  # consume: SysEx never goes to the chains
        return False  # let notes / CC through to the chains

    def handle_sysex(self, ev):
        try:
            body = bytes(ev[1:])
            if body and body[-1] == 0xF7:
                body = body[:-1]
            if not body or body[0] != SYSEX_MFR:
                return
            payload = body[1:]
            if payload[:1] == b"B":  # base64 (what the Rust server sends)
                payload = base64.b64decode(payload[1:])
            msg = json.loads(payload.decode("utf-8"))
        except Exception as e:
            self.log("bad sysex: %s len=%d head=%s" % (e, len(ev), bytes(ev[:40]).hex()))
            return
        try:
            self.dispatch(msg)
        except Exception as e:
            self.log("cmd %s failed: %s\n%s" % (msg.get("cmd"), e, traceback.format_exc()))
            if msg.get("cmd") in SNAPSHOT_COMMANDS:
                try:
                    self.write_snapshot_response(msg.get("cmd"), msg.get("id"),
                                                 error=str(e), error_kind="internal")
                except Exception:
                    pass
        finally:
            self.clear_busy()
            try:
                # Startup restore commands carry restore=true: the saved deck
                # file is the input to that restore, so NEVER rewrite it from
                # the partial chain set while it is being recreated.  A UI
                # restart races Zynthian's own half-restore; saving then used
                # to truncate the saved decks to whatever single chain was up.
                if not msg.get("restore") and msg.get("cmd") in (
                        "add_chain", "remove_chain", "set_engine", "rename"):
                    self.save_decks()
            except Exception as e:
                self.log("save_decks: %s" % e)
        try:
            if msg.get("cmd") in RECOVERY_DIRTY_COMMANDS:
                self._recovery_dirty = True
            self.maybe_save_recovery()
        except Exception as e:
            self.log("recovery save: %s" % e)
        # every command answers with fresh state, tagged with the request id
        # (lp_own/mpk_own/mpk_release are silent idempotent maintenance
        # commands: do not rewrite the state file for them; snapshot/ZS3
        # commands answer through their per-request response file - see
        # handle_snapshot_cmd()).
        if msg.get("cmd") in ("lp_own", "mpk_own", "mpk_release"):
            return
        if msg.get("cmd") in SNAPSHOT_COMMANDS:
            return
        try:
            self.respond(msg.get("cmd"), msg.get("id"))
        except Exception as e:
            self.log("state write failed: %s" % e)

    # ---------------------------------------------------------------- routing
    def reconcile_decks(self):
        """One-shot after UI start: our saved deck list is authoritative.

        Zynthian's own session restore (broken zynseq path) sometimes leaves
        extra half-built chains around; drop anything that isn't ours.
        """
        try:
            with open(DECKS_FILE) as f:
                decks = json.load(f).get("decks") or []
        except Exception:
            return
        if not decks:
            return
        cm = self.chain_manager
        managed = getattr(self, "managed", set())
        allowed = {(d.get("midi_chan"), d.get("engine")) for d in decks}
        adopted = set()
        dropped = False
        # One deck per channel: adopt at most one chain per saved deck key;
        # a duplicate lane from Zynthian's failed/late own restore is dropped
        # (even if a racing restore added it to `managed`).
        for cid, c in sorted(list(cm.chains.items())):
            if cid == 0:
                continue
            proc = self.synth_proc(c)
            key = (c.midi_chan, self.engine_key(proc) if proc is not None else None)
            if key in allowed and key not in adopted:
                adopted.add(key)
                managed.add(cid)
                self.managed = managed
                continue
            if proc is None:
                # half-built remnant: never useful
                pass
            try:
                self.log("reconcile: dropping stray chain %s (%s)" % (cid, key))
                cm.remove_chain(cid)
            except Exception:
                cm.chains.pop(cid, None)
            managed.discard(cid)
            dropped = True
        self.managed = {cid for cid in managed if cid in cm.chains}
        if not dropped:
            return
        try:
            cm.rebuild_optimisation_cache()
            zynautoconnect.autoconnect()
        except Exception:
            pass

    def dispatch(self, msg):
        cmd = msg.get("cmd")
        cm = self.chain_manager
        # Zynthian's own session restore can add half-built chains at any
        # point during UI start-up; keep dropping strays for the first minute.
        if time.time() - getattr(self, "_init_ts", 0) < 60:
            self.reconcile_decks()
        if cmd in ("state", "ping"):
            return
        if cmd == "engines":
            try:
                self.write_engines()
            except Exception as e:
                self.log("engines failed: %s" % e)
            return
        if cmd == "add_chain":
            return self.cmd_add_chain(msg, cm)
        if cmd == "set_engine":
            return self.cmd_set_engine(msg, cm)
        if cmd == "remove_chain":
            return self.cmd_remove_chain(msg, cm)
        if cmd == "rename":
            return self.cmd_rename(msg, cm)
        if cmd == "set_preset":
            return self.cmd_set_preset(msg, cm)
        if cmd == "presets":
            return self.cmd_presets(msg, cm)
        if cmd == "banks":
            return self.cmd_banks(msg, cm)
        if cmd == "focus":
            return self.cmd_focus(msg, cm)
        if cmd == "unroute":
            return self.cmd_unroute(msg, cm)
        if cmd == "follow":
            return self.cmd_follow(msg, cm)
        if cmd == "preset_step":
            return self.cmd_preset_step(msg, cm)
        if cmd == "set_param":
            return self.cmd_set_param(msg, cm)
        if cmd == "add_fx":
            return self.cmd_add_fx(msg, cm)
        if cmd == "remove_fx":
            return self.cmd_remove_fx(msg, cm)
        if cmd == "route":
            cm.set_chain_midi_inputs(msg["chain_id"], msg.get("midi_inputs") or None)
            zynautoconnect.request_midi_connect(True)
            return
        if cmd == "mixer":
            return self.cmd_mixer(msg, cm)
        if cmd == "lp_own":
            self.lp_own()
            return
        if cmd == "mpk_own":
            self.mpk_own()
            return
        if cmd == "mpk_release":
            self.mpk_release()
            return
        if cmd == "save_snapshot":
            return self.cmd_save_snapshot(msg)
        if cmd in SNAPSHOT_COMMANDS:
            return self.handle_snapshot_cmd(msg, cmd)
        self.log("unknown cmd %s" % cmd)

    # ------------------------------------------------------------------ state
    def respond(self, cmd=None, req_id=None):
        state = self.build_state(cmd)
        if req_id is not None:
            state["id"] = req_id
        self.write_json(STATE_FILE, state)

    def zmix_of(self, chain):
        try:
            proc = chain.zynmixer_proc
            return proc.zynmixer, proc.mixer_chan
        except Exception:
            return None, None

    # ------------------------------------------------------------ persistence
    def engine_key(self, proc):
        """A string add_processor() accepts: the engine_info key when we can
        find it (LV2 processors carry a URI in eng_code, which does not)."""
        eng = getattr(proc, "engine", None)
        try:
            cls = type(eng)
            name = getattr(eng, "name", None)
            for key, info in self.chain_manager.get_engine_info().items():
                if info.get("ENGINE") is cls and (info.get("NAME") == name or info.get("TITLE") == name):
                    return key
        except Exception:
            pass
        return getattr(proc, "eng_code", "ZY") or "ZY"

    def deck_record(self, chain):
        """Minimal deck topology record (live sound/mix state is not copied)."""
        proc = self.synth_proc(chain)
        return {
            "midi_chan": chain.midi_chan,
            "title": chain.get_title(),
            "engine": self.engine_key(proc) if proc else None,
        }

    def healthy_deck_records(self):
        """Minimal records for all healthy non-main chains, one per channel."""
        cm = self.chain_manager
        decks = []
        seen = set()
        for cid, c in sorted(cm.chains.items()):
            if cid == 0:
                continue
            if self.synth_proc(c) is None:
                continue  # broken/half-built chain - don't persist it
            key = c.midi_chan if c.midi_chan is not None else ("id", cid)
            if key in seen:
                continue
            seen.add(key)
            decks.append(self.deck_record(c))
        return decks

    def save_decks(self):
        """Persist the minimal deck topology; one record per MIDI channel.

        The saved mapping is a lane topology only (`midi_chan`, `title`,
        `engine`); preset/bank/FX/mixer state lives in Zynthian and is derived
        from chain_manager for `/api/state`.  The first chain id wins if a
        duplicate lane somehow exists.  Old files carrying extra fields are
        parsed leniently everywhere (only `midi_chan`/`engine` are read).
        """
        decks = self.healthy_deck_records()
        # keep the previous good file as a manual safety net (.bak)
        try:
            with open(DECKS_FILE, "rb") as src, open(DECKS_FILE + ".bak", "wb") as dst:
                dst.write(src.read())
        except OSError:
            pass
        self.write_json(DECKS_FILE, {"decks": decks})

    def cmd_unroute(self, msg, cm):
        """Disconnect a device from the chains at the router level (our bridge
        takes over its input) or re-route it."""
        iz = int(msg["zmip"])
        on = bool(msg.get("route", False))
        try:
            lib_zyncore.zmip_set_route_chains(iz, 1 if on else 0)
            self.log("unroute zmip=%s route=%s" % (iz, on))
        except Exception as e:
            self.log("unroute: %s" % e)

    def build_state(self, cmd=None):
        cm = self.chain_manager
        devices = []
        try:
            for iz in range(self.state_manager.get_num_midi_devs_in()):
                dev = zynautoconnect.devices_in[iz]
                if dev is None:
                    continue
                try:
                    uid = dev.aliases[0]
                    name = dev.aliases[1] if len(dev.aliases) > 1 else uid
                except Exception:
                    uid = getattr(dev, "name", "?")
                    name = uid
                devices.append({"zmip": iz, "uid": uid, "name": name})
        except Exception as e:
            self.log("device scan: %s" % e)

        chains = []
        for chain_id, chain in cm.chains.items():
            try:
                zmix, mchan = self.zmix_of(chain)
                mixer = {}
                if zmix is not None:
                    mixer = {
                        "chan": mchan,
                        "level": round(zmix.get_level(mchan), 4),
                        "balance": round(zmix.get_balance(mchan), 4),
                        "mute": bool(zmix.get_mute(mchan)),
                        "solo": bool(zmix.get_solo(mchan)),
                    }
                procs = []
                for slot_idx, slot in enumerate(chain.get_slots_by_type("MIDI Synth") or []):
                    for proc in slot:
                        procs.append(self.proc_info(proc, "synth", slot_idx))
                for slot_idx, slot in enumerate(chain.get_slots_by_type("Audio Effect") or []):
                    for proc in slot:
                        procs.append(self.proc_info(proc, "fx", slot_idx))
                chains.append({
                    "id": chain_id,
                    "title": chain.get_title() or chain.get_name(),
                    "midi_chan": chain.midi_chan,
                    "midi_inputs": list(chain.midi_in or []),
                    "type": chain.get_type(),
                    "mixer": mixer,
                    "processors": procs,
                })
            except Exception as e:
                self.log("chain %s: %s" % (chain_id, e))

        try:
            active_chain = cm.get_active_chain()
            active_chain_id = active_chain.chain_id if active_chain is not None else None
        except Exception as e:
            self.log("active_chain_id: %s" % e)
            active_chain_id = None

        return {
            "ts": time.time(),
            "cmd": cmd,
            "id": None,
            "zmip": self.idev,
            "devices": devices,
            "chains": chains,
            "active_chain": cm.get_active_chain_index(),
            "active_chain_id": active_chain_id,
        }

    def proc_info(self, proc, kind, slot):
        try:
            ctrls = []
            for sym, zc in proc.controllers_dict.items():
                try:
                    if getattr(zc, "not_on_gui", False):
                        continue
                    ctrls.append({
                        "symbol": sym,
                        "name": zc.name,
                        "group": zc.group_name,
                        "value": zc.value,
                        "min": zc.value_min,
                        "max": zc.value_max,
                        "default": zc.value_default,
                        "toggle": bool(zc.is_toggle),
                        "labels": zc.labels,
                    })
                except Exception:
                    pass
            return {
                "id": proc.id,
                "kind": kind,
                "slot": slot,
                "name": proc.get_name(),
                "eng_code": getattr(proc, "eng_code", None),
                "bank": proc.get_bank_name(),
                "preset": proc.get_preset_name(),
                "preset_index": proc.get_preset_index(),
                "bypassed": proc.is_bypassed() if hasattr(proc, "is_bypassed") else False,
                "controllers": ctrls,
            }
        except Exception as e:
            self.log("proc info: %s" % e)
            return {"id": getattr(proc, "id", -1), "kind": kind, "error": str(e)}

    # --------------------------------------------------------------- catalog
    def write_engines(self):
        info = self.chain_manager.get_engine_info()
        out = []
        for code, ei in info.items():
            try:
                if not ei.get("ENABLED", False):
                    continue
                out.append({
                    "code": code,
                    "name": ei.get("NAME") or ei.get("TITLE") or code,
                    "type": ei.get("TYPE"),
                    "cat": ei.get("CAT"),
                    "quality": ei.get("QUALITY"),
                    "complex": ei.get("COMPLEX"),
                    "descr": ei.get("DESCR"),
                })
            except Exception:
                pass
        self.write_json(ENGINES_FILE, {"ts": time.time(), "engines": out})
        self.log("engines written: %d" % len(out))

    def synth_proc(self, chain):
        for slot in chain.get_slots_by_type("MIDI Synth") or []:
            for p in slot:
                return p
        return None

    def cmd_presets(self, msg, cm):
        chain = cm.get_chain(msg["chain_id"])
        proc = self.synth_proc(chain) if chain else None
        if proc is None:
            self.log("presets: no processor for chain %s" % msg.get("chain_id"))
            return
        if not proc.bank_list:
            proc.get_bank_list()
        bank_index = int(msg.get("bank", 0))
        binfos = proc.bank_list or []
        if bank_index < 0 or bank_index >= len(binfos):
            bank_index = 0
        preset_list = []
        if binfos:
            bank_info = binfos[bank_index]
            try:
                raw = proc.engine.get_preset_list(bank_info, proc)
            except Exception as e:
                self.log("presets: %s" % e)
                raw = []
            for i, preset in enumerate(raw or []):
                try:
                    preset_list.append({
                        "index": i,
                        "id": preset[1] if len(preset) > 1 else None,
                        "name": preset[2] if len(preset) > 2 else str(preset),
                    })
                except Exception:
                    pass
        self.write_json(PRESETS_FILE, {
            "ts": time.time(),
            "id": msg.get("id"),
            "chain_id": msg["chain_id"],
            "processor": proc.get_name(),
            "bank": bank_index,
            "presets": preset_list,
        })

    def cmd_banks(self, msg, cm):
        chain = cm.get_chain(msg["chain_id"])
        proc = self.synth_proc(chain) if chain else None
        if proc is None:
            return
        banks = []
        for i, b in enumerate(proc.get_bank_list() or []):
            try:
                banks.append({"index": i, "name": b[2] if len(b) > 2 else str(b)})
            except Exception:
                pass
        self.write_json(BANKS_FILE, {
            "ts": time.time(),
            "id": msg.get("id"),
            "chain_id": msg["chain_id"],
            "processor": proc.get_name(),
            "banks": banks,
        })

    def cmd_focus(self, msg, cm):
        cm.set_active_chain_by_id(msg["chain_id"])
        # The Launchpad plays its armed deck by MIDI channel: changing the web
        # UI's focused deck (active chain) must not make our virtual input
        # follow the active chain.
        self.own_webui_input()

    def cmd_follow(self, msg, cm):
        """Per-device (zmip given) or global: hardware input plays the focused
        deck instead of routing by MIDI channel (Zynthian active-chain mode)."""
        on = bool(msg.get("on", True))
        zmip = msg.get("zmip")
        rng = [int(zmip)] if zmip is not None else range(self.state_manager.get_num_midi_devs_in())
        for iz in rng:
            if iz == self.idev:
                continue  # the WebUI output routes by MIDI channel (MULTI) only
            try:
                lib_zyncore.zmip_set_flag_active_chain(iz, on)
            except Exception as e:
                self.log("follow %s: %s" % (iz, e))

    def cmd_preset_step(self, msg, cm):
        chain = cm.get_chain(msg["chain_id"])
        proc = self.synth_proc(chain) if chain else None
        if proc is None:
            return
        proc.load_preset_list()
        n = len(proc.preset_list or [])
        if not n:
            return
        step = int(msg.get("step", 1))
        idx = (proc.get_preset_index() + step) % n
        proc.set_preset(idx, set_engine=True, force_set_engine=True)

    # --------------------------------------------------------------- actions
    def cmd_add_chain(self, msg, cm):
        engine = msg.get("engine") or "ZY"
        midi_chan = msg.get("midi_chan")
        if midi_chan is None:
            # first MIDI channel not used by another chain: one deck, one channel
            used = {c.midi_chan for c in cm.chains.values() if c.midi_chan is not None}
            midi_chan = next((ch for ch in range(16) if ch not in used), 0)
        chain_id = cm.add_chain(None, midi_chan, False, False, None, fast_refresh=True)
        if chain_id is None:
            self.log("add_chain: failed for %s" % engine)
            return
        if not hasattr(self, "managed"):
            self.managed = set()
        self.managed.add(chain_id)
        proc = cm.add_processor(chain_id, engine)
        chain = cm.get_chain(chain_id)
        if proc is not None and proc.type in ("MIDI Synth", "Audio Generator", "Special"):
            cm.add_processor(chain_id, "MI")  # audio mixer channel strip
        cm.rebuild_optimisation_cache()
        zynautoconnect.request_audio_connect(True)
        zynautoconnect.request_midi_connect(True)
        if proc and "preset" in msg:
            try:
                if isinstance(msg["preset"], str):
                    proc.set_preset_by_name(msg["preset"])
                else:
                    proc.set_preset(int(msg["preset"]))
            except Exception as e:
                self.log("add_chain: preset failed: %s" % e)
        if msg.get("midi_inputs") is not None:
            cm.set_chain_midi_inputs(chain_id, msg["midi_inputs"])
        if msg.get("title"):
            cm.set_chain_title(chain_id, msg["title"])
        cm.set_active_chain_by_id(chain_id)
        self.clear_busy()
        # Full autoconnect: the fast refresh request alone often leaves the
        # engine's audio outputs unconnected (silent deck after a restore).
        try:
            zynautoconnect.autoconnect()
        except Exception as e:
            self.log("autoconnect: %s" % e)
        self.log("add_chain: %s -> chain %s" % (engine, chain_id))

    def cmd_set_engine(self, msg, cm):
        """Replace the synth processor of a chain with another engine."""
        chain = cm.get_chain(msg["chain_id"])
        if not chain:
            return
        old = self.synth_proc(chain)
        slot = chain.get_slot(old) if old else None
        proc = cm.add_processor(chain["chain_id"] if False else msg["chain_id"], msg["engine"], slot)
        if proc is None:
            self.log("set_engine: failed %s" % msg.get("engine"))
            return
        if old is not None:
            cm.remove_processor(msg["chain_id"], old)
        chain.rebuild_graph()
        try:
            zynautoconnect.autoconnect()
        except Exception as e:
            self.log("autoconnect: %s" % e)
        if msg.get("preset") is not None:
            proc.set_preset(int(msg["preset"]))
        self.log("set_engine: %s -> chain %s (proc %s)" % (msg["engine"], msg["chain_id"], proc.id))

    def cmd_remove_chain(self, msg, cm):
        cid = msg["chain_id"]
        try:
            cm.remove_chain(cid)
            try:
                self.managed.discard(cid)
            except Exception:
                pass
        except Exception as e:
            # a chain with a half-built processor (engine None) can make
            # rebuild_midi_graph raise; drop it from the map anyway
            self.log("remove_chain fallback: %s" % e)
            cm.chains.pop(cid, None)
            try:
                cm.rebuild_optimisation_cache()
            except Exception:
                pass
        try:
            zynautoconnect.autoconnect()
        except Exception as e:
            self.log("autoconnect: %s" % e)

    def cmd_rename(self, msg, cm):
        cid = msg.get("chain_id")
        chain = cm.get_chain(cid)
        if not chain:
            return
        title = msg.get("title")
        if title is not None:
            title = str(title).strip()[:64] or None
        cm.set_chain_title(cid, title)
        self.log("rename: chain %s -> %r" % (cid, title))

    def cmd_set_preset(self, msg, cm):
        chain = cm.get_chain(msg["chain_id"])
        if not chain:
            return
        proc = self.synth_proc(chain)
        if proc is None:
            return
        if "bank" in msg:
            proc.get_bank_list()
            b = int(msg["bank"])
            if 0 <= b < len(proc.bank_list or []):
                # like the GUI: tell the engine about the bank as well
                proc.set_bank(b, set_engine=True)
        proc.load_preset_list()
        # NB: "id" is the request tag added by the Rust server, so a preset id
        # travels as "preset_id".
        if "name" in msg:
            r = proc.set_preset_by_name(msg["name"], force_set_engine=True)
        elif "preset_id" in msg:
            r = proc.set_preset_by_id(msg["preset_id"], force_set_engine=True)
        else:
            r = proc.set_preset(int(msg["index"]), set_engine=True, force_set_engine=True)
        self.clear_busy()
        self.log("set_preset: index=%s -> %r (now %r)" % (msg.get("index"), r, proc.get_preset_name()))

    def cmd_set_param(self, msg, cm):
        chain = cm.get_chain(msg["chain_id"])
        if not chain:
            return
        want_id = msg.get("proc_id")
        for slot in chain.get_slots_by_type("MIDI Synth") + chain.get_slots_by_type("Audio Effect"):
            for proc in slot:
                if want_id is not None and proc.id != want_id:
                    continue
                zc = proc.controllers_dict.get(msg["symbol"])
                if zc is not None:
                    zc.set_value(msg["value"])
                    return
        self.log("set_param: %s not found" % msg.get("symbol"))

    def cmd_add_fx(self, msg, cm):
        proc = cm.add_processor(msg["chain_id"], msg["engine"], msg.get("slot"))
        if proc:
            zynautoconnect.request_audio_connect(True)
            self.log("add_fx: %s -> chain %s proc %s" % (msg["engine"], msg["chain_id"], proc.id))

    def cmd_remove_fx(self, msg, cm):
        chain = cm.get_chain(msg["chain_id"])
        if not chain:
            return
        for proc in list(chain.get_processors()):
            if proc.id == msg["proc_id"]:
                cm.remove_processor(msg["chain_id"], proc)
                zynautoconnect.request_audio_connect(True)
                return

    def cmd_save_snapshot(self, msg):
        """Save a full Zynthian snapshot (includes zynseq state) to msg["path"].

        Test/debug helper for the issue-03 sync proof: state_manager.get_state()
        refreshes zynseq through the Python shim, so the resulting snapshot
        proves the native UI reads the shared engine state.  Paths are limited
        to /tmp/ and the snapshots directory so this cannot overwrite other
        files; `extra_data` adds the live tempo-controller value as a probe.
        """
        path = os.path.abspath(str(msg.get("path") or ""))
        allowed = (path.startswith("/tmp/") or
                   path.startswith("/zynthian/zynthian-my-data/snapshots/"))
        if not allowed:
            self.log("save_snapshot refused path %r" % path)
            return
        os.makedirs(os.path.dirname(path), exist_ok=True)
        probe = {
            "webui_probe": {
                "zynseq_tempo_controller": self.state_manager.zynseq.zctrl_tempo.value,
            }
        }
        ok = self.state_manager.save_snapshot(path, probe)
        self.log("save_snapshot %s -> %s" % (path, ok))

    # ------------------------------------------------------- snapshots / ZS3
    # ------------------------------------------------------------ deck recovery
    def deck_recovery_status(self):
        """Status of the hidden recovery snapshot + live healthy deck count."""
        exists = False
        size = 0
        modified = None
        try:
            st = os.stat(RECOVERY_FILE)
            exists = True
            size = int(st.st_size)
            modified = float(st.st_mtime)
        except OSError:
            pass
        decks = 0
        try:
            decks = len(self.healthy_deck_records())
        except Exception as e:
            self.log("deck_recovery_status decks: %s" % e)
        return {
            "path": RECOVERY_FILE,
            "exists": exists,
            "size": size,
            "modified": modified,
            "decks": decks,
        }

    def save_recovery_snapshot(self, force=False, reason="auto"):
        """Save the hidden recovery snapshot from the live state.

        Debounced unless `force`; skipped while another save is running.
        `state_manager.last_snapshot_fpath` is preserved around the save so
        the hidden file never becomes the snapshot UI's current snapshot.
        """
        if getattr(self, "_recovery_saving", False):
            return False
        if not force:
            if not getattr(self, "_recovery_dirty", False):
                return False
            if time.time() - getattr(self, "_recovery_last_save", 0) < RECOVERY_INTERVAL:
                return False
        self._recovery_saving = True
        sm = self.state_manager
        tmp = RECOVERY_FILE + ".tmp"
        prev = getattr(sm, "last_snapshot_fpath", "")
        ok = False
        try:
            os.makedirs(os.path.dirname(RECOVERY_FILE), exist_ok=True)
            try:
                saved = sm.save_snapshot(tmp)
                if not saved:
                    raise RuntimeError("save_snapshot returned false")
                os.replace(tmp, RECOVERY_FILE)
                ok = True
            finally:
                try:
                    sm.last_snapshot_fpath = prev
                except Exception:
                    pass
        except Exception as e:
            self.log("recovery snapshot failed (%s): %s" % (reason, e))
        finally:
            if not ok:
                try:
                    if os.path.exists(tmp):
                        os.remove(tmp)
                except OSError:
                    pass
            self._recovery_saving = False
        if ok:
            self._recovery_dirty = False
            self._recovery_last_save = time.time()
            try:
                self.save_decks()
            except Exception as e:
                self.log("recovery save_decks: %s" % e)
            if reason not in ("auto", "debounce"):
                self.log("recovery snapshot saved (%s)" % reason)
            return True
        return False

    def maybe_save_recovery(self):
        if getattr(self, "_recovery_dirty", False) and (
                time.time() - getattr(self, "_recovery_last_save", 0) >= RECOVERY_INTERVAL):
            self.save_recovery_snapshot(force=False, reason="debounce")

    def deck_recovery_load_cmd(self):
        """Restore the hidden recovery snapshot (chains/mixer/presets only).

        `load_sequences=False` leaves zynseq scenes untouched.  The hidden
        file is never listed as a user snapshot; `last_snapshot_fpath` is
        preserved so the snapshot UI keeps its current snapshot.
        """
        path = RECOVERY_FILE
        if not os.path.exists(path):
            raise CmdError("no deck recovery snapshot", "not_found")
        root = os.path.realpath(os.path.dirname(path))
        expected = os.path.join(root, os.path.basename(path))
        real = os.path.realpath(path)
        if os.path.islink(path) or real != expected or not os.path.isfile(path):
            raise CmdError("invalid deck recovery snapshot path")
        sm = self.state_manager
        prev_snapshot = getattr(sm, "last_snapshot_fpath", "")
        prev_tempo = None
        prev_phrase = None
        try:
            prev_tempo = float(sm.zynseq.get_tempo())
        except Exception:
            pass
        try:
            prev_phrase = int(getattr(sm.zynseq, "phrase", 0))
        except Exception:
            prev_phrase = None
        try:
            state = sm.load_snapshot(path, load_chains=True, load_sequences=False)
        except Exception as e:
            self.log("deck_recovery_load: %s" % e)
            state = None
        finally:
            try:
                sm.last_snapshot_fpath = prev_snapshot
            except Exception:
                pass
        if state is None:
            raise CmdError("load_snapshot failed for deck recovery snapshot", "internal")
        # Loading the snapshot's zs3-0 state also touches the sequence tempo
        # controller / selected phrase via the restored chains; sequences are
        # meant to be untouched (load_sequences=False), so restore them.
        if prev_tempo is not None:
            try:
                sm.set_tempo(prev_tempo)
            except Exception as e:
                self.log("deck_recovery_load tempo restore: %s" % e)
        if prev_phrase is not None:
            try:
                sm.zynseq.select_phrase(prev_phrase, True)
            except Exception as e:
                self.log("deck_recovery_load phrase restore: %s" % e)
        cm = self.chain_manager
        self.managed = {cid for cid in cm.chains if cid != 0}
        self.lp_own()
        self.mpk_own()
        self.own_webui_input()
        try:
            self.save_decks()
        except Exception as e:
            self.log("save_decks after deck_recovery_load: %s" % e)
        self._recovery_dirty = False
        self.log("deck_recovery_load -> ok")
        data = self.deck_recovery_status()
        data["loaded"] = True
        return data, True

    def write_snapshot_response(self, cmd, req_id, data=None, error=None, error_kind=None):
        """Write one snapshot/ZS3 reply to its own per-request response file.

        `state.json` is ~170 KB and is rewritten for every high-frequency
        command; snapshot/ZS3 answers instead go to
        `/tmp/zynthian-webui/responses/resp-<id>.json` (tagged with the request
        id, atomically replaced).  The Rust server polls only the file for its
        own id, so concurrent commands cannot lose each other's reply.
        """
        try:
            os.makedirs(RESPONSES_DIR, exist_ok=True)
            if req_id is not None:
                safe_id = re.sub(r"[^0-9A-Za-z_-]", "", str(req_id)) or "none"
            else:
                safe_id = "none"
            path = os.path.join(RESPONSES_DIR, "resp-%s.json" % safe_id)
            doc = {"ts": time.time(), "id": req_id, "cmd": cmd}
            if error is None:
                doc["ok"] = True
                doc["data"] = data if data is not None else {}
            else:
                doc["ok"] = False
                doc["error"] = str(error)
                doc["error_kind"] = error_kind or "internal"
            tmp = path + ".tmp"
            with open(tmp, "w") as f:
                json.dump(doc, f)
            os.replace(tmp, path)
            # drop replies of requests the server gave up on (timed out)
            cutoff = time.time() - 300
            for name in os.listdir(RESPONSES_DIR):
                p = os.path.join(RESPONSES_DIR, name)
                try:
                    if os.path.getmtime(p) < cutoff:
                        os.remove(p)
                except OSError:
                    pass
        except Exception as e:
            self.log("write response failed: %s" % e)

    def handle_snapshot_cmd(self, msg, cmd):
        req_id = msg.get("id")
        try:
            data, refresh_state = self.snapshot_dispatch(msg, cmd)
        except CmdError as e:
            self.write_snapshot_response(cmd, req_id, error=str(e), error_kind=e.kind)
            return
        except Exception as e:
            self.log("cmd %s failed: %s\n%s" % (cmd, e, traceback.format_exc()))
            self.write_snapshot_response(cmd, req_id, error=str(e), error_kind="internal")
            return
        if refresh_state:
            # load-type commands change chains/modes: keep /api/state fresh
            try:
                self.respond(cmd, req_id)
            except Exception as e:
                self.log("state write failed: %s" % e)
        self.write_snapshot_response(cmd, req_id, data=data)

    def snapshot_dispatch(self, msg, cmd):
        """Returns (data, refresh_state_json)."""
        if cmd in ("snapshot_list", "zs3_list"):
            return self.snapshot_view(), False
        if cmd == "snapshot_save":
            return self.snapshot_save(msg), False
        if cmd == "snapshot_load":
            return self.snapshot_load_cmd(msg)
        if cmd == "zs3_save":
            return self.zs3_save(msg), False
        if cmd == "zs3_load":
            return self.zs3_load_cmd(msg)
        if cmd == "zs3_next":
            return self.zs3_step(True)
        if cmd == "zs3_prev":
            return self.zs3_step(False)
        if cmd == "deck_recovery_status":
            return self.deck_recovery_status(), False
        if cmd == "deck_recovery_save":
            if not self.save_recovery_snapshot(force=True, reason="manual"):
                raise CmdError("could not save deck recovery snapshot", "internal")
            data = self.deck_recovery_status()
            data["saved"] = True
            return data, False
        if cmd == "deck_recovery_load":
            return self.deck_recovery_load_cmd()
        raise CmdError("unknown snapshot command %s" % cmd)

    def snapshot_root(self):
        return os.path.realpath(SNAPSHOT_DIR)

    def list_snapshots(self):
        """User-visible `.zss` snapshots under the snapshots root.

        Top-level files plus one level of subdirectories (e.g. `000-Factory`)
        listed as `dir/name.zss`; hidden entries (`.backup`), the internal
        `last_state.zss` / `recovery.zss` and symlinks escaping the root are
        excluded.
        """
        root = self.snapshot_root()
        out = []
        try:
            entries = sorted(os.listdir(root))
        except OSError:
            return out
        for entry in entries:
            if entry.startswith("."):
                continue
            path = os.path.join(root, entry)
            if os.path.islink(path):
                continue  # never list symlinks (load rejects them too)
            if os.path.isdir(path):
                try:
                    subs = sorted(os.listdir(path))
                except OSError:
                    continue
                for sub in subs:
                    if sub.startswith(".") or not sub.lower().endswith(".zss"):
                        continue
                    real = os.path.realpath(os.path.join(path, sub))
                    if real.startswith(root + os.sep) and os.path.isfile(real):
                        out.append(entry + "/" + sub)
            elif entry.lower().endswith(".zss") and entry not in SNAPSHOT_RESERVED:
                real = os.path.realpath(path)
                if real.startswith(root + os.sep) and os.path.isfile(real):
                    out.append(entry)
        return sorted(out)

    def current_snapshot_name(self):
        fpath = getattr(self.state_manager, "last_snapshot_fpath", "") or ""
        if not fpath:
            return None
        root = self.snapshot_root()
        real = os.path.realpath(fpath)
        if real.startswith(root + os.sep):
            return os.path.relpath(real, root)
        return os.path.basename(fpath)

    def zs3_view(self):
        """ZS3 list for the current snapshot: ids/titles/index + current id.

        `get_zs3_ids()` is the ordered list stepping walks and excludes
        `zs3-0` (the state the snapshot itself was saved in); `last_zs3_id` is
        the current ZS3 (None = the snapshot's base state `zs3-0`).
        """
        sm = self.state_manager
        try:
            ids = list(sm.get_zs3_ids())
        except Exception:
            try:
                ids = [zid for zid in sm.zs3.keys() if zid != "zs3-0"]
            except Exception:
                ids = []
        items = []
        for index, zid in enumerate(ids):
            try:
                title = sm.get_zs3_title(zid)
            except Exception:
                title = zid
            items.append({"id": zid, "title": title, "index": index})
        current = getattr(sm, "last_zs3_id", None)
        if current == "zs3-0":
            current = None
        return items, current

    def snapshot_view(self):
        zs3, current_zs3 = self.zs3_view()
        return {
            "snapshots": self.list_snapshots(),
            "current": self.current_snapshot_name(),
            "zs3": zs3,
            "current_zs3": current_zs3,
        }

    def snapshot_save(self, msg):
        """Save the full state (incl. zynseq via the shim) under a strict name."""
        name = msg.get("name")
        if not isinstance(name, str):
            raise CmdError("name must be a string")
        name = name.strip()
        if (not SNAPSHOT_NAME_RE.match(name) or ".." in name or "/" in name or
                "\\" in name or os.path.basename(name) != name):
            raise CmdError("invalid snapshot name: use a basename matching "
                           "[A-Za-z0-9][A-Za-z0-9 ._-]{0,63}.zss (no '/', no '..')")
        if name in SNAPSHOT_RESERVED:
            raise CmdError("'%s' is a reserved internal snapshot name" % name)
        root = self.snapshot_root()
        path = os.path.join(root, name)
        if os.path.islink(path):
            raise CmdError("invalid snapshot path (symlink)")
        real = os.path.realpath(path)
        if os.path.dirname(real) != root:
            raise CmdError("invalid snapshot path")
        overwrite = bool(msg.get("overwrite", False))
        if os.path.exists(path) and not overwrite:
            raise CmdError("snapshot '%s' already exists (set overwrite: true)" % name,
                           "conflict")
        ok = self.state_manager.save_snapshot(path)
        if not ok:
            raise CmdError("save_snapshot failed (see the Zynthian journal)", "internal")
        self.log("snapshot_save %s -> ok" % name)
        data = self.snapshot_view()
        data["saved"] = name
        return data

    def resolve_listed_snapshot(self, name):
        if not isinstance(name, str):
            raise CmdError("name must be a string")
        name = name.strip()
        if not name:
            raise CmdError("name is required")
        if name not in self.list_snapshots():
            raise CmdError("unknown snapshot '%s'" % name, "not_found")
        root = self.snapshot_root()
        raw = os.path.join(root, name)
        real = os.path.realpath(raw)
        if (not real.startswith(root + os.sep) or not os.path.isfile(real) or
                os.path.islink(raw)):
            raise CmdError("invalid snapshot path")
        return name, real

    def snapshot_load_cmd(self, msg):
        """Restore a listed snapshot via state_manager.load_snapshot().

        The loaded snapshot's chains are adopted as ours (deck persistence +
        start-up reconciler), and the WebUI zmip mode / Launchpad ownership
        are re-asserted because the restore runs set_midi_capture_state()
        (`reset_midi_in_dev_all()` when absent) and can re-load Zynthian's
        built-in Launchpad driver.
        """
        name, path = self.resolve_listed_snapshot(msg.get("name"))
        state = self.state_manager.load_snapshot(path)
        if state is None:
            raise CmdError("load_snapshot failed for '%s' (see the Zynthian journal)" % name,
                           "internal")
        cm = self.chain_manager
        self.managed = {cid for cid in cm.chains if cid != 0}
        self.lp_own()
        try:
            self.save_decks()
        except Exception as e:
            self.log("save_decks after snapshot_load: %s" % e)
        self._recovery_dirty = True
        try:
            self.save_recovery_snapshot(force=True, reason="snapshot_load")
        except Exception as e:
            self.log("recovery save after snapshot_load: %s" % e)
        self.log("snapshot_load %s -> ok" % name)
        data = self.snapshot_view()
        data["loaded"] = name
        return data, True

    def zs3_save(self, msg):
        """Store the current state as a new ZS3 in the current snapshot's table."""
        title = msg.get("title")
        if title is not None and not isinstance(title, str):
            raise CmdError("title must be a string")
        title = title.strip() if isinstance(title, str) else None
        if not title:
            title = None
        if title is not None and len(title) > 120:
            raise CmdError("title too long (max 120 characters)")
        sm = self.state_manager
        zs3_map = getattr(sm, "zs3", None)
        if not isinstance(zs3_map, dict):
            raise CmdError("state manager has no ZS3 table", "internal")
        if "zs3-0" not in zs3_map:
            # save_zs3() derives the new id from get_next_zs3_index(): with an
            # empty table that is 0, i.e. the reserved base-state slot
            # `zs3-0`, which get_zs3_ids() hides.  Make sure the base state
            # exists first (the same thing get_state() does before a save).
            sm.save_zs3("zs3-0", "Last state")
        index = sm.get_next_zs3_index()
        sm.save_zs3(None, title)
        new_id = getattr(sm, "last_zs3_id", None)
        if not new_id or new_id not in sm.zs3:
            raise CmdError("save_zs3 did not create a ZS3 entry", "internal")
        stored_title = sm.get_zs3_title(new_id)
        self.log("zs3_save %s (%r) -> ok" % (new_id, stored_title))
        data = self.snapshot_view()
        data["saved_zs3"] = new_id
        data["title"] = stored_title
        data["index"] = index
        return data

    def zs3_load_cmd(self, msg):
        # "id" is the request tag added by the Rust server (a number), so the
        # ZS3 id travels as "zs3_id"; accept a string "id" for raw SysEx calls.
        zid = msg.get("zs3_id")
        if zid is None and isinstance(msg.get("id"), str):
            zid = msg.get("id")
        if not isinstance(zid, str) or not zid:
            raise CmdError("zs3_id must be a non-empty string")
        sm = self.state_manager
        zs3_map = getattr(sm, "zs3", {}) or {}
        if zid not in zs3_map:
            raise CmdError("unknown ZS3 '%s'" % zid, "not_found")
        ok = sm.load_zs3(zid)
        if not ok:
            raise CmdError("load_zs3 failed for '%s'" % zid, "internal")
        self.lp_own()
        try:
            self.save_decks()
        except Exception as e:
            self.log("save_decks after zs3_load: %s" % e)
        self._recovery_dirty = True
        try:
            self.save_recovery_snapshot(force=True, reason="zs3_load")
        except Exception as e:
            self.log("recovery save after zs3_load: %s" % e)
        self.log("zs3_load %s -> ok" % zid)
        data = self.snapshot_view()
        data["loaded_zs3"] = zid
        data["changed"] = True
        return data, True

    def zs3_step(self, forward):
        """load_next_zs3() / load_prev_zs3() (non-cycling: the ends report changed=False)."""
        sm = self.state_manager
        try:
            ids = list(sm.get_zs3_ids())
        except Exception:
            ids = []
        if not ids:
            data = self.snapshot_view()
            data["changed"] = False
            data["message"] = "no ZS3 saved"
            return data, False
        ok = sm.load_next_zs3() if forward else sm.load_prev_zs3()
        if not ok:
            data = self.snapshot_view()
            data["changed"] = False
            data["message"] = ("already at the last ZS3" if forward
                               else "already at the first ZS3")
            return data, False
        self.lp_own()
        try:
            self.save_decks()
        except Exception as e:
            self.log("save_decks after zs3 step: %s" % e)
        self._recovery_dirty = True
        try:
            self.save_recovery_snapshot(force=True, reason="zs3_step")
        except Exception as e:
            self.log("recovery save after zs3 step: %s" % e)
        cur = getattr(sm, "last_zs3_id", None)
        self.log("zs3_%s -> %s" % ("next" if forward else "prev", cur))
        data = self.snapshot_view()
        data["changed"] = True
        data["loaded_zs3"] = cur
        return data, True

    def own_webui_input(self):
        """Keep our virtual MIDI input routed to the chains in MULTI mode.

        `reset_midi_in_dev_all()` (snapshot/reset restore) and `cmd_follow`
        can flip every zmip to ACTI (active-chain) mode.  Our output carries
        both the browser keyboard and the Launchpad RT transform, whose
        channel is the Launchpad's *armed deck* (independent of the focused
        deck), so the WebUI input must always route by MIDI channel.
        """
        try:
            lib_zyncore.zmip_set_flag_active_chain(self.idev, 0)
        except Exception as e:
            self.log("own_webui_input mode: %s" % e)
        try:
            lib_zyncore.zmip_set_route_chains(self.idev, 1)
        except Exception as e:
            self.log("own_webui_input route: %s" % e)

    def lp_own(self):
        """Take every Launchpad away from Zynthian (idempotent).

        Zynthian's built-in `zynthian_ctrldev_launchpad_x` autoloads on the
        Launchpad X and drives the DAW Session layout, which conflicts with
        our hardware-first surface.  Unload it with disable=True through the
        ctrldev manager API and unroute the raw device from the chain router
        (`zmip_set_route_chains(iz, 0)`) so its pads cannot double-trigger;
        the Rust bridge owns the Launchpad and emits the intended notes.
        Called from init() and periodically by the Rust server so a UI
        restart or hotplug cannot leave the built-in driver attached.
        """
        mgr = self.state_manager.ctrldev_manager
        try:
            ndevs = self.state_manager.get_num_midi_devs_in()
        except Exception:
            ndevs = 0
        for iz in range(ndevs):
            try:
                devid = zynautoconnect.get_midi_in_devid(iz) or ""
            except Exception:
                devid = ""
            if "launchpad" not in devid.lower():
                continue
            drv = mgr.drivers.get(iz)
            if drv is not None and "launchpad" in type(drv).__name__.lower():
                try:
                    mgr.unload_driver(iz, True)
                    self.log("lp_own: disabled built-in %s on zmip %s (%s)" %
                             (type(drv).__name__, iz, devid))
                except Exception as e:
                    self.log("lp_own unload zmip %s: %s" % (iz, e))
            try:
                lib_zyncore.zmip_set_route_chains(iz, 0)
            except Exception as e:
                self.log("lp_own unroute zmip %s: %s" % (iz, e))
        self.own_webui_input()

    def mpk_own(self):
        """Take every MPK mini play away from Zynthian (idempotent).

        Any built-in MPK driver that autoloads would map the device its own
        way, so unload it with disable=True through the ctrldev manager API
        and unroute the raw device from the chain router
        (`zmip_set_route_chains(iz, 0)`) so its events cannot double-trigger;
        the Rust bridge owns the MPK and its JACK realtime transform emits the
        split keys/pads/CC messages.  Called from init() and periodically by
        the Rust server so a UI restart or hotplug cannot leave it attached.
        """
        mgr = self.state_manager.ctrldev_manager
        try:
            ndevs = self.state_manager.get_num_midi_devs_in()
        except Exception:
            ndevs = 0
        for iz in range(ndevs):
            try:
                devid = zynautoconnect.get_midi_in_devid(iz) or ""
            except Exception:
                devid = ""
            if "mpk mini play" not in devid.lower():
                continue
            drv = mgr.drivers.get(iz)
            if drv is not None and "mpk" in type(drv).__name__.lower():
                try:
                    mgr.unload_driver(iz, True)
                    self.log("mpk_own: disabled built-in %s on zmip %s (%s)" %
                             (type(drv).__name__, iz, devid))
                except Exception as e:
                    self.log("mpk_own unload zmip %s: %s" % (iz, e))
            try:
                lib_zyncore.zmip_set_route_chains(iz, 0)
            except Exception as e:
                self.log("mpk_own unroute zmip %s: %s" % (iz, e))
        self.own_webui_input()

    def mpk_release(self):
        """Return every MPK mini play device to Zynthian's router (shutdown).

        The Rust service sends this once on a clean stop so the raw MPK port
        plays through Zynthian's own router again; best effort and logged.
        """
        try:
            ndevs = self.state_manager.get_num_midi_devs_in()
        except Exception:
            ndevs = 0
        released = 0
        for iz in range(ndevs):
            try:
                devid = zynautoconnect.get_midi_in_devid(iz) or ""
            except Exception:
                devid = ""
            if "mpk mini play" not in devid.lower():
                continue
            try:
                lib_zyncore.zmip_set_route_chains(iz, 1)
                released += 1
            except Exception as e:
                self.log("mpk_release route zmip %s: %s" % (iz, e))
        if released:
            try:
                zynautoconnect.request_midi_connect(True)
            except Exception as e:
                self.log("mpk_release reconnect: %s" % e)
        self.log("mpk_release: returned %d MPK device(s) to Zynthian" % released)

    def cmd_mixer(self, msg, cm):
        chain = cm.get_chain(msg["chain_id"])
        if not chain:
            return
        zmix, mchan = self.zmix_of(chain)
        if zmix is None:
            return
        # Drive the mixer processor's zcontrollers when available: they both
        # update zynmixer (via send_controller_value) and keep the processor
        # state current so snapshots/recovery capture the live level, balance,
        # mute and solo (the raw zmix setters bypass the zctrl value).
        proc = getattr(chain, "zynmixer_proc", None)
        ctrls = getattr(proc, "controllers_dict", {}) if proc is not None else {}
        for field in ("level", "balance", "mute", "solo"):
            if field not in msg:
                continue
            value = msg[field]
            if field in ("mute", "solo"):
                value = 1 if bool(value) else 0
            zc = ctrls.get(field)
            if zc is not None:
                try:
                    if zc.value == value:
                        zc.send_value()
                    else:
                        zc.set_value(value)
                    continue
                except Exception as e:
                    self.log("mixer ctrl %s: %s" % (field, e))
            try:
                getattr(zmix, "set_" + field)(mchan, value)
            except Exception as e:
                self.log("mixer %s: %s" % (field, e))
