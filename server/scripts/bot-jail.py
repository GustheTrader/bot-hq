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
  P0  (host, root)   forks P1, writes P1's uid/gid maps, relays signals, runs the outside ends of the network (below),
                     exits with the program's status
  P1  (new userns/mountns, root inside) builds the root tree, chroots, forks P2
  P2  (pid 1 of a new pid namespace) mounts /proc, drops to the sandbox uid, runs the program, reaps orphans
Bot HQ runs P0 in its own process group, so a signal to the group reaches the program too.
"""
import ctypes
import ipaddress
import json
import os
import shutil
import signal
import socket
import subprocess
import sys
import tempfile
import threading
import urllib.parse

CLONE_NEWNS = 0x00020000
CLONE_NEWUSER = 0x10000000
CLONE_NEWPID = 0x20000000
CLONE_NEWNET = 0x40000000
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


# ---------------------------------------------------------------- network
#
# With spec["net"], the sandbox gets a network namespace of its own: loopback only, so it reaches nothing of the
# computer's (Postgres, 9router, Supabase, other bots' browsers) and nothing outside. What it may reach is passed
# through sockets in a folder both sides see (outside: a fresh folder under /run/bot-jail; inside: /run/hq-net):
#   out    inside 127.0.0.1:<port> -> outside <target>. With "paths", only HTTP requests for those paths pass (each
#          request on a connection is checked): Bot HQ's port carries the bot's MCP and free-model relay, nothing else.
#   in     outside 127.0.0.1:<port> -> inside 127.0.0.1:<port> (the DevTools port of a browser in the sandbox).
#   proxy  inside 127.0.0.1:<port> is an HTTP proxy to the internet. Only public addresses: never loopback, private,
#          link-local or carrier-grade NAT ones, whatever a name resolves to. The program gets HTTP(S)_PROXY for it.
# Inside, a forwarder process (unprivileged, like the program) listens; outside, P0 (root) connects.

NET_DIR_IN = "/run/hq-net"
NET_BASE = "/run/bot-jail"


def _pump(a, b):
    try:
        while True:
            d = a.recv(65536)
            if not d:
                break
            b.sendall(d)
    except OSError:
        pass
    finally:
        try:
            b.shutdown(socket.SHUT_WR)
        except OSError:
            pass


def splice(a, b, first=b""):
    """Relay both ways until both sides are done, then close both."""
    try:
        if first:
            b.sendall(first)
        t = threading.Thread(target=_pump, args=(b, a), daemon=True)
        t.start()
        _pump(a, b)
        t.join()
    except OSError:
        pass
    finally:
        for s in (a, b):
            try:
                s.close()
            except OSError:
                pass


def serve(listener, handle):
    def loop():
        while True:
            try:
                conn, _ = listener.accept()
            except OSError:
                return
            threading.Thread(target=_guarded, args=(handle, conn), daemon=True).start()
    threading.Thread(target=loop, daemon=True).start()


def _guarded(handle, conn):
    try:
        handle(conn)
    except Exception:
        try:
            conn.close()
        except OSError:
            pass


def tcp_listen(port):
    s = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    s.bind(("127.0.0.1", int(port)))
    s.listen(128)
    return s


def unix_listen(path, mode):
    try:
        os.unlink(path)
    except FileNotFoundError:
        pass
    s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    s.bind(path)
    os.chmod(path, mode)
    s.listen(128)
    return s


def unix_connect(path):
    s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    s.connect(path)
    return s


def host_port(target):
    host, port = target.rsplit(":", 1)
    return host.strip("[]"), int(port)


def read_head(conn, buf=b""):
    """An HTTP head (through the blank line) and what came after it; (None, buf) at end of stream or if too long."""
    while b"\r\n\r\n" not in buf:
        if len(buf) > 65536:
            return None, buf
        d = conn.recv(65536)
        if not d:
            return None, buf
        buf += d
    i = buf.index(b"\r\n\r\n") + 4
    return buf[:i], buf[i:]


def header(head, name):
    for line in head.split(b"\r\n")[1:]:
        k, sep, v = line.partition(b":")
        if sep and k.strip().lower() == name:
            return v.strip()
    return None


def deny(conn, code=403, why="Forbidden"):
    try:
        conn.sendall(f"HTTP/1.1 {code} {why}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n".encode())
    except OSError:
        pass
    try:
        conn.close()
    except OSError:
        pass


def path_ok(target, allowed):
    """The request's path is one of `allowed` or below it. Anything that could climb out of it is refused."""
    path = target.split("?", 1)[0].split("#", 1)[0]
    if not path.startswith("/") or any(x in path.lower() for x in ("..", "%2e", "%2f", "%5c", "\\", "//")):
        return False
    return any(path == a.rstrip("/") or path.startswith(a.rstrip("/") + "/") for a in allowed)


def _forward_n(conn, up, buf, n):
    take = buf[:n]
    up.sendall(take)
    n -= len(take)
    buf = buf[len(take):]
    while n > 0:
        d = conn.recv(min(65536, n))
        if not d:
            return None
        up.sendall(d)
        n -= len(d)
    return buf


def _read_line(conn, buf):
    while b"\r\n" not in buf:
        if len(buf) > 8192:
            return None, buf
        d = conn.recv(65536)
        if not d:
            return None, buf
        buf += d
    i = buf.index(b"\r\n") + 2
    return buf[:i], buf[i:]


def _forward_chunked(conn, up, buf):
    while True:
        line, buf = _read_line(conn, buf)
        if line is None:
            return None
        up.sendall(line)
        try:
            size = int(line.split(b";", 1)[0].strip(), 16)
        except ValueError:
            return None
        if size == 0:
            while True:  # trailers, through the blank line
                line, buf = _read_line(conn, buf)
                if line is None:
                    return None
                up.sendall(line)
                if line == b"\r\n":
                    return buf
        buf = _forward_n(conn, up, buf, size + 2)
        if buf is None:
            return None


def filtered_http(target, allowed):
    def handle(conn):
        up = None
        buf = b""
        try:
            while True:
                head, buf = read_head(conn, buf)
                if head is None:
                    return
                parts = head.split(b"\r\n", 1)[0].decode("latin-1").split(" ")
                if len(parts) != 3 or not path_ok(parts[1], allowed) or header(head, b"upgrade") is not None:
                    deny(conn)
                    return
                if up is None:
                    up = socket.create_connection(host_port(target), timeout=30)
                    up.settimeout(None)
                    threading.Thread(target=_pump, args=(up, conn), daemon=True).start()
                up.sendall(head)
                te = header(head, b"transfer-encoding")
                cl = header(head, b"content-length")
                if te is not None and te.lower() != b"identity":
                    if b"chunked" not in te.lower():
                        deny(conn)
                        return
                    buf = _forward_chunked(conn, up, buf)
                elif cl is not None:
                    buf = _forward_n(conn, up, buf, int(cl))
                if buf is None:
                    return
        except (OSError, ValueError):
            return
        finally:
            for s in (conn, up):
                if s is not None:
                    try:
                        s.close()
                    except OSError:
                        pass
    return handle


def plain_tcp(target):
    def handle(conn):
        splice(conn, socket.create_connection(host_port(target), timeout=30))
    return handle


def public_address(host, port, blocked):
    """Where to connect for host:port, or None unless every address it resolves to is a public one."""
    try:
        infos = socket.getaddrinfo(host, port, type=socket.SOCK_STREAM)
    except OSError:
        return None
    if not infos:
        return None
    for _fam, _t, _p, _c, sa in infos:
        ip = ipaddress.ip_address(sa[0].split("%", 1)[0])
        if getattr(ip, "ipv4_mapped", None):
            ip = ip.ipv4_mapped
        if not ip.is_global or any(ip in net for net in blocked):
            return None
    fam, _t, _p, _c, sa = infos[0]
    return fam, sa


def connect_public(host, port, blocked):
    where = public_address(host, port, blocked)
    if where is None:
        return None
    fam, sa = where
    s = socket.socket(fam, socket.SOCK_STREAM)
    s.settimeout(30)
    s.connect(sa)  # the address just checked, so a name cannot change its answer in between
    s.settimeout(None)
    return s


def http_proxy(blocked):
    def handle(conn):
        head, rest = read_head(conn)
        if head is None:
            conn.close()
            return
        parts = head.split(b"\r\n", 1)[0].decode("latin-1").split(" ")
        if len(parts) != 3:
            return deny(conn, 400, "Bad Request")
        method, target, version = parts
        if method.upper() == "CONNECT":
            try:
                host, port = host_port(target)
            except ValueError:
                return deny(conn, 400, "Bad Request")
            up = connect_public(host, port, blocked)
            if up is None:
                return deny(conn)
            conn.sendall(b"HTTP/1.1 200 Connection established\r\n\r\n")
            return splice(conn, up, rest)
        url = urllib.parse.urlsplit(target)
        if url.scheme != "http" or not url.hostname:
            return deny(conn, 400, "Bad Request")
        up = connect_public(url.hostname, url.port or 80, blocked)
        if up is None:
            return deny(conn)
        # One request per connection (a proxy connection may otherwise go on to another host), no Proxy-* headers.
        lines = [f"{method} {url.path or '/'}{'?' + url.query if url.query else ''} {version}".encode("latin-1")]
        for line in head.split(b"\r\n")[1:]:
            k = line.partition(b":")[0].strip().lower()
            if line and not k.startswith(b"proxy-") and k != b"connection":
                lines.append(line)
        lines.append(b"Connection: close")
        splice(conn, up, b"\r\n".join(lines) + b"\r\n\r\n" + rest)
    return handle


def host_net_dir(uid):
    """P0, before anything else starts: the folder the two sides of the network share."""
    os.makedirs(NET_BASE, mode=0o711, exist_ok=True)
    os.chmod(NET_BASE, 0o711)
    d = tempfile.mkdtemp(prefix="j", dir=NET_BASE)
    os.chown(d, uid, uid)
    os.chmod(d, 0o700)
    return d


def host_net(net, d):
    """P0: the outside ends."""
    blocked = [ipaddress.ip_network(c, strict=False) for c in net.get("blocked", [])]
    for i, o in enumerate(net.get("out", [])):
        handle = filtered_http(o["to"], o["paths"]) if o.get("paths") else plain_tcp(o["to"])
        serve(unix_listen(f"{d}/out-{i}.sock", 0o666), handle)
    if net.get("proxy"):
        serve(unix_listen(f"{d}/proxy.sock", 0o666), http_proxy(blocked))
    for i, port in enumerate(net.get("in", [])):
        serve(tcp_listen(port), lambda c, i=i: splice(c, unix_connect(f"{d}/in-{i}.sock")))


def inside_net(net, ready_w):
    """The forwarder inside the sandbox (unprivileged): the inside ends."""
    for i, o in enumerate(net.get("out", [])):
        serve(tcp_listen(o["port"]), lambda c, i=i: splice(c, unix_connect(f"{NET_DIR_IN}/out-{i}.sock")))
    if net.get("proxy"):
        serve(tcp_listen(net["proxy"]), lambda c: splice(c, unix_connect(f"{NET_DIR_IN}/proxy.sock")))
    for i, port in enumerate(net.get("in", [])):
        serve(unix_listen(f"{NET_DIR_IN}/in-{i}.sock", 0o600),
              lambda c, port=port: splice(c, socket.create_connection(("127.0.0.1", port), timeout=30)))
    os.write(ready_w, b"n")
    os.close(ready_w)
    while True:
        signal.pause()


def proxy_env(net):
    if not net.get("proxy"):
        return {}
    url = f"http://127.0.0.1:{net['proxy']}"
    local = "localhost,127.0.0.1,::1"
    return {"HTTP_PROXY": url, "HTTPS_PROXY": url, "http_proxy": url, "https_proxy": url,
            "NO_PROXY": local, "no_proxy": local, "NODE_USE_ENV_PROXY": "1"}


def loopback_up():
    """In the new network namespace (root inside it, before the drop): bring lo up. Netlink works there under gVisor."""
    ip = shutil.which("ip") or "/usr/sbin/ip"
    if subprocess.run([ip, "link", "set", "lo", "up"], stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                      stderr=subprocess.PIPE).returncode != 0:
        fail("could not bring up loopback in the sandbox's network")


def build_root(spec, net_dir=None):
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
    # The sandbox user gets a name (programs such as dbus-daemon refuse a uid without one): /etc/passwd and /etc/group as
    # the computer has them, plus that one entry, mounted over the originals.
    if spec.get("user") and os.path.isdir(target("/etc")):
        uid, gid, name = int(spec["uid"]), int(spec["gid"]), spec["user"]
        nl = "\n"
        for f, line in (("passwd", f"{name}:x:{uid}:{gid}:bot:/tmp:/bin/bash{nl}"), ("group", f"{name}:x:{gid}:{nl}")):
            src = f"/etc/{f}"
            if not os.path.isfile(target(src)):
                continue
            with open(src) as h:
                text = h.read()
            if text and not text.endswith(nl):
                text += nl
            copy = target(f"/.jail-copies/{f}")
            os.makedirs(os.path.dirname(copy), exist_ok=True)
            with open(copy, "w") as out:
                out.write(text + line)
            os.chmod(copy, 0o444)
            mount(copy, target(src), None, MS_BIND)
            mount(None, target(src), None, MS_BIND | MS_REMOUNT | MS_RDONLY | MS_NOSUID | MS_NODEV)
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
    # A host folder shown at a place in the private /tmp: its screen's own X socket folder as /tmp/.X11-unix. Read-only
    # (connecting to a socket needs no write access) except in the X server's own jail, which makes the socket.
    tmp_binds = [(i, s, False) for i, s in spec.get("tmpBinds", {}).items()]
    tmp_binds += [(i, s, True) for i, s in spec.get("tmpBindsRw", {}).items()]
    for inside, src, writable in tmp_binds:
        inside = os.path.normpath(inside)
        if inside.startswith("/tmp/") and os.path.isdir(src) and not os.path.islink(src):
            dst = target(inside)
            os.makedirs(dst, exist_ok=True)
            mount(src, dst, None, MS_BIND)
            mount(None, dst, None, MS_BIND | MS_REMOUNT | MS_NOSUID | MS_NODEV | (0 if writable else MS_RDONLY))
    # Folders inside a bound path that must stay out of sight (e.g. /etc/zo, which holds service configs with keys).
    for p in spec.get("hide", []):
        if os.path.isdir(target(p)):
            mount("tmpfs", target(p), "tmpfs", MS_NOSUID | MS_NODEV, "mode=0755,size=64k")
    if net_dir:
        os.makedirs(target(NET_DIR_IN), exist_ok=True)
        mount(net_dir, target(NET_DIR_IN), None, MS_BIND)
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
    """P2: pid 1 of the sandbox. Unprivileged once it has dropped."""
    mount("proc", "/proc", "proc", MS_NOSUID | MS_NODEV)
    if spec.get("net"):
        # Here and not in P1: whatever P1 forks first would become pid 1 of the new pid namespace.
        loopback_up()
    drop(spec)
    try:
        os.chdir(spec.get("cwd") or "/")
    except OSError:
        os.chdir("/")
    net = spec.get("net")
    if net:
        ready_r, ready_w = os.pipe()
        if os.fork() == 0:
            os.close(ready_r)
            inside_net(net, ready_w)
        os.close(ready_w)
        if os.read(ready_r, 1) != b"n":
            fail("the sandbox's network did not start")
        os.close(ready_r)
    child = os.fork()
    if child == 0:
        signal.signal(signal.SIGTERM, signal.SIG_DFL)
        os.environ.update(proxy_env(net or {}))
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

    net = spec.get("net")
    net_dir = host_net_dir(uid) if net else None
    go_r, go_w = os.pipe()
    ready_r, ready_w = os.pipe()
    p1 = os.fork()
    if p1 == 0:
        os.close(go_w)
        os.close(ready_r)
        libc.prctl(PR_SET_PDEATHSIG, signal.SIGKILL, 0, 0, 0)
        check(libc.unshare(CLONE_NEWUSER | CLONE_NEWNS | CLONE_NEWPID | (CLONE_NEWNET if net else 0)), "unshare")
        os.write(ready_w, b"u")
        os.close(ready_w)
        if os.read(go_r, 1) != b"g":
            fail("the uid map was not written")
        os.close(go_r)
        build_root(spec, net_dir)
        p2 = os.fork()  # the first child in the new pid namespace is its pid 1
        if p2 == 0:
            libc.prctl(PR_SET_PDEATHSIG, signal.SIGKILL, 0, 0, 0)
            init(spec, argv)
        relay(p2)
        exit_with(wait_status(p2))

    os.close(go_r)
    os.close(ready_w)
    relay(p1)

    def done(code):
        if net_dir:
            shutil.rmtree(net_dir, ignore_errors=True)
        exit_with(code)

    if os.read(ready_r, 1) != b"u":
        done(wait_status(p1))
    # Root inside maps to root outside only so the mounts above can reach root's folders; the program never runs as it.
    with open(f"/proc/{p1}/uid_map", "w") as f:
        f.write(f"0 0 1\n{uid} {uid} 1\n")
    with open(f"/proc/{p1}/gid_map", "w") as f:
        f.write(f"0 0 1\n{gid} {gid} 1\n")
    os.write(go_w, b"g")
    os.close(go_w)
    if net:
        host_net(net, net_dir)  # threads; started after the fork, so P1 never inherits them
    done(wait_status(p1))


if __name__ == "__main__":
    main()
