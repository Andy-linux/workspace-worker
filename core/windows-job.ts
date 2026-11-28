import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";

const source = String.raw`
using System;
using System.IO;
using System.Linq;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Threading;
using System.ComponentModel;
using System.Text;

internal static class GwwJob {
  [StructLayout(LayoutKind.Sequential)]
  struct Basic { public long ProcessTime, JobTime; public uint Flags; public UIntPtr MinWs, MaxWs; public uint ProcessLimit; public UIntPtr Affinity; public uint Priority, Scheduling; }
  [StructLayout(LayoutKind.Sequential)]
  struct Io { public ulong R, W, O, RB, WB, OB; }
  [StructLayout(LayoutKind.Sequential)]
  struct Limits { public Basic Basic; public Io Io; public UIntPtr ProcessMem, JobMem, PeakProc, PeakJob; }
  [StructLayout(LayoutKind.Sequential)]
  struct Accounting { public long User, Kernel, PeriodUser, PeriodKernel; public uint Faults, Total, Active, Terminated; }
  [DllImport("kernel32.dll", SetLastError=true, CharSet=CharSet.Unicode)] static extern IntPtr CreateJobObject(IntPtr a, string name);
  [DllImport("kernel32.dll", SetLastError=true)] static extern bool SetInformationJobObject(IntPtr h, int c, ref Limits info, uint n);
  [DllImport("kernel32.dll", SetLastError=true)] static extern bool QueryInformationJobObject(IntPtr h, int c, out Accounting info, uint n, IntPtr written);
  [DllImport("kernel32.dll", SetLastError=true)] static extern bool AssignProcessToJobObject(IntPtr h, IntPtr p);
  [DllImport("kernel32.dll")] static extern IntPtr GetCurrentProcess();
  static void Check(bool ok) { if (!ok) throw new Win32Exception(Marshal.GetLastWin32Error()); }
  static string Quote(string s) {
    var b = new StringBuilder("\""); int slashes = 0;
    foreach (char c in s) {
      if (c == '\\') { slashes++; continue; }
      b.Append('\\', c == '"' ? slashes * 2 + 1 : slashes); b.Append(c); slashes = 0;
    }
    return b.Append('\\',slashes*2).Append('"').ToString();
  }
  static int Main(string[] args) {
    try {
      IntPtr j = CreateJobObject(IntPtr.Zero, null); Check(j != IntPtr.Zero);
      var l = new Limits(); l.Basic.Flags = 0x2000;
      Check(SetInformationJobObject(j,9,ref l,(uint)Marshal.SizeOf(typeof(Limits))));
      Check(AssignProcessToJobObject(j,GetCurrentProcess()));
      var cfg = new ProcessStartInfo(args[1], string.Join(" ", args.Skip(2).Select(Quote)));
      cfg.UseShellExecute=false;
      using (var child = Process.Start(cfg)) {
        child.WaitForExit();
        int exit = child.ExitCode;
        var time = Stopwatch.StartNew();
        for (;;) {
          Accounting status; Check(QueryInformationJobObject(j,1,out status,(uint)Marshal.SizeOf(typeof(Accounting)),IntPtr.Zero));
          if (status.Active <= 1) return exit;
          if (time.ElapsedMilliseconds >= 2000) { File.WriteAllText(args[0],"terminated"); return exit; }
          Thread.Sleep(25);
        }
      }
    } catch (Exception e) { try { File.WriteAllText(args[0],"launch_error:"+e.Message); } catch (Exception markerError) { Console.Error.WriteLine(markerError.Message); } Console.Error.WriteLine(e.Message); return 125; }
  }
}
`;

export function windowsJobExecutable(dir: string): string {
  const tag = createHash("sha256").update(source).digest("hex").slice(0, 16);
  const exe = path.join(dir, "gww-job-" + tag + ".exe");
  if (fs.existsSync(exe)) return exe;
  const win = process.env.WINDIR ?? "C:\\Windows";
  const csc = ["Framework64", "Framework"].map(arch => path.join(win, "Microsoft.NET", arch, "v4.0.30319", "csc.exe")).find(p => fs.existsSync(p));
  if (!csc) throw Error("Windows process containment requires the inbox .NET Framework C# compiler");
  const scratch = fs.mkdtempSync(path.join(dir, "compile-"));
  try {
    const cs = path.join(scratch, "job.cs"), out = path.join(scratch, "job.exe");
    fs.writeFileSync(cs, source);
    execFileSync(csc, ["/nologo", "/target:exe", "/out:" + out, cs], { timeout: 15000, windowsHide: true });
    if (!fs.existsSync(exe)) fs.renameSync(out, exe);
  } finally { fs.rmSync(scratch, { recursive: true, force: true }); }
  return exe;
}
