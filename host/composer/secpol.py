# SPDX-License-Identifier: Apache-2.0
"""Build an enforcing QNX security policy from a secpolgenerate recording.

A recording (cat /dev/secpolgenerate/policy on the develop image) allows everything
that happened while it ran, mistakes included. So:

  merge(recorded, generated)  keeps the recorded rules for the image's own services
                              (boot services, sshd, the root shell), removes every rule
                              about the Studio's component types (qcs_*), and appends the
                              rules generated from the model (policy.pol).
  compare(recorded, generated) lists what the components did on the develop image that
                              the generated rules don't allow (it would be denied once
                              enforced) and what the rules allow that was never used.
"""
import re

QCS = re.compile(r"\bqcs_\w+_t\b")


def strip_qcs(text):
    """The recording without anything about qcs_* types."""
    out, skip = [], False
    for line in text.splitlines():
        if line.startswith("# === "):
            skip = bool(re.match(r"# === Rules for type qcs_", line))
        if skip:
            continue
        s = line.strip()
        if re.fullmatch(r"type qcs_\w+;", s) or re.fullmatch(r"qcs_\w+_t", s):
            continue
        if QCS.search(line):
            # e.g. "settypeid:qcs_a_t,qcs_b_t" or "channel_connect:slogger_t,qcs_a_t"
            m = re.match(r"(\s*[\w/]+:)(.*)$", line)
            if m:
                keep = [x for x in m.group(2).split(",") if not QCS.fullmatch(x.strip())]
                if not keep:
                    continue
                line = m.group(1) + ",".join(keep)
            else:
                continue
        out.append(line)
    text = "\n".join(out) + "\n"
    # Blocks that became empty.
    text = re.sub(r"^allow(_attach)? [\w ]+\{\n\};\n", "", text, flags=re.M)
    text = re.sub(r"^allow \w+ \{\n\}:channel connect;\n", "", text, flags=re.M)
    return text


def merge(recorded, generated, system=""):
    base = strip_qcs(recorded)
    # Declarations first: the base's root-shell rules don't mention qcs types any more,
    # but the generated rules do, and every type must be declared before use.
    decl = "".join(m.group(0) for m in re.finditer(r"^type qcs_\w+;\n", generated, re.M))
    gen = re.sub(r"^type qcs_\w+;\n", "", generated, flags=re.M)
    return (f"# Security policy for system '{system}', built by QNX Composer Studio.\n"
            "# 1. The image's own services: recorded by secpolgenerate on the develop image,\n"
            "#    with every rule about qcs_* types removed.\n"
            "# 2. The components: generated from the model (policy.pol).\n\n"
            "# ---- component types\n" + decl +
            "\n# ---- 1. system (recorded)\n" + base +
            "\n# ---- 2. components (generated)\n" + gen)


def _rules(text):
    """{type: {"ability": {name: max or None}, "connect": set, "attach": set}} for qcs_* types."""
    out = {}
    get = lambda t: out.setdefault(t, {"ability": {}, "connect": set(), "attach": set()})
    for m in re.finditer(r"^allow (qcs_\w+_t) self:ability \{(.*?)\};", text, re.M | re.S):
        r = get(m.group(1))["ability"]
        for a in m.group(2).split():
            name, _, rng = a.partition(":")
            hi = None
            if rng:
                nums = [int(x) for x in re.findall(r"\d+", rng)]
                hi = max(nums) if nums and name == "priority" else rng
            r[name] = max(r.get(name) or 0, hi) if isinstance(hi, int) else hi
    for m in re.finditer(r"^allow (qcs_\w+_t) \{(.*?)\}:channel connect;", text, re.M | re.S):
        get(m.group(1))["connect"].update(m.group(2).split())
    for m in re.finditer(r"^allow (qcs_\w+_t) (qcs_\w+_t):channel connect;", text, re.M):
        get(m.group(1))["connect"].add(m.group(2))
    for m in re.finditer(r"^allow_attach (qcs_\w+_t) \{(.*?)\};", text, re.M | re.S):
        get(m.group(1))["attach"].update(m.group(2).split())
    return out


def compare(recorded, generated):
    """[{type, missing: [...], unused: [...]}] for every type in the generated policy."""
    rec, gen = _rules(recorded), _rules(generated)
    out = []
    for t in sorted(set(gen) | set(re.findall(r"^type (qcs_\w+_t);", generated, re.M))):
        g = gen.get(t, {"ability": {}, "connect": set(), "attach": set()})
        r = rec.get(t)
        if r is None:
            out.append({"type": t, "recorded": False, "missing": [], "unused": []})
            continue
        missing, unused = [], []
        for name, hi in r["ability"].items():
            if name not in g["ability"]:
                missing.append(f"ability {name}" + (f":0-{hi}" if isinstance(hi, int) else f":{hi}" if hi else ""))
            elif isinstance(hi, int) and isinstance(g["ability"][name], int) and hi > g["ability"][name]:
                missing.append(f"ability {name}:0-{hi} (generated allows 0-{g['ability'][name]})")
        for name in g["ability"]:
            if name not in r["ability"]:
                unused.append(f"ability {name}")
        missing += [f"connect to {x}" for x in sorted(r["connect"] - g["connect"])]
        unused += [f"connect to {x}" for x in sorted(g["connect"] - r["connect"])]
        missing += [f"attach {x}" for x in sorted(r["attach"] - g["attach"])]
        unused += [f"attach {x}" for x in sorted(g["attach"] - r["attach"])]
        out.append({"type": t, "recorded": True, "missing": missing, "unused": unused})
    return out
