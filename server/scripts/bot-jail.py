#!/usr/bin/env python3
"""
Run a program as an unprivileged user that sees only the paths it is given.

    bot-jail.py '<spec json>' -- program args...

Bot HQ starts this as root for the bots of accounts that do not own the computer (see server/src/sandbox.ts). The spec
names the uid/gid to run as and the paths the program may see: read-only, writable, hidden. Nothing else of the
computer's files is visible: not /root, not Bot HQ's folder, not other bots' homes.

Why not bubblewrap: Zo runs under gVisor, where a mount namespace can only be made together with a new user namespace,
and bwrap then maps the sandbox's single uid to the caller (root), so files owned by root would be the sandbox's own.
Run as an unprivileged user instead, bwrap cannot reach the 0700 folders the program lives in (/root/.hermes). So this
does what bwrap does, in the order that works here: make the user namespace (mapping root and the sandbox uid, written
from outside by root), set up the mounts while still root inside it, then drop to the sandbox uid for good.

Processes:
  P0  (host, root)   forks P1, writes P1's uid/gid maps, relays signals, exits with the program's status
  P1  (new userns/mountns, root inside) builds the root tree, chroots, forks P2
  P2  (pid 1 of a new pid namespace) mounts /proc, drops to the sandbox uid, runs the program, reaps orphans
Bot HQ runs P0 in its own process group, so a signal to the group reaches the program too.
"""
import ctypes
import json
import os
import signal
import sys

CLONE_NEWNS = 0x00020000
CLONE_NEWUSER = 0x10000000
CLONE_NEWPID = 0x20000000
MS_RDONLY = 1
MS_NOSUID = 2
MS_NODEV = 4
MS_REMOUNT = 32
MS_BIND = 4096
MS_REC = 16384
MS_PRIVATE = 1 << 18
PR_SET_NO_NEW_PRIVS = 38
PR_SET_PDEATHSIG = 1

libc = ctypes.CDLL(None, use_errno=True)


def fail(msg):
    sys.stderr.write(f"bot-jail: {msg}\n")
    sys.stderr.flush()
    os._exit(126)


def check(rc, what):
    if rc != 0:
        e = ctypes.get_errno()
        fail(f"{what}: {os.strerror(e)}")


def mount(src, dst, fstype, flags, data=None):
    enc = lambda s: s.encode() if s is not None else None
    check(libc.mount(enc(src), enc(dst), enc(fstype), flags, enc(data)), f"mount {dst}")


def relay(pid):
    """Pass the usual stop signals on to `pid`."""
    def h(sig, _frame):
        try:
            os.kill(pid, sig)
        except ProcessLookupError:
            pass
    for s in (signal.SIGTERM, signal.SIGINT, signal.SIGHUP, signal.SIGQUIT, signal.SIGUSR1, signal.SIGUSR2):
        signal.signal(s, h)


def wait_status(pid):
    while True:
        try:
            _, st = os.waitpid(pid, 0)
            return os.waitstatus_to_exitcode(st)
        except ChildProcessError:
            return 0
        except InterruptedError:
            continue


def exit_with(code):
    if code < 0:  # killed by a signal: report it the way a shell would
        os._exit(128 - code)
    os._exit(code)


def build_root(spec):
    """Inside the new mount namespace, still root: lay out the tree the program will see, then chroot into it."""
    mount(None, "/", None, MS_REC | MS_PRIVATE)
    root = spec["root"]
    os.makedirs(root, exist_ok=True)
    mount("tmpfs", root, "tmpfs", MS_NOSUID | MS_NODEV, "mode=0755")

    def target(p):
        return root + p

    def mountpoint(src, dst):
        if os.path.isdir(src):
            os.makedirs(dst, exist_ok=True)
        else:
            os.makedirs(os.path.dirname(dst), exist_ok=True)
            if not os.path.exists(dst):
                open(dst, "a").close()

    def bind(src, writable):
        if not os.path.lexists(src):
            return
        src = os.path.realpath(src) if os.path.islink(src) else src
        dst = target(src)
        mountpoint(src, dst)
        mount(src, dst, None, MS_BIND | MS_REC)
        flags = MS_BIND | MS_REMOUNT | MS_NOSUID | MS_NODEV | MS_REC
        mount(None, dst, None, flags | (0 if writable else MS_RDONLY))

    # Shallow paths first, so a deeper bind lands on top of the folder that holds it.
    binds = [(p, False) for p in spec.get("ro", [])] + [(p, True) for p in spec.get("rw", [])]
    for p, w in sorted(binds, key=lambda b: (b[0].count("/"), b[0])):
        bind(p, w)
    # Root-only files inside a read-only path that the program must read (Hermes' install stamp): a readable copy is
    # mounted over each, so the computer's own file keeps its owner and mode.
    for n, p in enumerate(spec.get("copies", [])):
        dst = target(p)
        if not os.path.isfile(p) or not os.path.exists(dst):
            continue
        copy = target(f"/.jail-copies/{n}")
        os.makedirs(os.path.dirname(copy), exist_ok=True)
        with open(p, "rb") as src, open(copy, "wb") as out:
            out.write(src.read())
        os.chmod(copy, 0o444)
        mount(copy, dst, None, MS_BIND)
        mount(None, dst, None, MS_BIND | MS_REMOUNT | MS_RDONLY | MS_NOSUID | MS_NODEV)
    for link, to in spec.get("symlinks", {}).items():
        dst = target(link)
        os.makedirs(os.path.dirname(dst), exist_ok=True)
        if not os.path.lexists(dst):
            os.symlink(to, dst)
    # /dev as the computer has it (the program runs unprivileged, so device nodes give it nothing), a private /tmp.
    os.makedirs(target("/dev"), exist_ok=True)
    mount("/dev", target("/dev"), None, MS_BIND | MS_REC)
    os.makedirs(target("/tmp"), exist_ok=True)
    mount("tmpfs", target("/tmp"), "tmpfs", MS_NOSUID | MS_NODEV, "mode=1777")
    for p in spec.get("tmpShared", []):  # e.g. /tmp/.X11-unix, so it can reach its screen
        if os.path.isdir(p):
            os.makedirs(target(p), exist_ok=True)
            mount(p, target(p), None, MS_BIND | MS_REC)
    # Folders inside a bound path that must stay out of sight (e.g. /etc/zo, which holds service configs with keys).
    for p in spec.get("hide", []):
        if os.path.isdir(target(p)):
            mount("tmpfs", target(p), "tmpfs", MS_NOSUID | MS_NODEV, "mode=0755,size=64k")
    os.makedirs(target("/proc"), exist_ok=True)
    os.chroot(root)
    os.chdir("/")


def drop(spec):
    uid, gid = int(spec["uid"]), int(spec["gid"])
    os.setgroups([])
    os.setgid(gid)
    os.setuid(uid)
    if os.getuid() != uid or os.geteuid() != uid or os.getgid() != gid:
        fail("could not drop to the sandbox user")
    check(libc.prctl(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0), "no_new_privs")


def init(spec, argv):
    """P2: pid 1 of the sandbox. Unprivileged from here on."""
    mount("proc", "/proc", "proc", MS_NOSUID | MS_NODEV)
    drop(spec)
    try:
        os.chdir(spec.get("cwd") or "/")
    except OSError:
        os.chdir("/")
    child = os.fork()
    if child == 0:
        signal.signal(signal.SIGTERM, signal.SIG_DFL)
        try:
            os.execvp(argv[0], argv)
        except OSError as e:
            fail(f"could not run {argv[0]}: {e.strerror}")
    relay(child)
    code = 0
    while True:  # pid 1 reaps every orphan; the sandbox ends when the program does
        try:
            pid, st = os.wait()
        except ChildProcessError:
            break
        except InterruptedError:
            continue
        if pid == child:
            code = os.waitstatus_to_exitcode(st)
            break
    exit_with(code)


def main():
    if "--" not in sys.argv[1:]:
        fail("usage: bot-jail.py '<spec json>' -- program args...")
    i = sys.argv.index("--")
    spec = json.loads(sys.argv[1])
    argv = sys.argv[i + 1:]
    if not argv:
        fail("no program given")
    uid, gid = int(spec["uid"]), int(spec["gid"])
    if uid <= 0 or gid <= 0:
        fail("refusing to run the sandbox as root")
    if os.getuid() != 0:
        fail("must be started as root (it writes the sandbox's uid map)")

    go_r, go_w = os.pipe()
    ready_r, ready_w = os.pipe()
    p1 = os.fork()
    if p1 == 0:
        os.close(go_w)
        os.close(ready_r)
        libc.prctl(PR_SET_PDEATHSIG, signal.SIGKILL, 0, 0, 0)
        check(libc.unshare(CLONE_NEWUSER | CLONE_NEWNS | CLONE_NEWPID), "unshare")
        os.write(ready_w, b"u")
        os.close(ready_w)
        if os.read(go_r, 1) != b"g":
            fail("the uid map was not written")
        os.close(go_r)
        build_root(spec)
        p2 = os.fork()  # the first child in the new pid namespace is its pid 1
        if p2 == 0:
            libc.prctl(PR_SET_PDEATHSIG, signal.SIGKILL, 0, 0, 0)
            init(spec, argv)
        relay(p2)
        exit_with(wait_status(p2))

    os.close(go_r)
    os.close(ready_w)
    relay(p1)
    if os.read(ready_r, 1) != b"u":
        exit_with(wait_status(p1))
    # Root inside maps to root outside only so the mounts above can reach root's folders; the program never runs as it.
    with open(f"/proc/{p1}/uid_map", "w") as f:
        f.write(f"0 0 1\n{uid} {uid} 1\n")
    with open(f"/proc/{p1}/gid_map", "w") as f:
        f.write(f"0 0 1\n{gid} {gid} 1\n")
    os.write(go_w, b"g")
    os.close(go_w)
    exit_with(wait_status(p1))


if __name__ == "__main__":
    main()
