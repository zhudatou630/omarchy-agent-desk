#!/usr/bin/env python3
"""
Stateless one-shot AT-SPI 2.0 helper for omarchy-agent-desk.
Reads a single JSON command from stdin and writes a single JSON response to stdout.
"""
import json
import math
import os
import sys
import time
import warnings

warnings.filterwarnings("ignore", category=DeprecationWarning)

import gi
gi.require_version("Atspi", "2.0")
from gi.repository import Atspi, Gio, GLib

_RULES_PATH = os.path.join(os.path.dirname(os.path.abspath(__file__)), "atspi-rules.json")
with open(_RULES_PATH, "r", encoding="utf-8") as _rules_file:
    _ATSPI_RULES = json.load(_rules_file)

AUX_OVERLAY_ROLES = {
    "menu",
    "popup menu",
    "window",
    "tooltip",
    "dialog",
    "alert",
    "notification",
}

PRIMARY_EXCLUDED_POPUP_ROLES = {
    "menu",
    "popup menu",
    "tooltip",
    "notification",
}

NOISE_ACTION_PREFIXES = tuple(s.lower() for s in _ATSPI_RULES["noiseActionPrefixes"])
NOISE_ACTIONS_EXACT = {s.lower() for s in _ATSPI_RULES["noiseActionsExact"]}
VIRTUALIZED_ITEM_ROLES = set(_ATSPI_RULES["virtualizedItemRoles"])
NAME_SYNTHESIS_ROLES = set(_ATSPI_RULES["nameSynthesisRoles"])

CLICK_PRIORITY = [
    "click",
    "press",
    "toggle",
    "activate",
    "open",
    "jump",
    "pick",
    "expand or contract",
]

TEXT_BEARER_ROLES = {
    "label",
    "static",
    "text",
    "entry",
    "password text",
    "paragraph",
    "heading",
    "status bar",
    "info bar",
    "notification",
    "spin button",
    "combo box",
    "document text",
    "document web",
    "caption",
}

COMPOSITE_DELEGATE_ROLES = {
    "combo box",
    "button",
    "push button",
    "toggle button",
    "menu button",
}

SELECTABLE_ROLES = {
    "page tab",
    "list item",
    "tree item",
    "table row",
    "table cell",
    "option",
    "menu item",
}

NUMERIC_VALUE_ROLES = {
    "spin button",
    "slider",
    "scroll bar",
}


def norm_ws(value):
    if not isinstance(value, str) or not value:
        return ""
    return " ".join(value.split())


def read_proc_cgroup(pid):
    if not isinstance(pid, int) or pid <= 0:
        return ""
    try:
        with open(f"/proc/{pid}/cgroup", "r", encoding="utf-8", errors="replace") as f:
            return f.read()
    except OSError:
        return ""


def get_a11y_is_enabled(session_bus):
    try:
        v = session_bus.call_sync(
            "org.a11y.Bus",
            "/org/a11y/bus",
            "org.freedesktop.DBus.Properties",
            "Get",
            GLib.Variant("(ss)", ("org.a11y.Status", "IsEnabled")),
            GLib.VariantType("(v)"),
            Gio.DBusCallFlags.NONE,
            1500,
            None,
        )
        return bool(v.unpack()[0])
    except Exception:
        return False


def set_a11y_is_enabled(session_bus, enabled=True):
    try:
        session_bus.call_sync(
            "org.a11y.Bus",
            "/org/a11y/bus",
            "org.freedesktop.DBus.Properties",
            "Set",
            GLib.Variant("(ssv)", ("org.a11y.Status", "IsEnabled", GLib.Variant("b", bool(enabled)))),
            None,
            Gio.DBusCallFlags.NONE,
            1500,
            None,
        )
        return True
    except Exception:
        return False


def get_states(acc, strict=False):
    out = []
    try:
        ss = acc.get_state_set()
        if ss is None:
            if strict:
                raise RuntimeError("AT-SPI get_state_set returned None")
            return out
        for st in ss.get_states():
            out.append(st.value_nick)
    except Exception:
        if strict:
            raise
    return out


def get_interfaces(acc, strict=False):
    try:
        raw = acc.get_interfaces()
        if raw is None:
            if strict:
                raise RuntimeError("AT-SPI get_interfaces returned None")
            return []
        return list(raw)
    except Exception:
        if strict:
            raise
        return []


def get_raw_actions(acc, ifcs=None):
    if ifcs is None:
        ifcs = get_interfaces(acc)
    if "Action" not in ifcs:
        return []
    out = []
    try:
        n = Atspi.Action.get_n_actions(acc)
        for i in range(max(0, min(n, 32))):
            nm = Atspi.Action.get_action_name(acc, i) or ""
            out.append((i, nm))
    except Exception:
        pass
    return out


def is_noise_action(name):
    low = (name or "").strip().lower()
    if not low:
        return True
    if low in NOISE_ACTIONS_EXACT:
        return True
    for pref in NOISE_ACTION_PREFIXES:
        if low.startswith(pref):
            return True
    return False


def get_semantic_actions(acc, ifcs=None):
    out = []
    for _idx, nm in get_raw_actions(acc, ifcs):
        if not is_noise_action(nm):
            out.append(nm)
    return out


def get_bounds(acc, ifcs=None):
    if ifcs is None:
        ifcs = get_interfaces(acc)
    if "Component" not in ifcs:
        return None
    try:
        r = Atspi.Component.get_extents(acc, Atspi.CoordType.WINDOW)
        return {"x": int(r.x), "y": int(r.y), "width": int(r.width), "height": int(r.height)}
    except Exception:
        return None


def get_text_with_trunc(acc, role, ifcs=None, max_chars=4000, strict=False):
    """Returns (text_or_none, was_truncated)."""
    if ifcs is None:
        ifcs = get_interfaces(acc, strict=strict)
    if "Text" not in ifcs:
        return (None, False)
    try:
        cnt = Atspi.Text.get_character_count(acc)
        if cnt < 0:
            if strict:
                raise RuntimeError(f"AT-SPI get_character_count returned {cnt}")
            return ("", False)
        if cnt == 0:
            return ("", False)
        if role == "password text":
            return ("***", False)
        truncated = cnt > max_chars
        read_len = min(cnt, max_chars)
        raw_txt = Atspi.Text.get_text(acc, 0, read_len)
        if raw_txt is None:
            if strict:
                raise RuntimeError("AT-SPI get_text returned None")
            return ("", truncated)
        return (raw_txt, truncated)
    except Exception:
        if strict:
            raise
        return (None, False)


def get_value_info(acc, ifcs=None, strict=False):
    if ifcs is None:
        ifcs = get_interfaces(acc, strict=strict)
    if "Value" not in ifcs:
        return None
    try:
        cur = float(Atspi.Value.get_current_value(acc))
        mn = float(Atspi.Value.get_minimum_value(acc))
        mx = float(Atspi.Value.get_maximum_value(acc))
        if not (math.isfinite(cur) and math.isfinite(mn) and math.isfinite(mx)):
            if strict:
                raise RuntimeError("AT-SPI Value returned non-finite number")
            return None
        return {"current": cur, "min": mn, "max": mx}
    except Exception:
        if strict:
            raise
        return None


def get_bus_name(acc):
    app_struct = getattr(acc, "app", None)
    return getattr(app_struct, "bus_name", "") or "" if app_struct else ""


def get_path(acc):
    return getattr(acc, "path", "") or ""


def safe_str(fn, default="", strict=False):
    try:
        val = fn()
        if isinstance(val, str):
            return val
        if strict:
            raise RuntimeError(f"Expected str from AT-SPI getter, got {type(val).__name__}")
        return default
    except Exception:
        if strict:
            raise
        return default


def compute_identity_name(acc, max_depth=4):
    """
    Canonical identity string for virtualized item views (list/tree/table/option).
    Uses identical whitespace collapsing and 160-char cap at both snapshot and action time.
    """
    direct = norm_ws(safe_str(acc.get_name))
    if direct:
        return direct[:160].strip()

    parts = []

    def walk(cur, depth):
        if not cur or depth > max_depth or len(" ".join(parts)) >= 140:
            return
        sts = set(get_states(cur))
        if "defunct" in sts:
            return
        if depth > 0 and "showing" not in sts:
            return
        role = norm_ws(safe_str(cur.get_role_name))
        if role == "password text":
            return
        nm = norm_ws(safe_str(cur.get_name))
        txt = ""
        if not nm and role in ("label", "static"):
            raw_t, _tr = get_text_with_trunc(cur, role, max_chars=200)
            txt = norm_ws(raw_t or "")
        cand = nm or txt
        if cand and cand not in parts:
            parts.append(cand)
        try:
            n = min(cur.get_child_count(), 12)
        except Exception:
            n = 0
        for i in range(n):
            try:
                ch = cur.get_child_at_index(i)
            except Exception:
                continue
            walk(ch, depth + 1)

    try:
        top_n = min(acc.get_child_count(), 12)
    except Exception:
        top_n = 0
    for i in range(top_n):
        try:
            ch = acc.get_child_at_index(i)
        except Exception:
            continue
        walk(ch, 1)

    return " ".join(parts).strip()[:160].strip()


def enumerate_desktop_apps():
    """
    Enumerate AT-SPI desktop children reading ONLY get_process_id() and bus_name first,
    so a frozen unrelated application on the bus is never queried over D-Bus.
    """
    desktop = Atspi.get_desktop(0)
    entries = []
    try:
        count = desktop.get_child_count()
    except Exception:
        return entries

    for i in range(count):
        try:
            app = desktop.get_child_at_index(i)
        except Exception:
            continue
        if not app:
            continue
        try:
            pid = int(app.get_process_id())
        except Exception:
            pid = -1
        entries.append({
            "app": app,
            "pid": pid,
            "busName": get_bus_name(app),
            "cgroup": read_proc_cgroup(pid) if pid > 0 else "",
        })
    return entries


def class_matches_app(win_cls, win_init_cls, app_name, app_acc_id):
    needles = set()
    for raw in (win_cls, win_init_cls):
        s = (raw or "").strip().lower()
        if s:
            needles.add(s)
            tail = s.rsplit(".", 1)[-1]
            if len(tail) >= 3:
                needles.add(tail)
    if not needles:
        return False

    cands = set()
    for raw in (app_name, app_acc_id):
        s = (raw or "").strip().lower()
        if s:
            cands.add(s)
            tail = s.rsplit(".", 1)[-1]
            if len(tail) >= 3:
                cands.add(tail)
    return bool(needles & cands)


def find_candidate_apps(entries, target, other_managed_pids):
    t_pid = int(target.get("pid") or 0)
    t_unit = (target.get("unit") or "").strip()
    t_origin = (target.get("origin") or "").strip()
    t_title = (target.get("title") or "").strip()
    t_cls = target.get("class") or ""
    t_init_cls = target.get("initialClass") or ""
    other_pids = set(int(p) for p in (other_managed_pids or []) if int(p) > 0 and int(p) != t_pid)

    # Tier 1: Exact PID match
    if t_pid > 0:
        tier1 = [e for e in entries if e["pid"] == t_pid]
        if tier1:
            return tier1

    # Tier 2: Same systemd .scope cgroup unit
    if t_unit:
        tier2 = [
            e for e in entries
            if e["pid"] > 0 and e["pid"] not in other_pids and t_unit in e["cgroup"]
        ]
        if tier2:
            return tier2

    # Tier 3: Sandboxed / PID-namespaced human window fallback (never crosses into agent-desk scopes)
    if t_origin != "launched" and t_title:
        tier3 = []
        for e in entries:
            if e["pid"] in other_pids:
                continue
            if "agent-desk-app-" in e["cgroup"]:
                continue
            app = e["app"]
            app_name = safe_str(app.get_name)
            app_acc_id = safe_str(app.get_accessible_id) if hasattr(app, "get_accessible_id") else ""
            if not class_matches_app(t_cls, t_init_cls, app_name, app_acc_id):
                continue
            try:
                fc = app.get_child_count()
            except Exception:
                continue
            for k in range(min(fc, 32)):
                ch = app.get_child_at_index(k)
                if ch and safe_str(ch.get_name) == t_title:
                    tier3.append(e)
                    break
        if tier3:
            return tier3

    return []


def score_win_frame_features(win, frame_info, multi_window=False):
    """
    Pure observable feature score between a Hyprland WindowInfo and an AT-SPI top-level frame.
    Intentionally excludes creation-order index guessing so indistinguishable sibling windows
    are detected as ambiguous rather than silently crossing ownership boundaries.
    """
    score = 0
    states = frame_info["states"]
    role = frame_info["role"]
    if "defunct" in states or role in PRIMARY_EXCLUDED_POPUP_ROLES:
        return -10000
    if "showing" in states and "visible" in states:
        score += 100
    elif "visible" in states or "showing" in states:
        score += 25
    else:
        return -5000

    w_title = (win.get("title") or "").strip()
    f_name = (frame_info["name"] or "").strip()
    if w_title and f_name:
        if f_name == w_title:
            score += 200
        elif f_name.lower() == w_title.lower():
            score += 140
        elif w_title.lower() in f_name.lower() or f_name.lower() in w_title.lower():
            score += 60
        elif multi_window:
            return -5000
        else:
            score -= 80
    elif not w_title and not f_name:
        score += 20
    elif multi_window and w_title and not f_name:
        score -= 80

    w_size = win.get("size") or [0, 0]
    bounds = frame_info["bounds"]
    if bounds and len(w_size) >= 2 and w_size[0] > 0 and w_size[1] > 0 and bounds["width"] > 0 and bounds["height"] > 0:
        diff = abs(bounds["width"] - int(w_size[0])) + abs(bounds["height"] - int(w_size[1]))
        if diff <= 80:
            score += 50
        elif diff <= 200:
            score += 20

    if bool(win.get("focused")) and "active" in states:
        score += 20
    if bool(win.get("floating")) and ("modal" in states or frame_info["role"] in ("dialog", "alert", "file chooser")):
        score += 15

    return score


def collect_live_frames(candidates):
    frames = []
    complete = True
    for entry in candidates:
        app = entry["app"]
        toolkit = safe_str(app.get_toolkit_name)
        try:
            n = app.get_child_count()
        except Exception:
            complete = False
            continue
        if n < 0:
            complete = False
            continue
        if n > 48:
            complete = False
        for i in range(min(n, 48)):
            try:
                ch = app.get_child_at_index(i)
            except Exception:
                complete = False
                continue
            if not ch:
                complete = False
                continue
            try:
                sts = set(get_states(ch, strict=True))
            except Exception:
                complete = False
                continue
            if "defunct" in sts:
                complete = False
                continue
            ifcs = get_interfaces(ch)
            try:
                role = safe_str(ch.get_role_name, strict=True)
            except Exception:
                complete = False
                role = ""
            try:
                name = safe_str(ch.get_name, strict=True)
            except Exception:
                complete = False
                name = ""
            frames.append({
                "acc": ch,
                "app": app,
                "pid": entry["pid"],
                "toolkit": toolkit,
                "busName": get_bus_name(ch) or entry["busName"],
                "path": get_path(ch),
                "role": role,
                "name": name,
                "states": sts,
                "bounds": get_bounds(ch, ifcs),
            })
    return frames, complete


def match_target_frame_from_list(target, siblings, frames):
    """
    Pure bipartite frame resolver (unit-testable directly):
    - Never reuses a frame claimed by a sibling window.
    - Refuses ambiguous multi-window ties instead of guessing by creation order.
    - Attaches unclaimed showing popup/overlay frames ONLY when unambiguous (single window in app,
      or primary is uniquely active among claimed frames).
    Returns (resolved_dict_or_none, err_code_or_none, err_message_or_none).
    """
    if not frames:
        return (None, "ATSPI_UNAVAILABLE", None)

    sib_list = [s for s in (siblings or []) if s.get("winId") != target.get("winId")]
    all_wins = [target] + sib_list

    # Single-window fast path
    if len(all_wins) == 1:
        scored = [(score_win_frame_features(target, f, multi_window=False), fi) for fi, f in enumerate(frames)]
        scored.sort(reverse=True)
        best_score, best_fi = scored[0]
        if best_score <= -5000:
            return (None, "ATSPI_UNAVAILABLE", None)
        primary = frames[best_fi]
        aux = [
            f for fi, f in enumerate(frames)
            if fi != best_fi
            and f["busName"] == primary["busName"]
            and "showing" in f["states"]
            and f["role"] in AUX_OVERLAY_ROLES
        ]
        return ({"primary": primary, "aux": aux}, None, None)

    # Multi-window assignment across target + siblings
    score_matrix = [
        [score_win_frame_features(w, f, multi_window=True) for f in frames]
        for w in all_wins
    ]

    pairs = []
    for wi in range(len(all_wins)):
        for fi in range(len(frames)):
            sc = score_matrix[wi][fi]
            if sc > -5000:
                pairs.append((sc, wi, fi))
    pairs.sort(key=lambda item: item[0], reverse=True)

    assigned_win = {}
    claimed_frames = {}
    ambiguous_target = False

    # Process score tiers in descending groups to detect exact ties involving target (wi == 0)
    idx = 0
    while idx < len(pairs):
        tier_score = pairs[idx][0]
        tier = []
        while idx < len(pairs) and pairs[idx][0] == tier_score:
            tier.append(pairs[idx])
            idx += 1

        avail = [
            (sc, wi, fi) for (sc, wi, fi) in tier
            if wi not in assigned_win and fi not in claimed_frames
        ]
        if not avail:
            continue

        # Check if multiple windows tie for the exact same frame, or one window ties across multiple
        # frames that another window in this tier also competes for.
        wins_in_tier = set(wi for (_s, wi, _f) in avail)
        frames_in_tier = set(fi for (_s, _w, fi) in avail)
        if len(avail) > 1 and (len(avail) > len(wins_in_tier) or len(avail) > len(frames_in_tier)):
            # Conflict inside equal-score tier
            if 0 in wins_in_tier or any(
                0 not in assigned_win and score_matrix[0][fi] == tier_score for fi in frames_in_tier
            ):
                ambiguous_target = True
                break

        for _sc, wi, fi in avail:
            if wi not in assigned_win and fi not in claimed_frames:
                assigned_win[wi] = fi
                claimed_frames[fi] = wi

    if ambiguous_target:
        return (
            None,
            "ATSPI_AMBIGUOUS_WINDOW",
            f"Window '{target.get('winId')}' ({target.get('title') or target.get('class')}) cannot be unambiguously matched among multiple same-process windows with identical title/size",
        )

    # NEVER fall back to a frame claimed by a sibling window!
    if 0 not in assigned_win:
        return (
            None,
            "ATSPI_UNAVAILABLE",
            f"Window '{target.get('winId')}' ({target.get('title') or target.get('class')}) has no unclaimed matching AT-SPI frame",
        )

    primary_fi = assigned_win[0]
    primary = frames[primary_fi]

    # Check if another unclaimed frame scored identically for target
    for fi in range(len(frames)):
        if fi != primary_fi and fi not in claimed_frames:
            if score_matrix[0][fi] == score_matrix[0][primary_fi]:
                return (
                    None,
                    "ATSPI_AMBIGUOUS_WINDOW",
                    f"Window '{target.get('winId')}' matches multiple unclaimed AT-SPI frames equally",
                )

    # Only attach auxiliary popups in multi-window apps when primary is uniquely active
    sibling_active = any(
        "active" in frames[fi]["states"]
        for wi, fi in assigned_win.items()
        if wi != 0
    )
    allow_aux = ("active" in primary["states"]) and not sibling_active
    aux = []
    if allow_aux:
        for fi, f in enumerate(frames):
            if fi in claimed_frames:
                continue
            if f["busName"] == primary["busName"] and "showing" in f["states"] and f["role"] in AUX_OVERLAY_ROLES:
                aux.append(f)

    return ({"primary": primary, "aux": aux}, None, None)


def resolve_window_frames(
    session_bus,
    target,
    siblings,
    other_managed_pids,
    allow_retry=True,
    prefetched_entries=None,
):
    did_enable = False
    deadline = time.monotonic() + (0.85 if allow_retry else 0.0)
    last_code = "ATSPI_UNAVAILABLE"
    last_msg = None
    first_pass = True

    while True:
        if first_pass and prefetched_entries is not None:
            entries = prefetched_entries
        else:
            entries = enumerate_desktop_apps()
        first_pass = False
        cands = find_candidate_apps(entries, target, other_managed_pids)
        frames, frames_complete = collect_live_frames(cands) if cands else ([], True)
        if frames:
            resolved, err_code, err_msg = match_target_frame_from_list(target, siblings, frames)
            if resolved is not None:
                resolved["framesComplete"] = frames_complete
                return (resolved, None, None)
            last_code = err_code or "ATSPI_UNAVAILABLE"
            last_msg = err_msg
            if last_code == "ATSPI_AMBIGUOUS_WINDOW":
                return (None, last_code, last_msg)

        if not did_enable:
            did_enable = True
            if not get_a11y_is_enabled(session_bus):
                if set_a11y_is_enabled(session_bus, True):
                    time.sleep(0.15)
                    continue

        if time.monotonic() >= deadline:
            break
        time.sleep(0.1)

    return (None, last_code, last_msg)


def serialize_subtree(acc, max_depth=24, max_raw_nodes=2500, max_text_chars=4000):
    state = {"count": 0, "truncated": False}

    def walk(node, depth, is_root=False):
        if not node:
            return None
        if state["count"] >= max_raw_nodes:
            state["truncated"] = True
            return None
        if depth > max_depth:
            state["truncated"] = True
            return None

        sts = get_states(node)
        st_set = set(sts)
        if "defunct" in st_set:
            return None
        if not is_root and "showing" not in st_set:
            return None
        if is_root and "showing" not in st_set and "visible" not in st_set:
            return None

        state["count"] += 1
        role = norm_ws(safe_str(node.get_role_name)) or "unknown"
        name = safe_str(node.get_name)
        identity_name = None
        if role in VIRTUALIZED_ITEM_ROLES:
            # Always emit canonical Python-computed identity (even empty string) so TS and Python
            # never diverge on UTF-16 vs Unicode codepoint truncation or empty-name fallback.
            identity_name = compute_identity_name(node)
        elif not norm_ws(name) and role in NAME_SYNTHESIS_ROLES:
            identity_name = compute_identity_name(node)
        desc = safe_str(node.get_description)
        ifcs = get_interfaces(node)
        actions = get_semantic_actions(node, ifcs)
        bounds = get_bounds(node, ifcs)
        is_editable = "EditableText" in ifcs and "editable" in st_set and "read-only" not in st_set
        val_info = get_value_info(node, ifcs)
        text_val = None
        if is_editable or role in TEXT_BEARER_ROLES:
            text_val, text_trunc = get_text_with_trunc(node, role, ifcs, max_chars=max_text_chars)
            if text_trunc:
                state["truncated"] = True

        children = []
        try:
            n_ch = node.get_child_count()
        except Exception:
            n_ch = 0

        if n_ch > 250:
            state["truncated"] = True
            n_ch = 250

        for i in range(n_ch):
            if state["count"] >= max_raw_nodes:
                state["truncated"] = True
                break
            try:
                ch = node.get_child_at_index(i)
            except Exception:
                continue
            serialized = walk(ch, depth + 1, False)
            if serialized is not None:
                children.append(serialized)

        out = {
            "busName": get_bus_name(node),
            "path": get_path(node),
            "role": role,
            "name": name,
            "description": desc,
            "states": sts,
            "interfaces": ifcs,
            "actions": actions,
            "children": children,
        }
        if identity_name is not None:
            out["identityName"] = identity_name
        if text_val is not None:
            out["text"] = text_val
        if val_info is not None:
            out["value"] = val_info
        if bounds is not None:
            out["bounds"] = bounds
        return out

    tree = walk(acc, 0, True)
    return tree, state["count"], state["truncated"]


def find_acc_by_path(roots, target_bus, target_path, max_depth=28):
    visited = set()

    def walk(node, depth, is_root=False):
        if not node or depth > max_depth:
            return None
        b = get_bus_name(node)
        p = get_path(node)
        key = (b, p)
        if key in visited:
            return None
        visited.add(key)

        sts = set(get_states(node))
        if "defunct" in sts:
            return None
        if b == target_bus and p == target_path:
            return node
        if not is_root and "showing" not in sts:
            return None

        try:
            n = min(node.get_child_count(), 300)
        except Exception:
            return None
        for i in range(n):
            try:
                ch = node.get_child_at_index(i)
            except Exception:
                continue
            hit = walk(ch, depth + 1, False)
            if hit is not None:
                return hit
        return None

    for r in roots:
        hit = walk(r, 0, True)
        if hit is not None:
            return hit
    return None


def pick_best_action(acc, explicit_action=None, allow_activate=True):
    raw = get_raw_actions(acc)
    if not raw:
        return None

    if explicit_action:
        needle = explicit_action.strip().lower()
        for idx, nm in raw:
            if nm.strip().lower() == needle:
                return (idx, nm)
        return None

    semantic = [(idx, nm) for idx, nm in raw if not is_noise_action(nm)]
    if not allow_activate:
        semantic = [(idx, nm) for idx, nm in semantic if nm.strip().lower() != "activate"]
    if not semantic:
        return None

    for prio in CLICK_PRIORITY:
        if not allow_activate and prio == "activate":
            continue
        for idx, nm in semantic:
            if nm.strip().lower() == prio:
                return (idx, nm)
    return semantic[0]


def find_composite_trigger_child(acc, explicit_action=None):
    def scan(node, depth):
        if not node or depth > 2:
            return None
        try:
            n = min(node.get_child_count(), 8)
        except Exception:
            return None
        for i in range(n):
            try:
                ch = node.get_child_at_index(i)
            except Exception:
                continue
            if not ch:
                continue
            sts = set(get_states(ch))
            if "defunct" in sts or "showing" not in sts or "sensitive" not in sts:
                continue
            role = norm_ws(safe_str(ch.get_role_name))
            if role in ("button", "push button", "toggle button", "menu item"):
                picked = pick_best_action(ch, explicit_action=explicit_action, allow_activate=True)
                if picked is not None:
                    return (ch, picked[0], picked[1])
            deeper = scan(ch, depth + 1)
            if deeper is not None:
                return deeper
        return None

    return scan(acc, 0)


def try_selection_click(acc):
    cur = acc
    for _ in range(2):
        try:
            parent = cur.get_parent()
        except Exception:
            parent = None
        if not parent:
            break
        p_ifcs = get_interfaces(parent)
        if "Selection" in p_ifcs:
            try:
                idx = cur.get_index_in_parent()
            except Exception:
                idx = -1
            if idx >= 0:
                try:
                    ok = bool(Atspi.Selection.select_child(parent, idx))
                except Exception:
                    ok = False
                post_states = set(get_states(cur))
                if ok and ("selected" in post_states or "selectable" not in post_states):
                    return (True, None)
                if "selected" in post_states:
                    return (True, None)
                return (False, "Selection.select_child did not mark target item as selected")
        cur = parent
    return None


def handle_tree(session_bus, req):
    resolved, err_code, err_msg = resolve_window_frames(
        session_bus,
        req["target"],
        req.get("siblings") or [],
        req.get("otherManagedPids") or [],
        allow_retry=True,
    )
    if not resolved:
        t = req["target"]
        return {
            "ok": False,
            "code": err_code or "ATSPI_UNAVAILABLE",
            "message": err_msg
            or f"Window '{t.get('winId')}' ({t.get('class') or t.get('title')}) does not expose an AT-SPI accessibility tree; use desktop.shot / desktop.key / desktop.type instead",
        }

    primary = resolved["primary"]
    max_depth = int(req.get("maxDepth") or 24)
    max_raw = int(req.get("maxRawNodes") or 2500)
    max_text_chars = max(256, min(int(req.get("maxTextChars") or 4000), 250_000))

    root_tree, count, trunc = serialize_subtree(
        primary["acc"],
        max_depth=max_depth,
        max_raw_nodes=max_raw,
        max_text_chars=max_text_chars,
    )
    aux_trees = []
    remaining = max(0, max_raw - count)
    for aux in resolved["aux"]:
        if remaining <= 0:
            trunc = True
            break
        atree, acount, atrunc = serialize_subtree(
            aux["acc"],
            max_depth=max_depth,
            max_raw_nodes=remaining,
            max_text_chars=max_text_chars,
        )
        remaining = max(0, remaining - acount)
        if atrunc:
            trunc = True
        if atree is not None:
            aux_trees.append(atree)

    return {
        "ok": True,
        "busName": primary["busName"],
        "toolkit": primary["toolkit"],
        "appPid": primary["pid"],
        "truncated": trunc,
        "root": root_tree,
        "auxRoots": aux_trees,
    }


def validate_live_node(resolved, node_spec):
    primary = resolved["primary"]
    roots = [primary["acc"]] + [a["acc"] for a in resolved["aux"]]
    target_bus = node_spec.get("busName") or ""
    target_path = node_spec.get("path") or ""

    if primary["busName"] != target_bus:
        return (None, "STALE_REF", "Target application D-Bus connection changed; run desktop.snapshot again")

    acc = find_acc_by_path(roots, target_bus, target_path)
    if not acc:
        return (None, "STALE_REF", "Control is no longer present or showing in this window; run desktop.snapshot again")

    sts = set(get_states(acc))
    if "defunct" in sts or "showing" not in sts:
        return (None, "STALE_REF", "Control is defunct or hidden; run desktop.snapshot again")

    actual_role = norm_ws(safe_str(acc.get_role_name))
    expected_role = norm_ws(node_spec.get("expectedRole") or "")
    if expected_role and actual_role != expected_role:
        return (
            None,
            "STALE_REF",
            f"Control role changed from '{expected_role}' to '{actual_role}'; run desktop.snapshot again",
        )

    if node_spec.get("checkName"):
        raw_expected = node_spec.get("expectedName")
        expected_name = raw_expected if isinstance(raw_expected, str) else ""
        actual_name = compute_identity_name(acc)
        if actual_name != expected_name:
            return (
                None,
                "STALE_REF",
                f"Virtualized item changed from '{expected_name}' to '{actual_name}'; run desktop.snapshot again",
            )

    if "sensitive" not in sts:
        return (None, "DISABLED", f"Control ({actual_role}) is disabled")

    return ((acc, sts, roots), None, None)


def invoke_action(acc, idx, act_name):
    try:
        did = bool(Atspi.Action.do_action(acc, idx))
    except Exception as e:
        return {"ok": True, "outcome": "refused", "code": "ACTION_FAILED", "detail": f"AT-SPI DoAction failed: {e}"}
    if not did:
        return {"ok": True, "outcome": "refused", "code": "ACTION_FAILED", "detail": f"AT-SPI action '{act_name}' returned false"}
    return {"ok": True, "outcome": "delivered", "via": "action", "action": act_name}


def click_validated_node(acc, sts, node_spec, explicit_action=None):
    role = norm_ws(safe_str(acc.get_role_name))
    ifcs = get_interfaces(acc)
    is_editable_text = (
        ("EditableText" in ifcs and "editable" in sts and "read-only" not in sts)
        or role in ("text", "entry", "password text")
    )

    # 1. Direct AT-SPI Action on target node (excluding automatic 'activate' on editable text fields)
    picked = pick_best_action(acc, explicit_action=explicit_action, allow_activate=not is_editable_text)
    if picked is not None:
        return invoke_action(acc, picked[0], picked[1])

    # 2. Composite trigger child (e.g. Gtk.DropDown / Gtk.MenuButton inner toggle button)
    trigger_path = node_spec.get("triggerPath") or ""
    if trigger_path:
        trig_acc = find_acc_by_path([acc], node_spec.get("busName") or "", trigger_path, max_depth=4)
        if trig_acc and "sensitive" in set(get_states(trig_acc)):
            tpicked = pick_best_action(trig_acc, explicit_action=explicit_action, allow_activate=True)
            if tpicked is not None:
                return invoke_action(trig_acc, tpicked[0], tpicked[1])

    if role in COMPOSITE_DELEGATE_ROLES:
        child_trig = find_composite_trigger_child(acc, explicit_action=explicit_action)
        if child_trig is not None:
            return invoke_action(child_trig[0], child_trig[1], child_trig[2])

    # 3. AT-SPI Selection on parent container (e.g. Gtk.Notebook page tab / Gtk.ListBox row)
    if not explicit_action and ("selectable" in sts or role in SELECTABLE_ROLES):
        sel_res = try_selection_click(acc)
        if sel_res is not None:
            sel_ok, sel_err = sel_res
            if sel_ok:
                return {"ok": True, "outcome": "delivered", "via": "selection", "action": "select"}
            return {"ok": True, "outcome": "refused", "code": "ACTION_FAILED", "detail": sel_err or "Selection failed"}

    hint = " Use desktop.fill('@uN', text) to write into editable text inputs." if is_editable_text else ""
    return {
        "ok": True,
        "outcome": "refused",
        "code": "NO_ACTION",
        "detail": f"Control (role='{role}') exposes no executable AT-SPI Action or Selection interface.{hint}",
    }


def handle_click(session_bus, req):
    resolved, err_code, err_msg = resolve_window_frames(
        session_bus,
        req["target"],
        req.get("siblings") or [],
        req.get("otherManagedPids") or [],
        allow_retry=False,
    )
    if not resolved:
        return {
            "ok": True,
            "outcome": "refused",
            "code": err_code if err_code == "ATSPI_AMBIGUOUS_WINDOW" else "STALE_REF",
            "detail": err_msg or "Target window no longer exposes a matching AT-SPI frame",
        }

    node_spec = req["node"]
    live, v_code, v_detail = validate_live_node(resolved, node_spec)
    if v_code:
        return {"ok": True, "outcome": "refused", "code": v_code, "detail": v_detail}

    acc, sts, _roots = live
    explicit_action = (req.get("action") or "").strip() or None
    return click_validated_node(acc, sts, node_spec, explicit_action=explicit_action)


def ensure_verified_internal_focus(acc):
    """
    Establish and verify internal widget focus inside an unfocused window before sending Return.
    Never uses Action('activate') as a focus proxy because in GTK4 'activate' neither moves
    focus away from another focused button nor guarantees Return lands on this widget.
    """
    if "focused" in set(get_states(acc)):
        return True

    ifcs = get_interfaces(acc)
    if "Component" in ifcs:
        try:
            if Atspi.Component.grab_focus(acc) and "focused" in set(get_states(acc)):
                return True
        except Exception:
            pass

    for idx, nm in get_raw_actions(acc, ifcs):
        if nm.strip().lower() == "set focus":
            try:
                if Atspi.Action.do_action(acc, idx) and "focused" in set(get_states(acc)):
                    return True
            except Exception:
                pass

    return "focused" in set(get_states(acc))


def fill_numeric_value(acc, role, ifcs, has_editable, raw_text, norm_text, submit):
    if submit:
        if not has_editable:
            return {
                "ok": True,
                "outcome": "refused",
                "code": "SUBMIT_UNAVAILABLE",
                "submitted": False,
                "detail": f"Control (role='{role}') is a numeric Value widget and cannot submit a form via Return",
            }
        if not ensure_verified_internal_focus(acc):
            return {
                "ok": True,
                "outcome": "refused",
                "code": "SUBMIT_UNAVAILABLE",
                "submitted": False,
                "detail": "Toolkit cannot verify internal widget focus in an unfocused window for Return submit; fill without submit and click the submit button via desktop.click('@uN') instead",
            }

    stripped = norm_text.strip()
    if not stripped:
        return {
            "ok": True,
            "outcome": "refused",
            "code": "INVALID_VALUE",
            "detail": f"Numeric control (role='{role}') requires a finite number string (got empty text)",
        }
    try:
        num = float(stripped)
    except ValueError:
        return {
            "ok": True,
            "outcome": "refused",
            "code": "INVALID_VALUE",
            "detail": f"Numeric control (role='{role}') requires a finite number (got {raw_text!r})",
        }
    if not math.isfinite(num):
        return {
            "ok": True,
            "outcome": "refused",
            "code": "INVALID_VALUE",
            "detail": f"Numeric control (role='{role}') requires a finite number",
        }

    vinfo = get_value_info(acc, ifcs)
    if vinfo and vinfo["max"] > vinfo["min"] and (num < vinfo["min"] - 1e-9 or num > vinfo["max"] + 1e-9):
        return {
            "ok": True,
            "outcome": "refused",
            "code": "INVALID_VALUE",
            "detail": f"Value {num} is outside allowed range [{vinfo['min']}, {vinfo['max']}]",
        }

    try:
        Atspi.Value.set_current_value(acc, num)
        actual_num = float(Atspi.Value.get_current_value(acc))
    except Exception as e:
        return {"ok": True, "outcome": "refused", "code": "ACTION_FAILED", "detail": f"AT-SPI Value write failed: {e}"}

    if abs(actual_num - num) > 1e-3:
        return {
            "ok": True,
            "outcome": "refused",
            "code": "VALUE_MISMATCH",
            "actualValue": str(actual_num),
            "detail": f"Control clamped or rejected value {num} (current value: {actual_num})",
        }

    ready_for_return = bool(submit and "focused" in set(get_states(acc)))
    if submit and not ready_for_return:
        return {
            "ok": True,
            "outcome": "refused",
            "code": "SUBMIT_UNAVAILABLE",
            "submitted": False,
            "actualValue": str(actual_num),
            "detail": "Value was updated, but widget lost internal focus before Return submit",
        }
    return {
        "ok": True,
        "outcome": "delivered",
        "via": "value",
        "actualValue": str(actual_num),
        "readyForReturn": ready_for_return,
    }


def fill_editable_text(acc, sts, role, ifcs, is_qt, norm_text, clear, submit):
    if submit:
        if "multi-line" in sts:
            return {
                "ok": True,
                "outcome": "refused",
                "code": "SUBMIT_UNAVAILABLE",
                "submitted": False,
                "detail": "Control is multi-line; Return inserts a newline rather than submitting. Fill without submit and click the submit button instead.",
            }
        # Pre-check internal widget focus BEFORE mutating text so SUBMIT_UNAVAILABLE never leaves a half-written field
        if not ensure_verified_internal_focus(acc):
            return {
                "ok": True,
                "outcome": "refused",
                "code": "SUBMIT_UNAVAILABLE",
                "submitted": False,
                "detail": "Toolkit cannot verify internal widget focus in an unfocused window for Return submit; fill without submit and click the submit button via desktop.click('@uN') instead",
            }

    if not clear and "Text" not in ifcs:
        return {
            "ok": True,
            "outcome": "refused",
            "code": "NOT_EDITABLE",
            "detail": "Control does not expose AT-SPI Text character offsets required for non-destructive append (clear=false)",
        }

    is_pwd = role == "password text"
    u16_delta = len(norm_text.encode("utf-16-le")) // 2
    cp_delta = len(norm_text)

    try:
        if clear:
            ok = bool(Atspi.EditableText.set_text_contents(acc, norm_text))
            if is_pwd:
                after_cnt = Atspi.Text.get_character_count(acc) if "Text" in ifcs else -1
                if not ok or ("Text" in ifcs and after_cnt not in (cp_delta, u16_delta)):
                    return {
                        "ok": True,
                        "outcome": "refused",
                        "code": "VALUE_MISMATCH",
                        "actualValue": "***",
                        "detail": "Password field did not accept the expected character count",
                    }
                actual_display = "***" if cp_delta > 0 else ""
            else:
                if "Text" in ifcs:
                    after_cnt = max(0, Atspi.Text.get_character_count(acc))
                    actual = (Atspi.Text.get_text(acc, 0, after_cnt) or "") if after_cnt > 0 else ""
                    actual_norm = actual.replace("\r\n", "\n")
                else:
                    actual_norm = norm_text if ok else ""
                if not ok or actual_norm != norm_text:
                    return {
                        "ok": True,
                        "outcome": "refused",
                        "code": "VALUE_MISMATCH",
                        "actualValue": actual_norm[:200],
                        "detail": f"Input value after fill ({actual_norm[:120]!r}) did not match expected text",
                    }
                actual_display = actual_norm[:200]
        else:
            # Non-destructive suffix append via insert_text (preserves rich-text formatting & U+FFFC objects).
            # Qt's AT-SPI bridge expects UTF-16 code-unit length; GTK/libatspi expects UTF-8 byte length.
            prev_cnt = Atspi.Text.get_character_count(acc)
            if prev_cnt < 0:
                return {
                    "ok": True,
                    "outcome": "refused",
                    "code": "NOT_EDITABLE",
                    "detail": "Could not determine end offset for non-destructive append (clear=false)",
                }
            if len(norm_text) == 0:
                ok = True
                after_cnt = prev_cnt
            else:
                ins_len = u16_delta if is_qt else len(norm_text.encode("utf-8"))
                ok = bool(Atspi.EditableText.insert_text(acc, prev_cnt, norm_text, ins_len))
                after_cnt = Atspi.Text.get_character_count(acc)

            exp_after_counts = (prev_cnt + cp_delta, prev_cnt + u16_delta)
            if is_pwd:
                if not ok or after_cnt not in exp_after_counts:
                    return {
                        "ok": True,
                        "outcome": "refused",
                        "code": "VALUE_MISMATCH",
                        "actualValue": "***",
                        "detail": "Password field did not accept appended characters",
                    }
                actual_display = "***" if after_cnt > 0 else ""
            else:
                suffix = (
                    (Atspi.Text.get_text(acc, prev_cnt, after_cnt) or "").replace("\r\n", "\n")
                    if after_cnt > prev_cnt
                    else ""
                )
                full_preview = (
                    (Atspi.Text.get_text(acc, max(0, after_cnt - 200), after_cnt) or "").replace("\r\n", "\n")
                    if after_cnt > 0
                    else ""
                )
                if not ok or after_cnt not in exp_after_counts or suffix != norm_text:
                    return {
                        "ok": True,
                        "outcome": "refused",
                        "code": "VALUE_MISMATCH",
                        "actualValue": full_preview[:200],
                        "detail": f"Appended suffix ({suffix[:120]!r}) did not match expected text",
                    }
                actual_display = full_preview[:200]
    except Exception as e:
        return {"ok": True, "outcome": "refused", "code": "ACTION_FAILED", "detail": f"AT-SPI EditableText failed: {e}"}

    ready_for_return = bool(submit and "focused" in set(get_states(acc)))
    if submit and not ready_for_return:
        return {
            "ok": True,
            "outcome": "refused",
            "code": "SUBMIT_UNAVAILABLE",
            "submitted": False,
            "actualValue": actual_display,
            "detail": "Text was filled, but widget lost internal focus before Return submit",
        }

    return {
        "ok": True,
        "outcome": "delivered",
        "via": "editable_text",
        "actualValue": actual_display,
        "readyForReturn": ready_for_return,
    }


def handle_fill(session_bus, req):
    resolved, err_code, err_msg = resolve_window_frames(
        session_bus,
        req["target"],
        req.get("siblings") or [],
        req.get("otherManagedPids") or [],
        allow_retry=False,
    )
    if not resolved:
        return {
            "ok": True,
            "outcome": "refused",
            "code": err_code if err_code == "ATSPI_AMBIGUOUS_WINDOW" else "STALE_REF",
            "detail": err_msg or "Target window no longer exposes a matching AT-SPI frame",
        }

    node_spec = req["node"]
    live, v_code, v_detail = validate_live_node(resolved, node_spec)
    if v_code:
        return {"ok": True, "outcome": "refused", "code": v_code, "detail": v_detail}

    acc, sts, _roots = live
    role = norm_ws(safe_str(acc.get_role_name))
    ifcs = get_interfaces(acc)
    toolkit = (resolved["primary"]["toolkit"] or "").strip()
    is_qt = toolkit.lower().startswith("qt")
    raw_text = req.get("text")
    if not isinstance(raw_text, str):
        return {"ok": True, "outcome": "refused", "code": "INVALID_VALUE", "detail": "'text' must be a string"}

    norm_text = raw_text.replace("\r\n", "\n")
    clear = req.get("clear") is not False
    submit = req.get("submit") is True

    has_editable = "EditableText" in ifcs and "editable" in sts and "read-only" not in sts
    has_value = "Value" in ifcs

    if has_value and (role in NUMERIC_VALUE_ROLES or not has_editable):
        return fill_numeric_value(acc, role, ifcs, has_editable, raw_text, norm_text, submit)

    if not has_editable:
        return {
            "ok": True,
            "outcome": "refused",
            "code": "NOT_EDITABLE",
            "detail": f"Control (role='{role}') does not implement writable AT-SPI EditableText or Value",
        }

    return fill_editable_text(acc, sts, role, ifcs, is_qt, norm_text, clear, submit)


def search_tree_match(roots, role_needle, text_needle):
    """Returns (matched_dict_or_none, search_was_complete)."""
    visited = set()
    state = {"complete": True}

    def walk(node, depth, is_root=False):
        if not node:
            state["complete"] = False
            return None
        if depth > 26 or len(visited) >= 2500:
            state["complete"] = False
            return None
        b = get_bus_name(node)
        p = get_path(node)
        if not b or not p:
            state["complete"] = False
            key = ("obj", id(node))
        else:
            key = (b, p)
        if key in visited:
            return None
        visited.add(key)

        try:
            sts = set(get_states(node, strict=True))
        except Exception:
            state["complete"] = False
            return None

        if "defunct" in sts:
            # libatspi can return DEFUNCT on D-Bus failure instead of raising; never treat a
            # defunct node encountered during an active traversal as an exhaustive negative scan.
            state["complete"] = False
            return None
        if not is_root and "showing" not in sts:
            return None
        if is_root and "showing" not in sts and "visible" not in sts:
            return None

        role_readable = True
        try:
            role = norm_ws(safe_str(node.get_role_name, strict=True))
        except Exception:
            state["complete"] = False
            role = ""
            role_readable = False

        try:
            name = safe_str(node.get_name, strict=True)
        except Exception:
            state["complete"] = False
            name = ""

        if role_readable:
            role_ok = (not role_needle) or (role.lower() == role_needle)

            text_ok = True
            if text_needle:
                hay_parts = [name]
                if role != "password text":
                    ifcs = None
                    try:
                        ifcs = get_interfaces(node, strict=True)
                    except Exception:
                        state["complete"] = False
                    if ifcs is not None:
                        try:
                            tval, t_trunc = get_text_with_trunc(
                                node, role, ifcs, max_chars=32_768, strict=True
                            )
                            if t_trunc:
                                state["complete"] = False
                            if tval:
                                hay_parts.append(tval)
                        except Exception:
                            state["complete"] = False
                        try:
                            vinfo = get_value_info(node, ifcs, strict=True)
                            if vinfo is not None:
                                hay_parts.append(str(vinfo["current"]))
                        except Exception:
                            state["complete"] = False
                hay = " ".join(p for p in hay_parts if p).lower()
                text_ok = text_needle in hay

            if role_ok and text_ok:
                return {"role": role, "name": name[:160]}

        try:
            total_ch = node.get_child_count()
        except Exception:
            state["complete"] = False
            return None

        if total_ch < 0:
            state["complete"] = False
            return None
        if total_ch > 250:
            state["complete"] = False
        n = min(total_ch, 250)

        for i in range(n):
            try:
                ch = node.get_child_at_index(i)
            except Exception:
                state["complete"] = False
                continue
            if ch is None:
                state["complete"] = False
                continue
            hit = walk(ch, depth + 1, False)
            if hit is not None:
                return hit
        return None

    for r in roots:
        hit = walk(r, 0, True)
        if hit is not None:
            return (hit, True)
    return (None, state["complete"])


def handle_wait_query(session_bus, req):
    role_needle = (req.get("role") or "").strip().lower()
    text_needle = (req.get("text") or "").strip().lower()
    siblings_map = req.get("siblingsByWinId") or {}
    other_pids = req.get("otherManagedPids") or []
    candidates = req.get("candidates") or []

    results = []
    if not candidates:
        return {"ok": True, "results": results}

    # Enumerate desktop apps once per wait_query call and share across all candidate windows.
    entries = enumerate_desktop_apps()
    for cand in candidates:
        wid = cand.get("winId")
        try:
            resolved, _err_code, _err_msg = resolve_window_frames(
                session_bus,
                cand,
                siblings_map.get(wid) or [],
                other_pids,
                allow_retry=False,
                prefetched_entries=entries,
            )
            if not resolved:
                results.append({"winId": wid, "status": "unavailable"})
                continue
            roots = [resolved["primary"]["acc"]] + [a["acc"] for a in resolved["aux"]]
            hit, complete = search_tree_match(roots, role_needle, text_needle)
            frames_complete = resolved.get("framesComplete", True) is True
            if hit is not None:
                results.append({"winId": wid, "status": "matched", "matched": hit})
            elif complete and frames_complete:
                results.append({"winId": wid, "status": "not_matched"})
            else:
                results.append({"winId": wid, "status": "incomplete"})
        except Exception as e:
            results.append({"winId": wid, "status": "error", "detail": str(e)})

    return {"ok": True, "results": results}


def prepare_fresh_atspi_state():
    """
    Disable and clear libatspi's local Accessible cache before each request so a persistent
    --server worker always queries live D-Bus state (never stale states, names, or children).
    Note: intentionally avoids GLib.MainContext.default().iteration() because dispatching
    libatspi's background D-Bus handlers on the default context can block synchronously.
    """
    try:
        desktop = Atspi.get_desktop(0)
        if desktop is not None:
            try:
                desktop.set_cache_mask(Atspi.Cache.NONE)
            except Exception:
                pass
            try:
                desktop.clear_cache()
            except Exception:
                pass
    except Exception:
        pass


def dispatch_request(session_bus, req):
    op = req.get("op")
    if op == "tree":
        return handle_tree(session_bus, req)
    if op == "click":
        return handle_click(session_bus, req)
    if op == "fill":
        return handle_fill(session_bus, req)
    if op == "wait_query":
        return handle_wait_query(session_bus, req)
    return {"ok": False, "code": "INVALID_PARAMS", "message": f"Unknown helper op: {op}"}


def run_server_loop(max_requests=200):
    session_bus = Gio.bus_get_sync(Gio.BusType.SESSION, None)
    Atspi.init()
    handled = 0

    for line in sys.stdin:
        raw = line.strip()
        if not raw:
            continue
        try:
            req = json.loads(raw)
            if not isinstance(req, dict):
                out = {"ok": False, "code": "INVALID_PARAMS", "message": "Request must be a JSON object"}
            else:
                prepare_fresh_atspi_state()
                out = dispatch_request(session_bus, req)
        except Exception as exc:
            out = {"ok": False, "code": "ATSPI_ERROR", "message": str(exc)}

        sys.stdout.write(json.dumps(out, ensure_ascii=False) + "\n")
        sys.stdout.flush()
        handled += 1
        if max_requests > 0 and handled >= max_requests:
            break


def main():
    if "--server" in sys.argv[1:]:
        max_req = 200
        argv = sys.argv[1:]
        for i, arg in enumerate(argv):
            if arg == "--max-requests" and i + 1 < len(argv):
                try:
                    max_req = max(1, int(argv[i + 1]))
                except ValueError:
                    pass
        run_server_loop(max_requests=max_req)
        return

    raw = sys.stdin.read()
    if not raw.strip():
        print(json.dumps({"ok": False, "code": "INVALID_PARAMS", "message": "Empty helper request"}))
        return

    req = json.loads(raw)
    session_bus = Gio.bus_get_sync(Gio.BusType.SESSION, None)
    Atspi.init()
    out = dispatch_request(session_bus, req)

    sys.stdout.write(json.dumps(out, ensure_ascii=False))
    sys.stdout.flush()


if __name__ == "__main__":
    try:
        main()
    except Exception as exc:
        suffix = "\n" if "--server" in sys.argv[1:] else ""
        sys.stdout.write(json.dumps({"ok": False, "code": "ATSPI_ERROR", "message": str(exc)}, ensure_ascii=False) + suffix)
        sys.stdout.flush()
