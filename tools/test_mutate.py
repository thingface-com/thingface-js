#!/usr/bin/env python3
"""Tests of tools/mutate.py's run: nothing it starts outlives it.

A stalled run (here, a test file that starts a sleeping process and then hangs) is killed with all it started: the
test file's own node, a child of node --test, and the sleeper under it (16/10: a node --test child ran 2 h on the VM
with ppid 1, its cwd a deleted copy). A copy that vanishes under a run (POSIX; Windows does not delete a folder in
use) stops the run and the script, with the same processes gone.
Usage: python3 tools/test_mutate.py   (MUTATE_PY=<file> tests another copy of mutate.py, e.g. an old one)
"""

import importlib.util
import os
import shutil
import signal
import sys
import tempfile
import threading
import time
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
sys.dont_write_bytecode = True  # no __pycache__ in tools/
spec = importlib.util.spec_from_file_location("mutate", os.environ.get("MUTATE_PY", os.path.join(HERE, "mutate.py")))
mutate = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mutate)

STALL = """import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
import { test } from "node:test";

test("stalls with a sleeper under it", async () => {
    const c = spawn(process.execPath, ["-e", "setTimeout(() => {}, 600000)"], { stdio: "ignore" });
    writeFileSync(process.env.MUT_TEST_PIDS, `${process.pid} ${c.pid}\\n`);
    await new Promise(() => setInterval(() => {}, 1000));
});
"""
PASS = """import { test } from "node:test";

test("passes", () => {});
"""


def alive(pid):
    if os.name == "nt":
        import ctypes
        k = ctypes.windll.kernel32
        h = k.OpenProcess(0x1000, False, pid)  # PROCESS_QUERY_LIMITED_INFORMATION
        if not h:
            return False
        code = ctypes.c_ulong()
        k.GetExitCodeProcess(h, ctypes.byref(code))
        k.CloseHandle(h)
        return code.value == 259  # STILL_ACTIVE
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    try:
        with open(f"/proc/{pid}/stat") as f:
            return f.read().rsplit(")", 1)[1].split()[0] != "Z"  # a zombie is dead, waiting for its reaper
    except OSError:
        return True


def kill(pid):
    """Only by the PID, and only the ones this test saw started (the control with an old mutate.py leaves them)."""
    if os.name == "nt":
        import subprocess
        subprocess.run(["taskkill", "/F", "/PID", str(pid)], capture_output=True)
    else:
        try:
            os.kill(pid, signal.SIGKILL)
        except ProcessLookupError:
            pass


class Run(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="devui-mut-test-")
        self.src = os.path.join(self.tmp, "src")
        os.makedirs(os.path.join(self.src, "test"))
        with open(os.path.join(self.src, "package.json"), "w") as f:
            f.write('{"type": "module"}\n')
        for name in ["vectors", "v1", "f1", "connect"]:
            with open(os.path.join(self.src, "test", f"{name}.test.ts"), "w", encoding="utf-8") as f:
                f.write(STALL if name == "vectors" else PASS)
        self.pids_file = os.path.join(self.tmp, "pids")
        os.environ["MUT_TEST_PIDS"] = self.pids_file
        self.pids = []
        self.timeout = mutate.RUN_TIMEOUT_S

    def tearDown(self):
        mutate.RUN_TIMEOUT_S = self.timeout
        for pid in self.pids:
            kill(pid)
        shutil.rmtree(self.tmp, ignore_errors=True)

    def read_pids(self):
        with open(self.pids_file) as f:
            self.pids = [int(x) for x in f.read().split()]
        return self.pids

    def assert_all_gone(self):
        pids = self.read_pids()
        self.assertEqual(len(pids), 2)
        end = time.monotonic() + 5
        while time.monotonic() < end and any(alive(p) for p in pids):
            time.sleep(0.1)
        left = [p for p in pids if alive(p)]
        self.assertEqual(left, [], f"órfãos do run: {left} (o node do arquivo de teste, o processo que dorme)")

    def test_stalled_run_leaves_nothing(self):
        mutate.RUN_TIMEOUT_S = 4
        t0 = time.monotonic()
        status, log = mutate.run(self.src)
        self.assertEqual((status, log), ("fail", "stalled for 4 s"))
        self.assertLess(time.monotonic() - t0, 30)
        self.assert_all_gone()

    @unittest.skipIf(os.name == "nt", "o Windows não apaga uma pasta em uso")
    def test_vanished_copy_stops_the_run(self):
        mutate.RUN_TIMEOUT_S = 120

        def remove():
            end = time.monotonic() + 20
            while not os.path.exists(self.pids_file) and time.monotonic() < end:
                time.sleep(0.1)
            shutil.rmtree(self.src, ignore_errors=True)  # with an old mutate.py, tearDown may have removed it

        th = threading.Thread(target=remove)
        th.start()
        t0 = time.monotonic()
        with self.assertRaises(mutate.CopyGone):
            mutate.run(self.src)
        th.join()
        self.assertLess(time.monotonic() - t0, 30)
        self.assert_all_gone()


if __name__ == "__main__":
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    sys.stderr.reconfigure(encoding="utf-8", errors="replace")
    unittest.main(verbosity=2)
