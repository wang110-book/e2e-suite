"""Zero-dependency pytest plugin for per-file runtime dependency & case tracing."""

import builtins
import inspect
import io
import json
import os
import sys
import time


MAX_DEPS = 500

# Immediately strip env vars on import so child pytest subprocesses spawned by
# tests never inherit or pollute the parent run's trace files.
_deps_path = os.environ.pop("E2E_PYTEST_DEPS_FILE", "")
_cases_path = os.environ.pop("E2E_PYTEST_CASES_FILE", "")
_root_env = os.environ.pop("E2E_PYTEST_ROOT", "")
_method_spec_active = bool(os.environ.get("E2E_GATE_METHOD_SPEC"))
_enabled = bool(_deps_path) and not _method_spec_active

try:
    from e2e_py_diff_cov import start_diff_cov as _start_diff_cov
except ImportError:
    _start_diff_cov = None


def _to_repo_rel(path_str, root_real, root_cmp, cache):
    if not path_str:
        return None
    cache_key = path_str if os.path.isabs(path_str) else (os.getcwd(), path_str)
    cached = cache.get(cache_key)
    if cached is not None:
        return cached if cached else None
    res = ""
    try:
        if path_str.startswith("<"):
            res = ""
        else:
            root_clean = root_real.rstrip(os.sep)
            resolved = os.path.realpath(path_str)
            cmp = os.path.normcase(resolved)
            prefix = root_cmp.rstrip(os.sep) + os.sep
            if cmp.startswith(prefix):
                rel = os.path.relpath(resolved, root_clean).replace("\\", "/")
                base = rel.rsplit("/", 1)[-1]
                if (
                    rel
                    and not (base.startswith("[") and base.endswith("]"))
                    and rel != ".git"
                    and not rel.startswith(".git/")
                    and not rel.startswith("__pycache__/")
                    and "/__pycache__/" not in rel
                    and not rel.startswith("node_modules/")
                    and "/node_modules/" not in rel
                    and "/site-packages/" not in ("/" + rel)
                    and "/dist-packages/" not in ("/" + rel)
                    and not rel.startswith(".venv/")
                    and "/.venv/" not in rel
                    and not rel.startswith("venv/")
                ):
                    res = rel
    except Exception:
        res = ""
    if len(cache) < 2000:
        cache[cache_key] = res
    return res if res else None


def _collect_module_graph_deps(mod_name, root_real, root_cmp, cache, out_set, cap=MAX_DEPS):
    if not mod_name or mod_name not in sys.modules:
        return False
    truncated = False
    visited = set()
    stack = [sys.modules[mod_name]]
    while stack:
        mod = stack.pop()
        if mod is None or id(mod) in visited:
            continue
        visited.add(id(mod))
        mfile = getattr(mod, "__file__", None)
        rel = _to_repo_rel(mfile, root_real, root_cmp, cache) if mfile else None
        if not rel:
            continue
        if rel not in out_set:
            if len(out_set) >= cap:
                truncated = True
                break
            out_set.add(rel)
        try:
            vals = list(getattr(mod, "__dict__", {}).values())
        except Exception:
            continue
        for val in vals:
            sub = None
            if inspect.ismodule(val):
                sub = val
            else:
                vmod = getattr(val, "__module__", None)
                if isinstance(vmod, str) and vmod in sys.modules:
                    sub = sys.modules.get(vmod)
            if sub is not None and id(sub) not in visited:
                sfile = getattr(sub, "__file__", None)
                if sfile and _to_repo_rel(sfile, root_real, root_cmp, cache):
                    stack.append(sub)
    return truncated


class _PytestDepTracker:
    def __init__(self, root_dir, deps_path, cases_path):
        self.root_real = os.path.realpath(str(root_dir))
        self.root_cmp = os.path.normcase(self.root_real).rstrip(os.sep)
        self.deps_path = deps_path
        self.cases_path = cases_path
        self.skip_paths = {
            os.path.normcase(os.path.realpath(p)) for p in (deps_path, cases_path) if p
        }
        self.cache = {}
        self.import_edges = {}
        self.deps_by_file = {}
        self.dur_by_file = {}
        self.truncated_files = set()
        self.seen_modules = set()
        self.cap = MAX_DEPS
        self.cur_file = None
        self.cur_deps = None
        self.cases_fp = None
        self.orig_open = builtins.open
        self.orig_io_open = io.open
        self.orig_import = builtins.__import__
        self.installed = False
        self.finished = False

    def _add_dep(self, deps, rel, rel_file=None):
        if rel in deps:
            return
        if len(deps) >= self.cap:
            target = rel_file or self.cur_file
            if target:
                self.truncated_files.add(target)
            return
        deps.add(rel)

    def _expand_import_edges(self, start_rel, deps):
        visited = set()
        stack = [start_rel]
        while stack:
            cur = stack.pop()
            if cur in visited:
                continue
            visited.add(cur)
            if cur not in deps:
                if len(deps) >= self.cap:
                    self.truncated_files.add(start_rel)
                    return
                deps.add(cur)
            for nxt in self.import_edges.get(cur, ()):
                if nxt not in visited:
                    stack.append(nxt)

    def _record_edge(self, caller_rel, target_file):
        if not caller_rel or not target_file:
            return
        trel = _to_repo_rel(target_file, self.root_real, self.root_cmp, self.cache)
        if trel and trel != caller_rel:
            edges = self.import_edges.setdefault(caller_rel, set())
            if trel not in edges:
                edges.add(trel)
                if self.cur_deps is not None and self.cur_file == caller_rel:
                    self._add_dep(self.cur_deps, trel)

    def _tracked_import(self, name, globals=None, locals=None, fromlist=(), level=0):
        mod = self.orig_import(name, globals, locals, fromlist, level)
        try:
            caller_file = globals.get("__file__") if isinstance(globals, dict) else None
            caller_rel = (
                _to_repo_rel(caller_file, self.root_real, self.root_cmp, self.cache)
                if caller_file
                else None
            )
            if caller_rel:
                self._record_edge(caller_rel, getattr(mod, "__file__", None))
                # Walk every dotted prefix for `import pkg.sub.leaf` (returns top-level `pkg`).
                if isinstance(name, str) and name:
                    pkg = globals.get("__package__") if isinstance(globals, dict) else ""
                    full_name = name
                    if level and level > 0 and pkg:
                        parts = pkg.split(".")
                        base_parts = parts[: max(0, len(parts) - (level - 1))]
                        full_name = ".".join(base_parts + ([name] if name else []))
                    parts = full_name.split(".")
                    acc = ""
                    for part in parts:
                        acc = f"{acc}.{part}" if acc else part
                        sub_mod = sys.modules.get(acc)
                        if sub_mod is not None:
                            self._record_edge(caller_rel, getattr(sub_mod, "__file__", None))
                if fromlist:
                    base_name = getattr(mod, "__name__", "")
                    for attr in fromlist:
                        if attr == "*":
                            continue
                        sub = sys.modules.get(f"{base_name}.{attr}")
                        if sub is not None:
                            self._record_edge(caller_rel, getattr(sub, "__file__", None))
                        else:
                            # Capture re-exported symbol's defining module.
                            sym = getattr(mod, attr, None)
                            sym_mod_name = getattr(sym, "__module__", None) if sym is not None else None
                            sym_mod = sys.modules.get(sym_mod_name) if sym_mod_name else None
                            if sym_mod is not None:
                                self._record_edge(caller_rel, getattr(sym_mod, "__file__", None))
        except Exception:
            pass
        return mod

    def _tracked_open(self, file, *args, **kwargs):
        self.record_path(file)
        return self.orig_open(file, *args, **kwargs)

    def _tracked_io_open(self, file, *args, **kwargs):
        self.record_path(file)
        return self.orig_io_open(file, *args, **kwargs)

    def record_path(self, raw_path):
        deps = self.cur_deps
        if deps is None or (self.cur_file and self.cur_file in self.truncated_files):
            return
        try:
            if isinstance(raw_path, bytes):
                raw_str = os.fsdecode(raw_path)
            elif isinstance(raw_path, os.PathLike):
                raw_str = os.fspath(raw_path)
            elif isinstance(raw_path, str):
                raw_str = raw_path
            else:
                return
            if not raw_str or raw_str.startswith("<"):
                return
            if self.skip_paths:
                resolved = os.path.normcase(os.path.realpath(raw_str))
                if resolved in self.skip_paths:
                    return
            rel = _to_repo_rel(raw_str, self.root_real, self.root_cmp, self.cache)
            if rel:
                self._add_dep(deps, rel)
        except Exception:
            pass

    def install(self):
        if self.installed:
            return
        self.installed = True
        builtins.__import__ = self._tracked_import
        builtins.open = self._tracked_open
        io.open = self._tracked_io_open
        if self.cases_path:
            try:
                os.makedirs(os.path.dirname(self.cases_path), exist_ok=True)
                self.cases_fp = self.orig_open(self.cases_path, "a", encoding="utf-8")
            except Exception:
                self.cases_fp = None

    def item_rel_file(self, item):
        raw = getattr(item, "path", None) or getattr(item, "fspath", None)
        if raw is not None:
            rel = _to_repo_rel(os.fspath(raw), self.root_real, self.root_cmp, self.cache)
            if rel:
                return rel
        loc = getattr(item, "location", None)
        if loc and loc[0]:
            rel = _to_repo_rel(str(loc[0]), self.root_real, self.root_cmp, self.cache)
            if rel:
                return rel
        return None

    def run_with_tracing(self, rel_file, mod_name):
        self.cur_file = rel_file
        deps = self.deps_by_file.setdefault(rel_file, set())
        deps.add(rel_file)
        self.cur_deps = deps
        key = (rel_file, mod_name)
        if mod_name and key not in self.seen_modules:
            self.seen_modules.add(key)
            self._expand_import_edges(rel_file, deps)
            if _collect_module_graph_deps(
                mod_name, self.root_real, self.root_cmp, self.cache, deps, self.cap
            ):
                self.truncated_files.add(rel_file)

        prev_profile = None
        can_chain = False
        try:
            prev_profile = sys.getprofile()
            can_chain = prev_profile is None or callable(prev_profile)
        except Exception:
            can_chain = False

        if can_chain:
            def _profile_cb(frame, event, arg):
                if event == "call":
                    d = self.cur_deps
                    if d is not None and not (self.cur_file and self.cur_file in self.truncated_files):
                        fn = frame.f_code.co_filename
                        if fn:
                            r = _to_repo_rel(fn, self.root_real, self.root_cmp, self.cache)
                            if r:
                                self._add_dep(d, r)
                if prev_profile is not None:
                    prev_profile(frame, event, arg)

            try:
                sys.setprofile(_profile_cb)
            except Exception:
                can_chain = False

        return prev_profile, can_chain

    def end_tracing(self, rel_file, dur_ms, prev_profile, did_set):
        if did_set:
            try:
                sys.setprofile(prev_profile)
            except Exception:
                pass
        self.dur_by_file[rel_file] = self.dur_by_file.get(rel_file, 0.0) + max(0.0, dur_ms)
        self.cur_file = None
        self.cur_deps = None

    def emit_case(self, nodeid, outcome):
        if self.cases_fp is None:
            return
        file_part = nodeid.split("::", 1)[0] if "::" in nodeid else nodeid
        rel = _to_repo_rel(file_part, self.root_real, self.root_cmp, self.cache)
        if not rel and not os.path.isabs(file_part):
            rel = file_part.replace("\\", "/")
        try:
            self.cases_fp.write(
                json.dumps(
                    {
                        "file": rel or "",
                        "name": nodeid,
                        "outcome": outcome,
                    },
                    ensure_ascii=False,
                )
                + "\n"
            )
            self.cases_fp.flush()
        except Exception:
            pass

    def finish(self):
        if self.finished:
            return
        self.finished = True
        try:
            if builtins.__import__ == self._tracked_import:
                builtins.__import__ = self.orig_import
        except Exception:
            pass
        try:
            if builtins.open == self._tracked_open:
                builtins.open = self.orig_open
        except Exception:
            pass
        try:
            if io.open == self._tracked_io_open:
                io.open = self.orig_io_open
        except Exception:
            pass
        if self.cases_fp is not None:
            try:
                self.cases_fp.close()
            except Exception:
                pass
            self.cases_fp = None
        try:
            os.makedirs(os.path.dirname(self.deps_path), exist_ok=True)
            with self.orig_open(self.deps_path, "w", encoding="utf-8") as dfp:
                for rel_file in sorted(self.deps_by_file.keys()):
                    dfp.write(
                        json.dumps(
                            {
                                "file": rel_file,
                                "deps": sorted(self.deps_by_file[rel_file]),
                                "durationMs": round(self.dur_by_file.get(rel_file, 0.0), 2),
                                "truncated": rel_file in self.truncated_files,
                            },
                            ensure_ascii=False,
                        )
                        + "\n"
                    )
        except Exception:
            pass


_tracker = None
_diff_cov = None
if _enabled:
    try:
        import pytest as _pytest

        _tracker = _PytestDepTracker(_root_env or os.getcwd(), _deps_path, _cases_path)
        _tracker.install()
        if _start_diff_cov is not None:
            try:
                _diff_cov = _start_diff_cov(_root_env or os.getcwd())
            except Exception:
                _diff_cov = None

        _case_outcomes = {}

        def _attribute_conftest_and_fixtures(item, rel_file):
            deps = _tracker.deps_by_file.setdefault(rel_file, set())
            # Walk ancestor directories up to repo root for conftest.py.
            cur = os.path.dirname(os.path.join(_tracker.root_real, rel_file))
            root_clean = _tracker.root_real.rstrip(os.sep)
            while True:
                cf = os.path.join(cur, "conftest.py")
                if os.path.isfile(cf):
                    crel = _to_repo_rel(cf, _tracker.root_real, _tracker.root_cmp, _tracker.cache)
                    if crel:
                        _tracker._add_dep(deps, crel)
                if os.path.normcase(cur.rstrip(os.sep)) == os.path.normcase(root_clean):
                    break
                parent = os.path.dirname(cur)
                if parent == cur:
                    break
                cur = parent
            # Attribute fixture-defining modules for every fixture requested by item.
            fi = getattr(item, "_fixtureinfo", None)
            name2defs = getattr(fi, "name2fixturedefs", None) if fi is not None else None
            if isinstance(name2defs, dict):
                for fname in getattr(item, "fixturenames", ()):
                    for fdef in name2defs.get(fname, ()):
                        func = getattr(fdef, "func", None)
                        code = getattr(func, "__code__", None) if func is not None else None
                        fn = getattr(code, "co_filename", None) if code is not None else None
                        if fn:
                            frel = _to_repo_rel(fn, _tracker.root_real, _tracker.root_cmp, _tracker.cache)
                            if frel:
                                _tracker._add_dep(deps, frel)

        @_pytest.hookimpl(hookwrapper=True)
        def pytest_runtest_protocol(item, nextitem):
            rel_file = _tracker.item_rel_file(item)
            if not rel_file:
                yield
                return
            _attribute_conftest_and_fixtures(item, rel_file)
            mod_name = getattr(getattr(item, "module", None), "__name__", None)
            t0 = time.monotonic()
            prev_profile, did_set = _tracker.run_with_tracing(rel_file, mod_name)
            try:
                yield
            finally:
                dur_ms = (time.monotonic() - t0) * 1000.0
                _tracker.end_tracing(rel_file, dur_ms, prev_profile, did_set)

        def pytest_runtest_logreport(report):
            when = getattr(report, "when", "")
            nodeid = getattr(report, "nodeid", "")
            if not nodeid:
                return
            prev = _case_outcomes.get(nodeid)
            if when == "call":
                if report.passed:
                    _case_outcomes[nodeid] = prev if prev == "failing" else "passed"
                elif report.failed:
                    _case_outcomes[nodeid] = "failing"
                elif report.skipped and prev != "failing":
                    _case_outcomes[nodeid] = "skipped"
            elif when == "setup":
                if report.failed:
                    _case_outcomes[nodeid] = "failing"
                elif report.skipped and prev != "failing":
                    _case_outcomes[nodeid] = "skipped"
            elif when == "teardown":
                if report.failed:
                    _case_outcomes[nodeid] = "failing"

        def pytest_runtest_logfinish(nodeid, location):
            outcome = _case_outcomes.pop(nodeid, None)
            if outcome:
                _tracker.emit_case(nodeid, outcome)

        def pytest_sessionfinish(session, exitstatus):
            for nodeid, outcome in list(_case_outcomes.items()):
                _tracker.emit_case(nodeid, outcome)
            _case_outcomes.clear()
            if _diff_cov is not None:
                try:
                    _diff_cov.finish()
                except Exception:
                    pass
            _tracker.finish()
    except Exception:
        if _diff_cov is not None:
            try:
                _diff_cov.finish()
            except Exception:
                pass
        if _tracker is not None:
            _tracker.finish()
