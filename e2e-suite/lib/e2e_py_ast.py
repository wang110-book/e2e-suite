#!/usr/bin/env python3
"""Unified Python AST + tokenize analyzer for e2e-suite.

Uses only the Python standard library (ast, tokenize, json, io, sys).
Accepts JSON on stdin: {"files": [{"file": "rel.py", "source": "..."}]}
Emits JSON on stdout: {"results": {"rel.py": {...}}}
"""
import ast
import hashlib
import io
import json
import sys
import tokenize


def _sha256(text):
    return hashlib.sha256(text.encode("utf-8", errors="replace")).hexdigest()


def _mask_source(source):
    """Replace comments and string literal contents with spaces, preserving offsets/lines."""
    lines = source.splitlines(keepends=True)
    if not lines:
        return source
    out = [list(line) for line in lines]
    try:
        tok_gen = tokenize.generate_tokens(io.StringIO(source).readline)
        for tok in tok_gen:
            if tok.type not in (tokenize.COMMENT, tokenize.STRING):
                continue
            (sr, sc), (er, ec) = tok.start, tok.end
            for r in range(sr, er + 1):
                if r < 1 or r > len(out):
                    continue
                row = out[r - 1]
                start_c = sc if r == sr else 0
                end_c = ec if r == er else len(row)
                for c in range(start_c, min(end_c, len(row))):
                    if row[c] not in ("\n", "\r"):
                        row[c] = " "
    except (tokenize.TokenError, IndentationError, SyntaxError):
        pass
    return "".join("".join(row) for row in out)


def _call_name(node):
    if isinstance(node, ast.Name):
        return node.id
    if isinstance(node, ast.Attribute):
        parts = [node.attr]
        cur = node.value
        while isinstance(cur, ast.Attribute):
            parts.append(cur.attr)
            cur = cur.value
        if isinstance(cur, ast.Name):
            parts.append(cur.id)
            return ".".join(reversed(parts))
        return node.attr
    return None


def _is_assertion_call(call):
    if not isinstance(call, ast.Call):
        return False
    func = call.func
    if isinstance(func, ast.Attribute):
        attr = func.attr
        # unittest: self.assertEqual / self.assertRaises / self.fail ...
        if isinstance(func.value, ast.Name) and func.value.id == "self":
            if attr.startswith("assert") or attr in ("fail", "failIf", "failUnless"):
                return True
        # pytest.raises / pytest.warns / raises
        if isinstance(func.value, ast.Name) and func.value.id == "pytest":
            if attr in ("raises", "warns", "approx"):
                return True
    if isinstance(func, ast.Name) and func.id in ("raises", "warns"):
        return True
    return False


def _collect_test_assertions(func_node):
    """Collect normalized assertion signatures inside a test function.

    Crucially, nested helper `def helper():` inside a test does NOT disable tracking
    of subsequent assertions in the outer test.
    """
    sigs = []

    def visit(node):
        if isinstance(node, ast.Assert):
            dump = ast.dump(node.test, include_attributes=False)
            sigs.append(_sha256("assert:" + dump))
        elif isinstance(node, ast.Call) and _is_assertion_call(node):
            dump = ast.dump(node, include_attributes=False)
            sigs.append(_sha256("call:" + dump))
        for child in ast.iter_child_nodes(node):
            if isinstance(child, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
                # Do not reset outer test scope; skip nested def body attribution or
                # keep outer test assertions clean without losing statements after it.
                continue
            visit(child)

    for stmt in func_node.body:
        visit(stmt)
    return sigs


def _extract_parametrize(func_node):
    rows_out = []
    for dec in func_node.decorator_list:
        if not isinstance(dec, ast.Call):
            continue
        name = _call_name(dec.func)
        if name not in ("pytest.mark.parametrize", "mark.parametrize", "parametrize"):
            continue
        if len(dec.args) < 2:
            continue
        try:
            argnames = ast.literal_eval(dec.args[0])
            if isinstance(argnames, str):
                cols = [c.strip() for c in argnames.split(",") if c.strip()]
            elif isinstance(argnames, (list, tuple)):
                cols = [str(c).strip() for c in argnames if str(c).strip()]
            else:
                continue
            argvals = ast.literal_eval(dec.args[1])
            if not isinstance(argvals, (list, tuple)):
                continue
            rows = []
            for item in argvals:
                if len(cols) == 1 and not isinstance(item, (list, tuple)):
                    rows.append([item])
                elif isinstance(item, (list, tuple)):
                    rows.append(list(item))
            if cols and rows:
                rows_out.append({"cols": cols, "rows": rows})
        except (ValueError, SyntaxError, TypeError):
            continue
    return rows_out


def _extract_calls(func_node, alias_map):
    found = set()
    for node in ast.walk(func_node):
        if not isinstance(node, ast.Call):
            continue
        cname = _call_name(node.func)
        if not cname:
            continue
        if cname in alias_map:
            found.add(alias_map[cname])
        else:
            found.add(cname)
        if "." in cname:
            leaf = cname.rsplit(".", 1)[1]
            found.add(leaf)
            root_mod = cname.split(".", 1)[0]
            if root_mod in alias_map:
                found.add(alias_map[root_mod] + "." + cname.split(".", 1)[1])
    return sorted(found)


def _param_list(args_node):
    names = []
    for a in getattr(args_node, "posonlyargs", []):
        names.append(a.arg)
    for a in args_node.args:
        names.append(a.arg)
    for a in args_node.kwonlyargs:
        names.append(a.arg)
    return names


def analyze_source(rel_file, source):
    masked = _mask_source(source)
    try:
        tree = ast.parse(source, filename=rel_file)
    except SyntaxError as exc:
        return {
            "ok": False,
            "error": str(exc),
            "imports": [],
            "uncertain": True,
            "tests": [],
            "assertionsByTest": {},
            "functions": [],
            "parametrize": [],
            "masked": masked,
        }

    imports = []
    alias_map = {}
    uncertain = False

    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            for alias in node.names:
                local = alias.asname or alias.name.split(".", 1)[0]
                alias_map[local] = alias.name
                imports.append({
                    "kind": "import",
                    "module": alias.name,
                    "name": None,
                    "alias": alias.asname,
                    "level": 0,
                })
        elif isinstance(node, ast.ImportFrom):
            mod = node.module or ""
            for alias in node.names:
                if alias.name != "*":
                    local = alias.asname or alias.name
                    alias_map[local] = alias.name
                imports.append({
                    "kind": "from",
                    "module": mod,
                    "name": alias.name,
                    "alias": alias.asname,
                    "level": node.level or 0,
                })
        elif isinstance(node, ast.Call):
            cname = _call_name(node.func)
            if cname in ("__import__", "importlib.import_module", "import_module", "exec", "eval"):
                uncertain = True

    tests = []
    assertions_by_test = {}
    functions = []
    parametrize = []

    def handle_func(node, class_name=None):
        is_async = isinstance(node, ast.AsyncFunctionDef)
        qualname = f"{class_name}.{node.name}" if class_name else node.name
        fid = f"{rel_file}#{qualname}"
        params = _param_list(node.args)
        end_line = getattr(node, "end_lineno", None) or node.lineno
        calls = _extract_calls(node, alias_map)
        functions.append({
            "id": fid,
            "file": rel_file,
            "name": node.name,
            "qualname": qualname,
            "className": class_name,
            "line": node.lineno,
            "endLine": end_line,
            "params": params,
            "inputs": ", ".join(params),
            "isAsync": is_async,
            "calls": calls,
        })
        is_test_name = node.name.startswith("test_")
        if is_test_name and (class_name is None or class_name.startswith("Test")):
            test_id = f"{rel_file}::{class_name}::{node.name}" if class_name else f"{rel_file}::{node.name}"
            tests.append({
                "id": test_id,
                "name": node.name,
                "className": class_name,
                "line": node.lineno,
                "endLine": end_line,
                "calls": calls,
            })
            assertions_by_test[test_id] = _collect_test_assertions(node)
            params_rows = _extract_parametrize(node)
            if params_rows:
                parametrize.append({"test": test_id, "tables": params_rows})

    for node in tree.body:
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
            handle_func(node, None)
        elif isinstance(node, ast.ClassDef):
            for item in node.body:
                if isinstance(item, (ast.FunctionDef, ast.AsyncFunctionDef)):
                    handle_func(item, node.name)

    return {
        "ok": True,
        "imports": imports,
        "uncertain": uncertain,
        "tests": tests,
        "assertionsByTest": assertions_by_test,
        "functions": functions,
        "parametrize": parametrize,
        "masked": masked,
    }


def main():
    raw = sys.stdin.read()
    payload = json.loads(raw) if raw.strip() else {"files": []}
    results = {}
    for entry in payload.get("files", []):
        rel_file = entry.get("file", "")
        source = entry.get("source", "")
        results[rel_file] = analyze_source(rel_file, source)
    sys.stdout.write(json.dumps({"results": results}, ensure_ascii=False))


if __name__ == "__main__":
    main()
