"""Prevent accidental writes to Git metadata in Python test processes."""
import os
import sys

def _check(value):
    if isinstance(value, (bytes, str)):
        name = os.fsdecode(value)
        for candidate in (os.path.abspath(name), os.path.realpath(name)):
            if '.git' in candidate.replace('\\', '/').lower().split('/'):
                raise PermissionError("e2e-suite: Git metadata is read-only during tests")

def _audit(event, args):
    if event == 'open':
        if args[2] & (os.O_WRONLY | os.O_RDWR | os.O_CREAT | os.O_APPEND | os.O_TRUNC):
            _check(args[0])
    elif event in ('os.rename', 'os.link', 'os.symlink'):
        _check(args[0])
        _check(args[1])
    elif event in ('os.remove', 'os.rmdir', 'os.mkdir', 'os.chmod', 'os.utime', 'os.truncate', 'os.chown'):
        _check(args[0])

if os.environ.get('E2E_GUARD_ROOT'):
    sys.addaudithook(_audit)

