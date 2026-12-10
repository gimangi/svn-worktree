'use strict';
/**
 * What keeps a folder from being renamed on Windows, so the user can close it instead of waiting for a copy:
 *  - processes whose current folder is inside it (a terminal, an agent, a build started there): read from each
 *    process's PEB, since no API lists them,
 *  - processes with a file in it open (Visual Studio, IIS Express, an editor): Restart Manager, over the first files
 *    of a breadth-first walk (git's objects left out),
 *  - VS Code windows watching it (a workspace folder, svnwt's diff): neither of the above sees a folder watch, so each
 *    window answers for itself (writeReply / readReplies) after the event that asks it to let go of the folder.
 */
const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');
const store = require('./store');

const CS = String.raw`
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;

public static class SvnwtInUse {
  [StructLayout(LayoutKind.Sequential)] struct PBI { public IntPtr Exit; public IntPtr Peb; public IntPtr Affinity; public IntPtr Priority; public IntPtr Pid; public IntPtr Parent; }
  [DllImport("ntdll.dll")] static extern int NtQueryInformationProcess(IntPtr h, int cls, ref PBI pbi, int len, out int ret);
  [DllImport("kernel32.dll")] static extern IntPtr OpenProcess(int access, bool inherit, int pid);
  [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr h);
  [DllImport("kernel32.dll")] static extern bool ReadProcessMemory(IntPtr h, IntPtr addr, byte[] buf, IntPtr size, out IntPtr read);

  [StructLayout(LayoutKind.Sequential)] struct RM_UNIQUE_PROCESS { public int Pid; public System.Runtime.InteropServices.ComTypes.FILETIME Start; }
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)] struct RM_PROCESS_INFO {
    public RM_UNIQUE_PROCESS Process;
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 256)] public string App;
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 64)] public string Service;
    public int Type; public uint Status; public uint Session;
    [MarshalAs(UnmanagedType.Bool)] public bool Restartable;
  }
  [DllImport("rstrtmgr.dll", CharSet = CharSet.Unicode)] static extern int RmStartSession(out uint h, int flags, StringBuilder key);
  [DllImport("rstrtmgr.dll")] static extern int RmEndSession(uint h);
  [DllImport("rstrtmgr.dll", CharSet = CharSet.Unicode)] static extern int RmRegisterResources(uint h, uint nFiles, string[] files, uint nApps, RM_UNIQUE_PROCESS[] apps, uint nSvc, string[] svc);
  [DllImport("rstrtmgr.dll")] static extern int RmGetList(uint h, out uint needed, ref uint count, [In, Out] RM_PROCESS_INFO[] info, ref uint reasons);

  static byte[] Read(IntPtr h, IntPtr at, int n) {
    var b = new byte[n]; IntPtr got;
    return ReadProcessMemory(h, at, b, (IntPtr)n, out got) && (long)got == n ? b : null;
  }

  static string Cwd(int pid) {
    IntPtr h = OpenProcess(0x0410, false, pid); // QUERY_INFORMATION | VM_READ
    if (h == IntPtr.Zero) return null;
    try {
      var pbi = new PBI(); int ret;
      if (NtQueryInformationProcess(h, 0, ref pbi, Marshal.SizeOf(pbi), out ret) != 0) return null;
      var p = Read(h, pbi.Peb + 0x20, 8); // PEB.ProcessParameters
      if (p == null) return null;
      var us = Read(h, (IntPtr)BitConverter.ToInt64(p, 0) + 0x38, 16); // RTL_USER_PROCESS_PARAMETERS.CurrentDirectory.DosPath
      if (us == null) return null;
      int len = BitConverter.ToUInt16(us, 0);
      if (len == 0 || len > 8192) return null;
      var s = Read(h, (IntPtr)BitConverter.ToInt64(us, 8), len);
      return s == null ? null : Encoding.Unicode.GetString(s);
    } finally { CloseHandle(h); }
  }

  static string Name(int pid, string fallback) {
    try { using (var p = Process.GetProcessById(pid)) return p.ProcessName + ".exe"; } catch { return fallback; }
  }

  public static string Find(string dir, int maxFiles) {
    var sb = new StringBuilder();
    string root = Path.GetFullPath(dir).TrimEnd('\\') + "\\";
    int self = Process.GetCurrentProcess().Id;
    if (IntPtr.Size == 8) {
      foreach (var p in Process.GetProcesses()) {
        try {
          if (p.Id == self || p.Id <= 4) continue;
          var c = Cwd(p.Id);
          if (c != null && (c.TrimEnd('\\') + "\\").StartsWith(root, StringComparison.OrdinalIgnoreCase))
            sb.Append(p.Id).Append('\t').Append(p.ProcessName).Append(".exe\tcwd\t").Append(c).Append('\n');
        } catch { } finally { p.Dispose(); }
      }
    }
    var files = new List<string>();
    var q = new Queue<string>();
    q.Enqueue(dir);
    while (q.Count > 0 && files.Count < maxFiles) {
      try {
        foreach (var e in new DirectoryInfo(q.Dequeue()).EnumerateFileSystemInfos()) {
          if ((e.Attributes & FileAttributes.ReparsePoint) != 0) continue;
          if ((e.Attributes & FileAttributes.Directory) != 0) { if (!e.Name.Equals("objects", StringComparison.OrdinalIgnoreCase)) q.Enqueue(e.FullName); }
          else if (files.Count < maxFiles) files.Add(e.FullName);
        }
      } catch { }
    }
    if (files.Count == 0) return sb.ToString();
    uint h;
    if (RmStartSession(out h, 0, new StringBuilder(64)) != 0) return sb.ToString();
    try {
      if (RmRegisterResources(h, (uint)files.Count, files.ToArray(), 0, null, 0, null) != 0) return sb.ToString();
      uint needed, count = 0, reasons = 0;
      RM_PROCESS_INFO[] info = null;
      int r = RmGetList(h, out needed, ref count, null, ref reasons);
      if (r == 234 && needed > 0) { info = new RM_PROCESS_INFO[needed]; count = needed; r = RmGetList(h, out needed, ref count, info, ref reasons); }
      if (r == 0 && info != null) {
        for (int i = 0; i < count; i++) {
          int pid = info[i].Process.Pid;
          if (pid == self) continue;
          sb.Append(pid).Append('\t').Append(Name(pid, info[i].App)).Append("\tfile\t").Append(info[i].App).Append('\n');
        }
      }
    } finally { RmEndSession(h); }
    return sb.ToString();
  }
}
`;

/**
 * @param {string} dir
 * @returns {Promise<Array<{pid:number, name:string, how:'cwd'|'file', detail:string}>>} one entry per process
 *   (current folder before open file); [] when not on Windows or when PowerShell fails
 */
function whoUses(dir, { maxFiles = 3000, timeoutMs = 60000 } = {}) {
  if (process.platform !== 'win32') return Promise.resolve([]);
  const ps = '[Console]::OutputEncoding = [Text.Encoding]::UTF8; Add-Type -TypeDefinition $env:SVNWT_CS; [SvnwtInUse]::Find($env:SVNWT_DIR, [int]$env:SVNWT_MAX)';
  return new Promise((resolve) => {
    execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], {
      windowsHide: true, timeout: timeoutMs, encoding: 'utf8', maxBuffer: 4 * 1024 * 1024,
      env: Object.assign({}, process.env, { SVNWT_CS: CS, SVNWT_DIR: dir, SVNWT_MAX: String(maxFiles) }),
    }, (err, out) => {
      if (err && !out) { resolve([]); return; }
      const seen = new Map();
      for (const line of String(out || '').split(/\r?\n/)) {
        const [pid, name, how, ...rest] = line.split('\t');
        if (!/^\d+$/.test(pid || '') || seen.has(Number(pid)) || process.pid === Number(pid)) continue;
        seen.set(Number(pid), { pid: Number(pid), name, how, detail: rest.join('\t') });
      }
      resolve([...seen.values()]);
    });
  });
}

// ---------------------------------------------------------------- VS Code windows answering for themselves
const repliesDir = () => path.join(store.appHome(), 'releasing');
const same = (a, b) => path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase();

/**
 * A window let go of what svnwt held in `dir` and says what it still has there (it does not close those).
 * @param {string} dir
 * @param {{folders:string[], terminals:Array<{name:string, pid:number|null}>}} held
 */
function writeReply(dir, held) {
  try {
    store.ensureDir(repliesDir());
    const file = path.join(repliesDir(), `${process.pid}.json`);
    if (!held.folders.length && !held.terminals.length) { fs.rmSync(file, { force: true }); return; }
    store.writeJson(file, { pid: process.pid, dir, at: Date.now(), folders: held.folders, terminals: held.terminals });
  } catch (_) { /* nothing to report then */ }
}

/** Replies about `dir` written since `since` (ms), from windows still running. */
function readReplies(dir, since) {
  let names = [];
  try { names = fs.readdirSync(repliesDir()).filter((n) => n.endsWith('.json')); } catch (_) { return []; }
  const out = [];
  for (const n of names) {
    const file = path.join(repliesDir(), n);
    const r = store.readJson(file, null);
    if (!r || !r.dir || !store.pidAlive(r.pid)) { fs.rmSync(file, { force: true }); continue; }
    if (r.at >= since && same(r.dir, dir)) out.push(r);
  }
  return out;
}

module.exports = { whoUses, writeReply, readReplies };
