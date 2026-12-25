"""Prevent accidental writes to Git metadata in Python test processes."""
import os
import re
import sys

_ROOT = os.environ.get('E2E_GUARD_ROOT')
_ROOTS = set()
_REPO_ROOTS = set()
_GIT_DIRS = set()

def _norm(p):
    return os.path.normcase(os.path.normpath(os.path.abspath(p)))

def _within(child, parent):
    if child == parent:
        return True
    prefix = parent if parent.endswith(os.sep) else parent + os.sep
    return child.startswith(prefix)

def _add_git_dir(p):
    _GIT_DIRS.add(_norm(p))
    try:
        _GIT_DIRS.add(_norm(os.path.realpath(p)))
    except OSError:
        pass

if _ROOT:
    _ROOTS.add(_norm(_ROOT))
    _REPO_ROOTS.add(_norm(_ROOT))
    try:
        _ROOTS.add(_norm(os.path.realpath(_ROOT)))
        _REPO_ROOTS.add(_norm(os.path.realpath(_ROOT)))
    except OSError:
        pass
    for _r in list(_ROOTS):
        _GIT_DIRS.add(_norm(os.path.join(_r, '.git')))
        _cur = _r
        while True:
            _dot = os.path.join(_cur, '.git')
            if os.path.lexists(_dot):
                _REPO_ROOTS.add(_norm(_cur))
                try:
                    _REPO_ROOTS.add(_norm(os.path.realpath(_cur)))
                except OSError:
                    pass
                _add_git_dir(_dot)
                if os.path.isfile(_dot):
                    try:
                        with open(_dot, 'r', encoding='utf-8', errors='replace') as _fh:
                            _m = re.search(r'^gitdir:\s*(.+)$', _fh.read(), re.M | re.I)
                        if _m:
                            _gitdir = os.path.normpath(os.path.join(_cur, _m.group(1).strip()))
                            _add_git_dir(_gitdir)
                            _common = os.path.join(_gitdir, 'commondir')
                            if os.path.isfile(_common):
                                with open(_common, 'r', encoding='utf-8', errors='replace') as _cf:
                                    _crel = _cf.read().strip()
                                if _crel:
                                    _add_git_dir(os.path.join(_gitdir, _crel))
                    except OSError:
                        pass
                break
            _parent = os.path.dirname(_cur)
            if _parent == _cur:
                break
            _cur = _parent

def _is_guarded(candidate):
    np = _norm(candidate)
    for gd in _GIT_DIRS:
        if _within(np, gd):
            return True
    for r in _ROOTS:
        if _within(np, r):
            rel = os.path.relpath(np, r).replace('\\', '/').lower()
            if '.git' in rel.split('/'):
                return True
    return False

def _check(value):
    if isinstance(value, (bytes, str)):
        name = os.fsdecode(value)
        for candidate in (os.path.abspath(name), os.path.realpath(name)):
            if _is_guarded(candidate):
                raise PermissionError("e2e-suite: Git metadata is read-only during tests")

_GIT_READ_ONLY = {
    'status', 'log', 'show', 'diff', 'rev-parse', 'rev-list', 'ls-files', 'ls-tree',
    'cat-file', 'merge-base', 'describe', 'shortlog', 'show-ref', 'for-each-ref',
    'count-objects', 'check-ignore', 'name-rev', 'ls-remote', 'archive', 'blame', 'grep',
}
_GIT_MUTATING = {
    'init', 'tag', 'add', 'commit', 'reset', 'checkout', 'switch', 'restore', 'clean', 'rm',
    'merge', 'rebase', 'cherry-pick', 'revert', 'push', 'pull', 'fetch', 'clone', 'gc', 'prune',
    'update-ref', 'write-tree', 'read-tree', 'commit-tree', 'hash-object', 'apply', 'am', 'stash',
}

def _git_args_blocked(argv):
    if not isinstance(argv, (list, tuple)):
        return False
    i = 0
    while i < len(argv):
        a = str(argv[i] or '')
        if a == '--':
            return False
        if a in ('-C', '-c'):
            i += 2
            continue
        if a.startswith('-'):
            i += 1
            continue
        cmd = a.lower()
        if cmd in _GIT_READ_ONLY:
            if cmd == 'branch':
                rest = [str(x) for x in argv[i + 1:] if not str(x).startswith('-')]
                flags = [str(x) for x in argv[i + 1:] if str(x).startswith('-')]
                return bool(rest) or any(f in ('-d', '-D', '-m', '-M', '-c', '-C') for f in flags)
            return False
        return cmd in _GIT_MUTATING
    return False

def _in_protected_roots(p):
    if not p or not isinstance(p, (str, bytes, os.PathLike)):
        return False
    try:
        np = _norm(os.fsdecode(p))
        for r in _REPO_ROOTS:
            if _within(np, r):
                return True
        rp = _norm(os.path.realpath(os.fsdecode(p)))
        for r in _REPO_ROOTS:
            if _within(rp, r):
                return True
    except OSError:
        pass
    return False

def _targets_protected_repo(argv, cwd=None):
    d = os.path.abspath(cwd) if cwd else os.getcwd()
    i = 0
    while i < len(argv):
        a = str(argv[i] or '')
        if a == '--':
            break
        if a == '-C' and i + 1 < len(argv):
            d = os.path.abspath(os.path.join(d, str(argv[i + 1])))
            i += 2
            continue
        if a.startswith('-C') and len(a) > 2:
            d = os.path.abspath(os.path.join(d, a[2:]))
            i += 1
            continue
        if a == '-c':
            i += 2
            continue
        if a.startswith('-'):
            i += 1
            continue
        break
    return _in_protected_roots(d)

def _is_git_cmd_blocked(argv, cwd=None):
    if not argv:
        return False
    bin_name = os.path.basename(str(argv[0])).lower()
    if bin_name not in ('git', 'git.exe'):
        return False
    return _git_args_blocked(list(argv[1:])) and _targets_protected_repo(list(argv[1:]), cwd)

# subprocess.Popen 的审计事件拿不到 args/cwd，直接包装 __init__ 才能精确判断目标目录
import subprocess as _subprocess
_orig_popen_init = _subprocess.Popen.__init__
def _guarded_popen_init(self, args, *pargs, **kwargs):
    argv = args if isinstance(args, (list, tuple)) else None
    cwd = kwargs.get('cwd') if isinstance(kwargs, dict) else None
    if argv and _is_git_cmd_blocked(argv, cwd):
        raise PermissionError("e2e-suite: mutating git commands are forbidden during tests")
    return _orig_popen_init(self, args, *pargs, **kwargs)
_subprocess.Popen.__init__ = _guarded_popen_init

def _audit(event, args):
    if event == 'open':
        if args[2] & (os.O_WRONLY | os.O_RDWR | os.O_CREAT | os.O_APPEND | os.O_TRUNC):
            _check(args[0])
    elif event in ('os.rename', 'os.link', 'os.symlink'):
        _check(args[0])
        _check(args[1])
    elif event in ('os.remove', 'os.rmdir', 'os.mkdir', 'os.chmod', 'os.utime', 'os.truncate', 'os.chown'):
        _check(args[0])

if _ROOT:
    sys.addaudithook(_audit)

