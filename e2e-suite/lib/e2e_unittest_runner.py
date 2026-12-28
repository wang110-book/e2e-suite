"""Zero-dependency Python unittest runner with live JSONL case evidence."""

import argparse
import builtins
import inspect
import io
import json
import os
from pathlib import Path
import sys
import time
import unittest


def _norm_rel(path_str, root_dir):
    if not path_str:
        return None
    try:
        resolved = os.path.realpath(path_str)
        root_real = os.path.realpath(root_dir)
        rel = os.path.relpath(resolved, root_real)
        if not rel.startswith("..") and not os.path.isabs(rel):
            return rel.replace("\\", "/")
    except Exception:
        pass
    return str(path_str).replace("\\", "/")


def _test_file_and_id(test, root_dir):
    rel_file = None
    try:
        src = inspect.getsourcefile(test.__class__)
        if src:
            rel_file = _norm_rel(src, root_dir)
    except Exception:
        pass
    cls_name = test.__class__.__name__
    method_name = getattr(test, "_testMethodName", None)
    if rel_file and method_name:
        stable_id = f"{rel_file}::{cls_name}::{method_name}"
    else:
        stable_id = test.id()
    return rel_file, stable_id


def _to_repo_rel(path_str, root_real, root_cmp, cache):
    if not path_str:
        return None
    cached = cache.get(path_str)
    if cached is not None:
        return cached if cached else None
    res = ""
    try:
        if path_str.startswith("<"):
            res = ""
        else:
            resolved = os.path.realpath(path_str)
            cmp = os.path.normcase(resolved)
            prefix = root_cmp + os.sep
            if cmp.startswith(prefix):
                rel = resolved[len(root_real) + 1 :].replace("\\", "/")
                if (
                    rel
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
        cache[path_str] = res
    return res if res else None


MAX_DEPS = 500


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


class _JsonlTestResult(unittest.TextTestResult):
    def __init__(self, stream, descriptions, verbosity, root_dir, cases_fp, dep_tracker=None):
        super().__init__(stream, descriptions, verbosity)
        self._root_dir = root_dir
        self._cases_fp = cases_fp
        self._emitted = set()
        self._dep_tracker = dep_tracker
        self._cur_prev_profile = None
        self._cur_file = None
        self._cur_t0 = None

    def startTest(self, test):
        super().startTest(test)
        if self._dep_tracker is not None:
            rel_file, _ = _test_file_and_id(test, self._root_dir)
            self._cur_file = rel_file
            self._cur_t0 = time.monotonic()
            if rel_file:
                self._dep_tracker.begin_test(rel_file, test.__class__.__module__)
                prev = sys.getprofile()
                self._cur_prev_profile = prev
                cb = self._dep_tracker.profile_cb
                if prev is not None and callable(prev):
                    def _chained(frame, event, arg):
                        cb(frame, event, arg)
                        prev(frame, event, arg)
                    sys.setprofile(_chained)
                else:
                    sys.setprofile(cb)

    def stopTest(self, test):
        pending = getattr(self, "_pending_outcomes", None)
        if pending is not None:
            key = id(test)
            outcome = pending.pop(key, None)
            if outcome:
                self._emit(test, outcome)
        if self._dep_tracker is not None:
            try:
                if self._cur_file:
                    sys.setprofile(self._cur_prev_profile)
                    dur_ms = (time.monotonic() - (self._cur_t0 or time.monotonic())) * 1000.0
                    self._dep_tracker.end_test(self._cur_file, dur_ms)
            finally:
                self._cur_prev_profile = None
                self._cur_file = None
                self._cur_t0 = None
        super().stopTest(test)

    def _record_outcome(self, test, outcome):
        if not hasattr(self, "_pending_outcomes"):
            self._pending_outcomes = {}
        key = id(test)
        prev = self._pending_outcomes.get(key)
        # Never let "passed" override an earlier "failing" (e.g. subTest failure or tearDown error).
        if outcome == "failing" or prev != "failing":
            self._pending_outcomes[key] = outcome

    def _emit(self, test, outcome):
        if self._cases_fp is None:
            return
        rel_file, stable_id = _test_file_and_id(test, self._root_dir)
        key = (rel_file, stable_id)
        if key in self._emitted:
            return
        self._emitted.add(key)
        try:
            self._cases_fp.write(
                json.dumps(
                    {
                        "file": rel_file or "",
                        "name": stable_id,
                        "outcome": outcome,
                    },
                    ensure_ascii=False,
                )
                + "\n"
            )
            self._cases_fp.flush()
        except Exception:
            pass

    def addSuccess(self, test):
        super().addSuccess(test)
        self._record_outcome(test, "passed")

    def addFailure(self, test, err):
        super().addFailure(test, err)
        self._record_outcome(test, "failing")

    def addError(self, test, err):
        super().addError(test, err)
        self._record_outcome(test, "failing")

    def addSubTest(self, test, subtest, err):
        super().addSubTest(test, subtest, err)
        if err is not None:
            self._record_outcome(test, "failing")

    def addUnexpectedSuccess(self, test):
        super().addUnexpectedSuccess(test)
        self._record_outcome(test, "failing")

    def addSkip(self, test, reason):
        super().addSkip(test, reason)
        self._record_outcome(test, "skipped")

    def addExpectedFailure(self, test, err):
        super().addExpectedFailure(test, err)
        self._record_outcome(test, "skipped")


def _add_sys_path(p):
    p_str = str(p)
    if p_str not in sys.path:
        sys.path.insert(0, p_str)


def _iter_suite_tests(suite):
    for item in suite:
        if isinstance(item, unittest.TestSuite):
            yield from _iter_suite_tests(item)
        else:
            yield item


def _discover_pattern(loader, start_dir, pattern, top_level_dir, seen_ids, combined):
    try:
        suite = loader.discover(
            start_dir=str(start_dir),
            pattern=pattern,
            top_level_dir=str(top_level_dir),
        )
    except ImportError:
        return
    for test in _iter_suite_tests(suite):
        tid = test.id()
        if tid in seen_ids:
            continue
        seen_ids.add(tid)
        combined.addTest(test)


def _has_package_chain(directory, root_dir):
    cur = Path(directory).resolve()
    root_path = Path(root_dir).resolve()
    if cur == root_path:
        return False
    while cur != root_path:
        if not (cur / "__init__.py").is_file():
            return False
        parent = cur.parent
        if parent == cur:
            return False
        cur = parent
    return True


class _DepTracker:
    def __init__(self, root_dir, skip_paths, import_edges=None):
        self.root_real = os.path.realpath(str(root_dir))
        self.root_cmp = os.path.normcase(self.root_real).rstrip(os.sep)
        self.skip_paths = {os.path.normcase(os.path.realpath(p)) for p in skip_paths if p}
        self.cache = {}
        self.import_edges = import_edges or {}
        self.deps_by_file = {}
        self.dur_by_file = {}
        self.truncated_files = set()
        self.cap = MAX_DEPS
        self.seen_modules = set()
        self.cur_file = None
        self.cur_deps = None

    def _add_dep(self, deps, rel, rel_file=None):
        if rel in deps:
            return
        if len(deps) >= self.cap:
            target = rel_file or self.cur_file
            if target:
                self.truncated_files.add(target)
            return
        deps.add(rel)

    def _expand_import_edges(self, start_rel, deps, cap=MAX_DEPS):
        visited = set()
        stack = [start_rel]
        while stack:
            cur = stack.pop()
            if cur in visited:
                continue
            visited.add(cur)
            if cur not in deps:
                if len(deps) >= cap:
                    self.truncated_files.add(start_rel)
                    return
                deps.add(cur)
            for nxt in self.import_edges.get(cur, ()):
                if nxt not in visited:
                    stack.append(nxt)

    def begin_test(self, rel_file, mod_name):
        self.cur_file = rel_file
        deps = self.deps_by_file.setdefault(rel_file, set())
        deps.add(rel_file)
        self.cur_deps = deps
        key = (rel_file, mod_name)
        if mod_name and key not in self.seen_modules:
            self.seen_modules.add(key)
            self._expand_import_edges(rel_file, deps, self.cap)
            if _collect_module_graph_deps(mod_name, self.root_real, self.root_cmp, self.cache, deps, self.cap):
                self.truncated_files.add(rel_file)

    def end_test(self, rel_file, dur_ms):
        self.dur_by_file[rel_file] = self.dur_by_file.get(rel_file, 0.0) + max(0.0, dur_ms)
        self.cur_file = None
        self.cur_deps = None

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

    def profile_cb(self, frame, event, arg):
        if event != "call":
            return
        deps = self.cur_deps
        if deps is None or (self.cur_file and self.cur_file in self.truncated_files):
            return
        fn = frame.f_code.co_filename
        if fn:
            rel = _to_repo_rel(fn, self.root_real, self.root_cmp, self.cache)
            if rel:
                self._add_dep(deps, rel)


def main(argv=None):
    parser = argparse.ArgumentParser(add_help=False)
    parser.add_argument("--root", default=".")
    parser.add_argument("--start-dir", default="")
    parser.add_argument("--cases-file", default="")
    parser.add_argument("--deps-file", default="")
    parser.add_argument("targets", nargs="*")
    args = parser.parse_args(argv)

    root_dir = Path(args.root).resolve()
    cases_path = args.cases_file or os.environ.get("E2E_UNITTEST_CASES_FILE", "")
    deps_path = args.deps_file or os.environ.get("E2E_UNITTEST_DEPS_FILE", "")
    # Prevent child unittest subprocesses spawned inside tests from writing to parent's trace.
    os.environ.pop("E2E_UNITTEST_CASES_FILE", None)
    os.environ.pop("E2E_UNITTEST_DEPS_FILE", None)

    loader = unittest.TestLoader()
    combined = unittest.TestSuite()
    seen_ids = set()

    _add_sys_path(root_dir)

    import_edges = {}
    orig_import = builtins.__import__
    root_real_str = os.path.realpath(str(root_dir))
    root_cmp_str = os.path.normcase(root_real_str).rstrip(os.sep)
    import_cache = {}
    if deps_path:
        def _tracked_import(name, globals=None, locals=None, fromlist=(), level=0):
            mod = orig_import(name, globals, locals, fromlist, level)
            try:
                caller_file = globals.get("__file__") if isinstance(globals, dict) else None
                caller_rel = _to_repo_rel(caller_file, root_real_str, root_cmp_str, import_cache) if caller_file else None
                if caller_rel:
                    mfile = getattr(mod, "__file__", None)
                    mrel = _to_repo_rel(mfile, root_real_str, root_cmp_str, import_cache) if mfile else None
                    if mrel and mrel != caller_rel:
                        import_edges.setdefault(caller_rel, set()).add(mrel)
                    if fromlist:
                        base_name = mod.__name__
                        for attr in fromlist:
                            if attr == "*":
                                continue
                            sub = sys.modules.get(f"{base_name}.{attr}")
                            sfile = getattr(sub, "__file__", None) if sub is not None else None
                            srel = _to_repo_rel(sfile, root_real_str, root_cmp_str, import_cache) if sfile else None
                            if srel and srel != caller_rel:
                                import_edges.setdefault(caller_rel, set()).add(srel)
            except Exception:
                pass
            return mod
        builtins.__import__ = _tracked_import

    try:
        targets = [t for t in args.targets if t and t != "--"]
        if targets:
            for raw_target in targets:
                target_path = (root_dir / raw_target).resolve()
                if not target_path.is_file():
                    continue
                parent = target_path.parent
                _add_sys_path(parent)
                top_level = root_dir if _has_package_chain(parent, root_dir) else parent
                _discover_pattern(loader, parent, target_path.name, top_level, seen_ids, combined)
        else:
            if args.start_dir:
                start_dir = (root_dir / args.start_dir).resolve()
            elif (root_dir / "tests").is_dir():
                start_dir = root_dir / "tests"
            elif (root_dir / "test").is_dir():
                start_dir = root_dir / "test"
            else:
                start_dir = root_dir

            _add_sys_path(start_dir)
            top_level = root_dir if _has_package_chain(start_dir, root_dir) else start_dir
            _discover_pattern(loader, start_dir, "test*.py", top_level, seen_ids, combined)
            _discover_pattern(loader, start_dir, "*_test.py", top_level, seen_ids, combined)
    finally:
        builtins.__import__ = orig_import

    cases_fp = None
    dep_tracker = _DepTracker(root_dir, [cases_path, deps_path], import_edges) if deps_path else None
    orig_open = builtins.open
    orig_io_open = io.open
    orig_profile = sys.getprofile()
    diff_cov = None
    try:
        lib_dir = str(Path(__file__).resolve().parent)
        if lib_dir not in sys.path:
            sys.path.insert(0, lib_dir)
        from e2e_py_diff_cov import start_diff_cov
        diff_cov = start_diff_cov(str(root_dir))
    except Exception:
        diff_cov = None
    try:
        if cases_path:
            Path(cases_path).parent.mkdir(parents=True, exist_ok=True)
            cases_fp = orig_open(cases_path, "a", encoding="utf-8")

        if dep_tracker is not None:
            def _tracked_open(file, *oargs, **okwargs):
                dep_tracker.record_path(file)
                return orig_open(file, *oargs, **okwargs)
            def _tracked_io_open(file, *oargs, **okwargs):
                dep_tracker.record_path(file)
                return orig_io_open(file, *oargs, **okwargs)
            builtins.open = _tracked_open
            io.open = _tracked_io_open

        def result_factory(stream, descriptions, verbosity):
            return _JsonlTestResult(stream, descriptions, verbosity, str(root_dir), cases_fp, dep_tracker)

        runner = unittest.TextTestRunner(stream=sys.stderr, verbosity=2, resultclass=result_factory)
        result = runner.run(combined)
    finally:
        if diff_cov is not None:
            try:
                diff_cov.finish()
            except Exception:
                pass
        builtins.open = orig_open
        io.open = orig_io_open
        sys.setprofile(orig_profile)
        if cases_fp is not None:
            try:
                cases_fp.close()
            except Exception:
                pass
        if dep_tracker is not None and deps_path:
            try:
                Path(deps_path).parent.mkdir(parents=True, exist_ok=True)
                with orig_open(deps_path, "w", encoding="utf-8") as dfp:
                    for rel_file in sorted(dep_tracker.deps_by_file.keys()):
                        dfp.write(
                            json.dumps(
                                {
                                    "file": rel_file,
                                    "deps": sorted(dep_tracker.deps_by_file[rel_file]),
                                    "durationMs": round(dep_tracker.dur_by_file.get(rel_file, 0.0), 2),
                                    "truncated": rel_file in dep_tracker.truncated_files,
                                },
                                ensure_ascii=False,
                            )
                            + "\n"
                        )
            except Exception:
                pass

    if result.testsRun == 0:
        return 5
    return 0 if result.wasSuccessful() else 1


if __name__ == "__main__":
    raise SystemExit(main())
