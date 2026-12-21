"""Execute the notebook with nbconvert while logging memory every 60 s; stop cleanly if system RAM runs low.
Usage: python -I src/run_notebook_guarded.py  (log: outputs/notebook_run.log, memory: outputs/notebook_mem.log)
"""
import ctypes
import subprocess
import sys
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
MIN_FREE_GB = 1.2


class MEMSTAT(ctypes.Structure):
    _fields_ = [("dwLength", ctypes.c_ulong), ("dwMemoryLoad", ctypes.c_ulong), ("ullTotalPhys", ctypes.c_ulonglong),
                ("ullAvailPhys", ctypes.c_ulonglong), ("ullTotalPageFile", ctypes.c_ulonglong),
                ("ullAvailPageFile", ctypes.c_ulonglong), ("ullTotalVirtual", ctypes.c_ulonglong),
                ("ullAvailVirtual", ctypes.c_ulonglong), ("ullAvailExtendedVirtual", ctypes.c_ulonglong)]


def free_gb():
    m = MEMSTAT()
    m.dwLength = ctypes.sizeof(MEMSTAT)
    ctypes.windll.kernel32.GlobalMemoryStatusEx(ctypes.byref(m))
    return m.ullAvailPhys / 2**30


def kernel_mb():
    out = subprocess.run(["powershell", "-NoProfile", "-Command",
                          "(Get-CimInstance Win32_Process -Filter \"Name='python.exe'\" | Where-Object { $_.CommandLine -match 'ipykernel_launcher' } | "
                          "ForEach-Object { (Get-Process -Id $_.ProcessId).WorkingSet64 } | Measure-Object -Sum).Sum / 1MB"],
                         capture_output=True, text=True).stdout.strip()
    try:
        return float(out)
    except ValueError:
        return -1.0


log = open(ROOT / "outputs" / "notebook_run.log", "w", encoding="utf-8")
mem = open(ROOT / "outputs" / "notebook_mem.log", "w", encoding="utf-8")
cmd = [sys.executable, "-m", "jupyter", "nbconvert", "--to", "notebook", "--execute",
       "notebooks/pawpitch_models.ipynb", "--output", "pawpitch_models.executed.ipynb",
       "--ExecutePreprocessor.timeout=1500"]
p = subprocess.Popen(cmd, cwd=ROOT, stdout=log, stderr=subprocess.STDOUT)
t0, peak = time.time(), 0.0
while p.poll() is None:
    time.sleep(60)
    k, f = kernel_mb(), free_gb()
    peak = max(peak, k)
    mem.write(f"{time.time() - t0:6.0f}s kernel={k:7.0f}MB free={f:5.1f}GB\n")
    mem.flush()
    if f < MIN_FREE_GB:
        mem.write("LOW MEMORY -> stopping\n")
        p.kill()
        subprocess.run(["powershell", "-NoProfile", "-Command",
                        "Get-CimInstance Win32_Process -Filter \"Name='python.exe'\" | Where-Object { $_.CommandLine -match 'ipykernel_launcher' } | "
                        "ForEach-Object { Stop-Process -Id $_.ProcessId -Force }"])
        break
print(f"exit={p.returncode} elapsed={time.time() - t0:.0f}s peak_kernel={peak:.0f}MB")
