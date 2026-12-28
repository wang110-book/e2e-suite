#!/usr/bin/env python3
"""Stdlib-only Python diff-line coverage tracer for e2e-suite.

Targets only changed .py files listed in E2E_DIFF_COV_FILES so overhead is
near-zero:
  - Python 3.12+: PEP 669 `sys.monitoring` with `DISABLE` per executed line
    (each line fires at most once per test run; uses free tool ID in 1..5 so
    it never collides with `sys.setprofile` / `coverage.py` / debuggers).
  - Python 3.8-3.11 (or when all slots 1..5 are busy): chained `sys.settrace`
    that immediately returns None for frames outside target files.
"""
import json
import os
import sys


def _canon(path_str):
    try:
        return os.path.normcase(os.path.realpath(path_str))
    except Exception:
        return os.path.normcase(os.path.abspath(path_str))


class _DiffCovTracker:
    def __init__(self, target_map, out_path):
        # target_map: canonical realpath -> repo-relative posix path
        self.target_map = target_map
        self.out_path = out_path
        self.executed = {rel: set() for rel in target_map.values()}
        self._file_cache = {}
        self.backend = "none"
        self._tool_id = None
        self._prev_trace = None
        self._finished = False

    def _rel_for(self, filename):
        if not filename:
            return None
        cached = self._file_cache.get(filename)
        if cached is not None:
            return cached if cached else None
        if filename.startswith("<"):
            self._file_cache[filename] = ""
            return None
        rel = self.target_map.get(_canon(filename))
        if len(self._file_cache) < 4000:
            self._file_cache[filename] = rel or ""
        return rel

    def start(self):
        if self._start_sys_monitoring():
            return self
        self._start_settrace()
        return self

    def _start_sys_monitoring(self):
        mon = getattr(sys, "monitoring", None)
        if mon is None:
            return False
        chosen = None
        for tid in (1, 2, 3, 4, 5):
            try:
                if mon.get_tool(tid) is None:
                    mon.use_tool_id(tid, "e2e_diff_cov")
                    chosen = tid
                    break
            except (ValueError, RuntimeError):
                continue
        if chosen is None:
            return False
        try:
            events = mon.events
            disable = mon.DISABLE
            self._tool_id = chosen
            self.backend = "sys.monitoring"

            def _on_py_start(code, _offset):
                if self._finished:
                    return disable
                rel = self._rel_for(code.co_filename)
                if not rel:
                    return disable
                try:
                    mon.set_local_events(chosen, code, events.LINE)
                except Exception:
                    pass
                return disable

            def _on_line(code, line_number):
                if self._finished:
                    return disable
                rel = self._rel_for(code.co_filename)
                if rel and isinstance(line_number, int) and line_number > 0:
                    self.executed[rel].add(line_number)
                return disable

            mon.register_callback(chosen, events.PY_START, _on_py_start)
            mon.register_callback(chosen, events.LINE, _on_line)
            mon.set_events(chosen, events.PY_START)
            return True
        except Exception:
            try:
                mon.set_events(chosen, 0)
                mon.free_tool_id(chosen)
            except Exception:
                pass
            self._tool_id = None
            self.backend = "none"
            return False

    def _start_settrace(self):
        try:
            prev = sys.gettrace()
        except Exception:
            return
        if prev is not None and not callable(prev):
            return
        self._prev_trace = prev
        self.backend = "settrace"

        def _local_trace(frame, event, arg):
            if self._finished:
                return None
            if event == "line":
                rel = self._rel_for(frame.f_code.co_filename)
                if rel:
                    self.executed[rel].add(frame.f_lineno)
            if prev is not None:
                return prev(frame, event, arg)
            return _local_trace

        def _global_trace(frame, event, arg):
            if self._finished:
                return None
            if event == "call":
                rel = self._rel_for(frame.f_code.co_filename)
                if rel:
                    return _local_trace
                if prev is not None:
                    return prev(frame, event, arg)
                return None
            return None

        try:
            sys.settrace(_global_trace)
        except Exception:
            self.backend = "none"

    def finish(self):
        if self._finished:
            return
        self._finished = True
        if self.backend == "sys.monitoring" and self._tool_id is not None:
            mon = getattr(sys, "monitoring", None)
            if mon is not None:
                tid = self._tool_id
                try:
                    mon.set_events(tid, 0)
                    mon.register_callback(tid, mon.events.PY_START, None)
                    mon.register_callback(tid, mon.events.LINE, None)
                    mon.free_tool_id(tid)
                except Exception:
                    pass
            self._tool_id = None
        elif self.backend == "settrace":
            try:
                sys.settrace(self._prev_trace)
            except Exception:
                pass
        if self.out_path:
            try:
                parent = os.path.dirname(self.out_path)
                if parent:
                    os.makedirs(parent, exist_ok=True)
                payload = {
                    "version": 1,
                    "backend": self.backend,
                    "executedLines": {
                        rel: sorted(lines) for rel, lines in sorted(self.executed.items())
                    },
                }
                with open(self.out_path, "w", encoding="utf-8") as fp:
                    json.dump(payload, fp, ensure_ascii=False)
            except Exception:
                pass


def start_diff_cov(root_dir=None):
    raw_files = os.environ.pop("E2E_DIFF_COV_FILES", "")
    out_path = os.environ.pop("E2E_DIFF_COV_OUT", "")
    env_root = os.environ.pop("E2E_DIFF_COV_ROOT", "")
    if not raw_files or not out_path:
        return None
    root = env_root or root_dir or os.getcwd()
    try:
        items = json.loads(raw_files)
    except Exception:
        return None
    if not isinstance(items, list) or not items:
        return None
    target_map = {}
    for rel in items:
        if not isinstance(rel, str) or not rel:
            continue
        clean_rel = rel.replace("\\", "/").lstrip("./")
        abs_path = os.path.join(root, *clean_rel.split("/"))
        target_map[_canon(abs_path)] = clean_rel
    if not target_map:
        return None
    return _DiffCovTracker(target_map, out_path).start()
