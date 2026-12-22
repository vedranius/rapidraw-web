# RapidRAW Web studio: applies a chain of GIMP/GEGL filters to one image, without a window.
# Run by apps.mjs as:  gimp-console -idfs --batch-interpreter=python-fu-eval -b <loader> --quit
# RR_STUDIO_JOB points to a JSON file:
#   {"input": "a.tif", "output": "b.png", "filters": [{"op": "gegl:mirrors", "params": {"n-segs": 5}}]}
#   {"list": true}      every filter GIMP has, with its parameters
# The answer is written to <job file>.result. Filters are data (an operation name and numbers), never code, and the
# operations that read or write files are refused.
import json
import os
import re
import traceback

import gi

gi.require_version("Gimp", "3.0")
gi.require_version("Gegl", "0.4")
from gi.repository import Gegl, Gimp, Gio, GObject  # noqa: E402

BLOCKED = re.compile(r"load|save|sink|source|open-buffer|write-buffer|v4l|display|introspect|gegl:gegl|pixbuf|copy-buffer|npy|ff-|layer$|text$|lcms")


def choices(spec):
    """{nick: value} of an enum parameter (old and new PyGObject)"""
    cls = type(spec.get_default_value())
    values = cls.__enum_values__.values() if hasattr(cls, "__enum_values__") else list(cls)
    return {getattr(e, "value_nick", None) or str(e.name).lower().replace("_", "-"): e for e in values}


def describe(op):
    out = {}
    for p in Gegl.Operation.list_properties(op):
        d = {"type": p.value_type.name}
        for k in ("minimum", "maximum"):
            v = getattr(p, k, None)
            if isinstance(v, (int, float)) and abs(v) < 1e9:
                d[k[:3]] = round(v, 4)
        if p.value_type.is_a(GObject.TYPE_ENUM):
            d["values"] = list(choices(p))
        v = p.get_default_value()
        if isinstance(v, (int, float, bool, str)):
            d["default"] = v
        out[p.name] = d
    return out


def usable(op):
    return op.startswith("gegl:") and not BLOCKED.search(op)


def value_for(spec, value):
    if spec.value_type.name == "GeglColor":
        return Gegl.Color.new(str(value))
    if spec.value_type.is_a(GObject.TYPE_ENUM):
        known = choices(spec)
        if value not in known:
            raise ValueError(f"{spec.name}: unknown value {value}; one of {', '.join(known)}")
        return known[value]
    if spec.value_type.name == "gboolean":
        return bool(value)
    if spec.value_type.name in ("gint", "guint"):
        value = int(round(value))
    elif spec.value_type.name == "gdouble":
        value = float(value)
    else:
        raise ValueError(f"{spec.name}: parameters of type {spec.value_type.name} are not supported")
    if not spec.minimum <= value <= spec.maximum:
        raise ValueError(f"{spec.name} {value} is outside {spec.minimum:g}..{spec.maximum:g}")
    return value


def run(job):
    Gegl.init(None)
    ops = set(Gegl.list_operations())
    if job.get("list"):
        return {"filters": {op: describe(op) for op in sorted(ops) if usable(op)}}
    image = Gimp.file_load(Gimp.RunMode.NONINTERACTIVE, Gio.File.new_for_path(job["input"]))
    drawable = image.flatten()
    if job.get("alpha"):
        drawable.add_alpha()
    for f in job["filters"]:
        op = f["op"]
        if op not in ops or not usable(op):
            raise ValueError(f"GIMP has no usable filter {op}")
        specs = {p.name: p for p in Gegl.Operation.list_properties(op)}
        flt = Gimp.DrawableFilter.new(drawable, op, None)
        cfg = flt.get_config()
        for k, v in (f.get("params") or {}).items():
            if k not in specs:
                raise ValueError(f"{op} has no parameter {k}; it has {', '.join(specs)}")
            value = value_for(specs[k], v)
            # GIMP's filter settings hold a choice as its name, and quietly keep the default when they get the enum itself
            if specs[k].value_type.is_a(GObject.TYPE_ENUM) and cfg.find_property(k).value_type == GObject.TYPE_STRING:
                value = v
            cfg.set_property(k, value)
            now = cfg.get_property(k)
            if isinstance(value, (int, float, str)) and (abs(now - value) > 1e-3 * max(1, abs(value)) if isinstance(value, (int, float)) else now != value):
                raise ValueError(f"{op}: GIMP did not take {k} = {v} (it stays {now})")
        flt.update()
        drawable.merge_filter(flt)
    Gimp.file_save(Gimp.RunMode.NONINTERACTIVE, image, Gio.File.new_for_path(job["output"]), None)
    size = [image.get_width(), image.get_height()]
    image.delete()
    return {"output": job["output"], "size": size}


job_file = os.environ["RR_STUDIO_JOB"]
try:
    with open(job_file, encoding="utf-8") as fh:
        result = run(json.load(fh))
except Exception as e:  # noqa: BLE001 - reported to the relay
    result = {"error": f"{type(e).__name__}: {e}", "trace": traceback.format_exc()[-1500:]}
with open(job_file + ".result", "w", encoding="utf-8") as fh:
    json.dump(result, fh)
