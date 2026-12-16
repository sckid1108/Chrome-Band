// Native Windows Chrome memory telemetry for Chrome-Band (txiki.js + tjs:ffi).
// Reads total private commit (PrivateUsage) & working-set RAM (WorkingSetSize) across all
// running `chrome.exe` processes directly via kernel32.dll without child process spawns.
//
// Accounting semantics (M03 — Review v3):
//   - Units are binary GiB (2^30 bytes).
//   - `privateBytes` (PrivateUsage / private commit) and `workingSetBytes` (WorkingSetSize)
//     are reported strictly separately and NEVER substituted into one another.
//   - Invalid snapshot handles or 100% failed reads return `available: false` (never 0 GiB).
//   - Partial reads return `status: 'partial'` with explicit `matchedCount`, `sampledCount`, `failedCount`.

import { dlopen } from 'tjs:ffi';

const TH32CS_SNAPPROCESS = 0x00000002;
const PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;

const SIZEOF_PROCESSENTRY32 = 304;
const OFFSET_PE32_PID = 8;
const OFFSET_PE32_EXEFILE = 44;

const SIZEOF_PMC_EX = 80;
const OFFSET_PMC_WORKING_SET = 16;
const OFFSET_PMC_PRIVATE_USAGE = 72;

const SIZEOF_MEMORYSTATUSEX = 64;
const OFFSET_MEMSTAT_TOTAL_PHYS = 8;

const BYTES_PER_GIB = 1024 * 1024 * 1024;

function isInvalidHandle(h) {
  if (h === null || h === undefined || h === 0 || h === 0n) return true;
  if (typeof h === 'number' && (h < 0 || !Number.isFinite(h))) return true;
  const s = String(h).trim().toLowerCase();
  return s === '-1' || s === '0' || s === '18446744073709551615' || s === '0xffffffffffffffff' || s === '0xffffffff';
}

function readAsciiZ(bytes, offset, maxLen) {
  let end = offset;
  const limit = Math.min(bytes.length, offset + maxLen);
  while (end < limit && bytes[end] !== 0) end++;
  let out = '';
  for (let i = offset; i < end; i++) {
    out += String.fromCharCode(bytes[i]);
  }
  return out;
}

function makeUnavailableSnapshot(status, now, extra = {}) {
  return {
    available: false,
    status,
    matchedCount: 0,
    sampledCount: 0,
    failedCount: 0,
    processCount: 0,
    privateBytes: 0,
    workingSetBytes: 0,
    privateGiB: 0,
    workingSetGiB: 0,
    gb: 0,
    workingSetGb: 0,
    totalSystemBytes: 0,
    totalSystemGiB: 0,
    totalSystemGb: 0,
    workingSetPercentOfSystem: 0,
    percentOfSystem: 0,
    sampledAt: now,
    ...extra,
  };
}

export class ChromeMemoryMonitor {
  constructor() {
    this.available = false;
    this.kernel32 = null;
    this._cached = null;
    this._cachedAt = 0;

    const isWin =
      (typeof tjs !== 'undefined' && (tjs.env?.OS === 'Windows_NT' || /^win/i.test(String(tjs.platform || '')))) ||
      (typeof navigator !== 'undefined' && /win/i.test(String(navigator.platform || '')));
    if (!isWin) return;

    try {
      this.kernel32 = dlopen('kernel32.dll', {
        CreateToolhelp32Snapshot: { args: ['u32', 'u32'], returns: 'pointer' },
        Process32First: { args: ['pointer', 'buffer'], returns: 'i32' },
        Process32Next: { args: ['pointer', 'buffer'], returns: 'i32' },
        OpenProcess: { args: ['u32', 'i32', 'u32'], returns: 'pointer' },
        K32GetProcessMemoryInfo: { args: ['pointer', 'buffer', 'u32'], returns: 'i32' },
        GlobalMemoryStatusEx: { args: ['buffer'], returns: 'i32' },
        CloseHandle: { args: ['pointer'], returns: 'i32' },
      });
      this.available = true;
    } catch {
      this.available = false;
    }
  }

  _getTotalSystemBytes() {
    if (!this.available || !this.kernel32?.symbols?.GlobalMemoryStatusEx) return 0;
    try {
      const buf = new Uint8Array(SIZEOF_MEMORYSTATUSEX);
      const dv = new DataView(buf.buffer);
      dv.setUint32(0, SIZEOF_MEMORYSTATUSEX, true);
      const ok = this.kernel32.symbols.GlobalMemoryStatusEx(buf);
      if (!ok) return 0;
      return Number(dv.getBigUint64(OFFSET_MEMSTAT_TOTAL_PHYS, true));
    } catch {
      return 0;
    }
  }

  sample({ force = false, maxAgeMs = 1500 } = {}) {
    const now = Date.now();
    if (!force && this._cached && now - this._cachedAt < maxAgeMs) {
      return this._cached;
    }

    if (!this.available || !this.kernel32?.symbols) {
      return makeUnavailableSnapshot('unavailable', now);
    }

    const k32 = this.kernel32.symbols;
    let hSnap;
    try {
      hSnap = k32.CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
    } catch {
      return makeUnavailableSnapshot('snapshot-failed', now);
    }
    if (isInvalidHandle(hSnap)) {
      return makeUnavailableSnapshot('snapshot-failed', now);
    }

    let matchedCount = 0;
    let sampledCount = 0;
    let failedCount = 0;
    let privateBytes = 0;
    let workingSetBytes = 0;

    try {
      const entryBuf = new Uint8Array(SIZEOF_PROCESSENTRY32);
      const entryView = new DataView(entryBuf.buffer);
      const pmcBuf = new Uint8Array(SIZEOF_PMC_EX);
      const pmcView = new DataView(pmcBuf.buffer);

      entryView.setUint32(0, SIZEOF_PROCESSENTRY32, true);
      let hasRow = k32.Process32First(hSnap, entryBuf);
      while (hasRow) {
        const exeName = readAsciiZ(entryBuf, OFFSET_PE32_EXEFILE, 260).toLowerCase();
        if (exeName === 'chrome.exe') {
          matchedCount++;
          const pid = entryView.getUint32(OFFSET_PE32_PID, true);
          const hProc = k32.OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
          if (isInvalidHandle(hProc)) {
            failedCount++;
          } else {
            try {
              pmcBuf.fill(0);
              pmcView.setUint32(0, SIZEOF_PMC_EX, true);
              if (k32.K32GetProcessMemoryInfo(hProc, pmcBuf, SIZEOF_PMC_EX)) {
                const ws = Number(pmcView.getBigUint64(OFFSET_PMC_WORKING_SET, true));
                const priv = Number(pmcView.getBigUint64(OFFSET_PMC_PRIVATE_USAGE, true));
                workingSetBytes += ws;
                privateBytes += priv;
                sampledCount++;
              } else {
                failedCount++;
              }
            } finally {
              k32.CloseHandle(hProc);
            }
          }
        }
        entryView.setUint32(0, SIZEOF_PROCESSENTRY32, true);
        hasRow = k32.Process32Next(hSnap, entryBuf);
      }
    } finally {
      k32.CloseHandle(hSnap);
    }

    const totalSystemBytes = this._getTotalSystemBytes();
    const totalSystemGiB = totalSystemBytes / BYTES_PER_GIB;

    if (matchedCount > 0 && sampledCount === 0) {
      return makeUnavailableSnapshot('access-denied', now, {
        matchedCount,
        sampledCount: 0,
        failedCount,
        processCount: matchedCount,
        totalSystemBytes,
        totalSystemGiB,
        totalSystemGb: totalSystemGiB,
      });
    }

    const privateGiB = privateBytes / BYTES_PER_GIB;
    const workingSetGiB = workingSetBytes / BYTES_PER_GIB;
    const workingSetPercentOfSystem =
      totalSystemBytes > 0 ? Math.min(100, (workingSetBytes / totalSystemBytes) * 100) : 0;

    const status =
      matchedCount === 0
        ? 'no-processes'
        : failedCount > 0
          ? 'partial'
          : 'ok';

    const snapshot = {
      available: true,
      status,
      matchedCount,
      sampledCount,
      failedCount,
      processCount: sampledCount,
      privateBytes,
      workingSetBytes,
      privateGiB,
      workingSetGiB,
      gb: privateGiB,
      workingSetGb: workingSetGiB,
      totalSystemBytes,
      totalSystemGiB,
      totalSystemGb: totalSystemGiB,
      workingSetPercentOfSystem,
      percentOfSystem: workingSetPercentOfSystem,
      sampledAt: now,
    };
    this._cached = snapshot;
    this._cachedAt = now;
    return snapshot;
  }
}
