"""Per-run pytest call evidence; collection alone is never method execution."""

import ast
import dis
import hashlib
import inspect
import json
import os
from pathlib import Path
import sys
import threading
import types

import pytest


# A pytest subprocess started by a test must not publish to its parent's trace.
_spec_path = os.environ.pop("E2E_GATE_METHOD_SPEC", None)
_trace_path = os.environ.pop("E2E_GATE_METHOD_TRACE", None)
_probe = None


def _realpath(file):
    return os.path.normcase(os.path.realpath(file))


class _Probe:
    def __init__(self, spec_path, trace_path):
        self.trace_path = trace_path
        self.nonce = None
        self.complete = True
        self.finished = False
        self.active = False
        self.methods = []
        self.targets = {}
        self.sources = {}
        self.callbacks = None
        try:
            spec = json.loads(Path(spec_path).read_text(encoding="utf-8"))
            self.nonce = spec.get("nonce")
            if spec.get("version") != 1 or not isinstance(self.nonce, str) or not self.nonce:
                raise ValueError("invalid probe specification")
            seen = set()
            for method in spec["methods"]:
                if method["id"] in seen:
                    raise ValueError("duplicate method identity")
                seen.add(method["id"])
                self._target(method)
        except Exception:
            self.complete = False

    def _target(self, method):
        file, name, line = method["file"], method["name"], method["line"]
        if not os.path.isabs(file) or type(line) is not int or line < 1:
            raise ValueError("invalid method location")
        canonical = _realpath(file)
        if canonical not in self.sources:
            raw = Path(file).read_bytes()
            digest = hashlib.sha256(raw).hexdigest()
            tree = ast.parse(raw, filename=file)
            # Compiling defines code objects without importing or executing the module.
            module = compile(tree, file, "exec", dont_inherit=True)
            self.sources[canonical] = (digest, tree, module)
        digest, tree, module = self.sources[canonical]
        definitions = [node for node in tree.body
                       if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)) and node.name == name]
        if digest != method["digest"] or len(definitions) != 1 or definitions[0].lineno != line:
            raise ValueError("ambiguous or changed method definition")
        definition = definitions[0]
        first = min([line, *[decorator.lineno for decorator in definition.decorator_list]])
        codes = [code for code in module.co_consts if isinstance(code, types.CodeType)
                 and code.co_name == name and code.co_firstlineno == first
                 and getattr(code, "co_qualname", name) == name]
        if len(codes) != 1:
            raise ValueError("unsupported method definition")
        lazy = codes[0].co_flags & (inspect.CO_GENERATOR | inspect.CO_COROUTINE | inspect.CO_ASYNC_GENERATOR)
        resume = next((op.offset for op in dis.get_instructions(codes[0])
                       if op.opname == "RESUME" and op.arg == 0), None) if lazy else -1
        if resume is None:
            raise ValueError("unsupported lazy function tracing")
        record = {key: method[key] for key in ("id", "file", "name", "line", "digest")}
        record["traceCallers"] = bool(method.get("traceCallers"))
        record["calls"] = 0
        self.methods.append(record)
        self.targets.setdefault((name, first), []).append((canonical, codes[0], resume, record))

    def record(self, frame, event):
        if not self.active or event != "call":
            return
        code = frame.f_code
        candidates = self.targets.get((code.co_name, code.co_firstlineno), ())
        if not candidates:
            return
        canonical = _realpath(code.co_filename)
        for file, expected, resume, record in candidates:
            # Exact definition and code distinguish same-name functions, including
            # a nested function in the very same source file or a replaced callable.
            # A lazy function must first enter its body during a test phase.
            # close/throw can emit call events at an existing yield without a new
            # invocation; collection-started objects must not earn fresh evidence.
            if canonical == file and code == expected and (resume < 0 or frame.f_lasti == resume):
                record["calls"] += 1
                if record.get("traceCallers") and getattr(self, "caller", None):
                    callers = record.setdefault("callers", [])
                    if self.caller not in callers:
                        callers.append(self.caller)

    def begin(self):
        if self.active or not self.complete:
            self.complete = False
            return False
        try:
            previous_main, previous_thread = sys.getprofile(), threading.getprofile()
        except Exception:
            self.complete = False
            return False
        # A C profiler object (for example cProfile.Profile) cannot be chained as
        # a Python callback. Leave it intact and decline to provide call evidence.
        if any(previous is not None and not callable(previous)
               for previous in (previous_main, previous_thread)):
            self.complete = False
            return False

        def main_profile(frame, event, arg):
            try:
                self.record(frame, event)
            except Exception:
                self.complete = False
            if previous_main is not None:
                previous_main(frame, event, arg)

        def thread_profile(frame, event, arg):
            try:
                self.record(frame, event)
            except Exception:
                self.complete = False
            if previous_thread is not None:
                previous_thread(frame, event, arg)
            # Restore a surviving thread at its first event outside a test phase.
            if not self.active:
                try:
                    if sys.getprofile() is thread_profile:
                        sys.setprofile(previous_thread)
                except Exception:
                    self.complete = False

        self.callbacks = (main_profile, thread_profile, previous_main, previous_thread)
        self.active = True
        try:
            threading.setprofile(thread_profile)
            sys.setprofile(main_profile)
        except Exception:
            self.complete = False
            self.end()
            return False
        return True

    def end(self):
        self.active = False
        if self.callbacks is None:
            self.complete = False
            return
        main, thread, previous_main, previous_thread = self.callbacks
        self.callbacks = None
        for get, set_profile, installed, previous in (
            (sys.getprofile, sys.setprofile, main, previous_main),
            (threading.getprofile, threading.setprofile, thread, previous_thread),
        ):
            try:
                if get() is installed:
                    set_profile(previous)
                else:
                    self.complete = False
            except Exception:
                self.complete = False

    def finish(self, exitstatus):
        if self.finished:
            return
        if self.active:
            self.complete = False
            self.end()
        self.finished = True
        if int(exitstatus) not in (0, 1):
            self.complete = False
        try:
            for file, (digest, _, _) in self.sources.items():
                if hashlib.sha256(Path(file).read_bytes()).hexdigest() != digest:
                    self.complete = False
            payload = {"version": 1, "nonce": self.nonce, "complete": self.complete, "methods": self.methods}
            # Missing, truncated or duplicate output is rejected by the observer.
            with open(self.trace_path, "x", encoding="utf-8") as output:
                json.dump(payload, output)
        except (OSError, ValueError):
            pass


def pytest_configure(config):
    global _probe
    if not _spec_path or not _trace_path:
        return
    if _probe is not None:
        _probe.complete = False
        return
    _probe = _Probe(_spec_path, _trace_path)
    # Separate worker interpreters need their own authenticated traces; unsupported
    # distributed execution supplies no evidence instead of pooling partial data.
    if hasattr(config, "workerinput") or config.getoption("numprocesses", default=None):
        _probe.complete = False


def _phase(item):
    if _probe is None:
        yield
        return
    _probe.caller = str(Path(item.path).resolve())
    installed = _probe.begin()
    try:
        yield
    finally:
        if installed:
            _probe.end()


@pytest.hookimpl(hookwrapper=True, tryfirst=True)
def pytest_runtest_setup(item):
    yield from _phase(item)


@pytest.hookimpl(hookwrapper=True, tryfirst=True)
def pytest_runtest_call(item):
    yield from _phase(item)


@pytest.hookimpl(hookwrapper=True, tryfirst=True)
def pytest_runtest_teardown(item, nextitem):
    yield from _phase(item)


@pytest.hookimpl(trylast=True)
def pytest_sessionfinish(session, exitstatus):
    if _probe is not None:
        _probe.finish(exitstatus)


def pytest_unconfigure(config):
    if _probe is not None and not _probe.finished:
        _probe.finish(2)
