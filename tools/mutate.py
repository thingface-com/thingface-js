#!/usr/bin/env python3
"""Applies each mutation of test/mutations.txt to a copy of the lib and runs every test.

Every mutation must be killed (some test fails). A survivor means a rule without a vector watching it.
Usage: python3 tools/mutate.py   (needs node_modules installed)
Exit code: 0 when all mutations are killed and the unmutated copy passes.
"""

import os
import shutil
import signal
import subprocess
import sys
import tempfile
import time

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
# The unmutated run takes ~3 s; a stalled one is killed and counts as a failing test.
RUN_TIMEOUT_S = 180


def load():
    # MUT_LINES=67,73 runs only those lines of the file
    only = {int(x) for x in os.environ.get("MUT_LINES", "").split(",") if x.strip()}
    out = []
    with open(os.path.join(ROOT, "test", "mutations.txt"), encoding="utf-8") as f:
        for n, line in enumerate(f, 1):
            line = line.rstrip("\n")
            if not line.strip() or line.lstrip().startswith("#") or (only and n not in only):
                continue
            path, rest = line.split(" :: ", 1)
            old, new = rest.split(" ==> ", 1)
            out.append((n, path, old, new))
    return out


TEST_CMD = ["node", "--test", "--test-timeout=10000", "test/vectors.test.ts", "test/v1.test.ts", "test/f1.test.ts",
            "test/connect.test.ts", "test/online.test.ts", "test/prazo.test.ts", "test/vault-lib.test.ts", "test/route.test.ts",
            "test/visible.test.ts", "test/contract.test.ts", "test/phone.test.ts"]
# How often a run checks that its copy is still there.
POLL_S = 1


class CopyGone(Exception):
    """The temporary copy vanished under a run: nothing of the run, nor this script, goes on in a deleted folder."""


def kill_tree(p):
    """The run and everything it started, by the run's PID. node --test runs each file in a child of its own, and
    killing node alone left that child running: 16/10, one ran 2 h on the VM with ppid 1, its cwd a deleted copy."""
    if os.name == "nt":
        # its own process group (CREATE_NEW_PROCESS_GROUP); /T takes the tree under the PID
        subprocess.run(["taskkill", "/T", "/F", "/PID", str(p.pid)], capture_output=True)
    else:
        try:
            os.killpg(p.pid, signal.SIGKILL)  # the run's own group (a new session), by the PID
        except ProcessLookupError:
            pass
    p.kill()  # the run itself, should the group be gone already
    p.wait()
    p.stdout.close()


def run(src):
    # with a deadline per test: a mutation that leaves a promise hanging must fail, not stall the run; and one for the
    # whole run, because under mocked timers the runner's own deadline is mocked too, and never fires
    if not os.path.isdir(src):
        raise CopyGone(src)
    group = {"creationflags": subprocess.CREATE_NEW_PROCESS_GROUP} if os.name == "nt" else {"start_new_session": True}
    p = subprocess.Popen(TEST_CMD, cwd=src, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True,
                         encoding="utf-8", errors="replace", **group)
    deadline = time.monotonic() + RUN_TIMEOUT_S
    try:
        while True:
            try:
                out, _ = p.communicate(timeout=POLL_S)
                break
            except subprocess.TimeoutExpired:
                if not os.path.isdir(src):
                    raise CopyGone(src)
                if time.monotonic() >= deadline:
                    kill_tree(p)
                    return "fail", f"stalled for {RUN_TIMEOUT_S} s"
    except BaseException:  # the copy gone, Ctrl-C, SIGTERM: nothing of the run outlives this script
        kill_tree(p)
        raise
    if os.name != "nt":
        # what a test file left behind (detached, unref'd) after the run ended; while one lives, the group's id is not
        # handed out again
        try:
            os.killpg(p.pid, signal.SIGKILL)
        except ProcessLookupError:
            pass
    return "pass" if p.returncode == 0 else "fail", out


def main():
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")  # the Windows console is cp1252
    # a SIGTERM (the VM queue's deadline) or a SIGHUP ends the script through its finally: the run's group, which left
    # this script's group, is killed and the copy removed
    for name in ("SIGTERM", "SIGHUP"):
        if hasattr(signal, name):
            signal.signal(getattr(signal, name), lambda sig, _: sys.exit(128 + sig))
    muts = load()
    tmp = tempfile.mkdtemp(prefix="devui-mut-")
    try:
        src = os.path.join(tmp, "src")
        shutil.copytree(ROOT, src, ignore=shutil.ignore_patterns("node_modules", ".git"))
        status, log = run(src)
        if status != "pass":
            print("a cópia sem mutação não passa nos vetores")
            print(log[-3000:])
            return 1
        survivors, broken = [], []
        for n, path, old, new in muts:
            if not os.path.isdir(src):
                raise CopyGone(src)
            fp = os.path.join(src, path)
            original = open(fp, encoding="utf-8").read()
            count = original.count(old)
            if count != 1:
                broken.append((n, f"o trecho aparece {count} vezes em {path}"))
                print(f"linha {n}: inválida: {old[:70]}")
                continue
            open(fp, "w", encoding="utf-8", newline="\n").write(original.replace(old, new))
            try:
                status, _ = run(src)
            finally:
                if os.path.isdir(src):  # a vanished copy has nothing to restore; its CopyGone goes on up
                    open(fp, "w", encoding="utf-8", newline="\n").write(original)
            if status == "pass":
                survivors.append(n)
            print(f"linha {n}: {'SOBREVIVEU' if status == 'pass' else 'morta'}: {old[:70]}", flush=True)
        print(f"\n{len(muts)} mutações: {len(muts) - len(survivors) - len(broken)} mortas, "
              f"{len(survivors)} sobreviventes, {len(broken)} inválidas")
        return 0 if not survivors and not broken else 1
    except CopyGone as e:
        print(f"a cópia temporária sumiu ({e}); as mutações param aqui")
        return 1
    finally:
        shutil.rmtree(tmp, ignore_errors=True)


if __name__ == "__main__":
    sys.exit(main())
