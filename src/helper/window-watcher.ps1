param(
  [int]$SelfPid = 0,
  [int]$IntervalMs = 90
)

$ErrorActionPreference = 'Stop'

Add-Type -AssemblyName System.Web.Extensions

$source = @'
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;
using System.Web.Script.Serialization;

public class CodexWindowWatcher
{
    public delegate bool EnumProc(IntPtr hWnd, IntPtr lParam);

    [DllImport("user32.dll")]
    static extern bool EnumWindows(EnumProc callback, IntPtr lParam);
    [DllImport("user32.dll")]
    static extern bool IsWindowVisible(IntPtr hWnd);
    [DllImport("user32.dll")]
    static extern bool IsIconic(IntPtr hWnd);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    static extern int GetWindowText(IntPtr hWnd, StringBuilder text, int maxCount);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    static extern int GetClassName(IntPtr hWnd, StringBuilder text, int maxCount);
    [DllImport("user32.dll")]
    static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint processId);
    [DllImport("user32.dll")]
    static extern bool GetWindowRect(IntPtr hWnd, out RECT rect);
    [DllImport("user32.dll")]
    static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")]
    static extern bool SetProcessDpiAwarenessContext(IntPtr value);
    [DllImport("user32.dll")]
    static extern bool SetProcessDPIAware();

    [StructLayout(LayoutKind.Sequential)]
    public struct RECT
    {
        public int Left;
        public int Top;
        public int Right;
        public int Bottom;
    }

    class ProcInfo
    {
        public int Pid;
        public string Name;
        public string Path;
        public DateTime CachedAt;
    }

    class Candidate
    {
        public IntPtr Hwnd;
        public int Pid;
        public string Title;
        public string ClassName;
        public RECT Rect;
        public bool Visible;
        public bool Minimized;
        public long Area;
        public bool Foreground;
    }

    public static void EnableDpiAwareness()
    {
        try
        {
            if (!SetProcessDpiAwarenessContext(new IntPtr(-4)))
            {
                SetProcessDPIAware();
            }
        }
        catch
        {
            try { SetProcessDPIAware(); } catch { }
        }
    }

    static Dictionary<int, ProcInfo> processCache = new Dictionary<int, ProcInfo>();

    static ProcInfo ReadProcess(int pid)
    {
        ProcInfo info;
        DateTime now = DateTime.UtcNow;
        if (processCache.TryGetValue(pid, out info) && (now - info.CachedAt).TotalSeconds < 2.0)
        {
            return info;
        }
        info = new ProcInfo();
        info.Pid = pid;
        info.Name = "";
        info.Path = "";
        try
        {
            Process process = Process.GetProcessById(pid);
            info.Name = process.ProcessName;
            try { info.Path = process.MainModule.FileName; } catch { }
        }
        catch { }
        info.CachedAt = now;
        processCache[pid] = info;
        return info;
    }

    static bool IsCodexProcess(ProcInfo info)
    {
        if (info == null) return false;
        string path = (info.Path ?? "").ToLowerInvariant();
        string name = (info.Name ?? "").ToLowerInvariant();
        if (path.Contains("openai.codex")) return true;
        if (name == "codex") return true;
        return false;
    }

    public static string Snapshot(int selfPid)
    {
        var candidates = new List<Candidate>();
        var codexPids = new HashSet<int>();
        IntPtr foreground = GetForegroundWindow();
        uint foregroundPidValue = 0;
        if (foreground != IntPtr.Zero)
        {
            GetWindowThreadProcessId(foreground, out foregroundPidValue);
        }
        int foregroundPid = (int)foregroundPidValue;

        EnumWindows(delegate (IntPtr hWnd, IntPtr lParam)
        {
            uint pidValue;
            GetWindowThreadProcessId(hWnd, out pidValue);
            int pid = (int)pidValue;
            ProcInfo info = ReadProcess(pid);
            if (!IsCodexProcess(info)) return true;
            codexPids.Add(pid);

            RECT rect;
            if (!GetWindowRect(hWnd, out rect)) return true;
            long width = rect.Right - rect.Left;
            long height = rect.Bottom - rect.Top;
            if (width < 250 || height < 150) return true;

            var title = new StringBuilder(512);
            GetWindowText(hWnd, title, title.Capacity);
            var className = new StringBuilder(256);
            GetClassName(hWnd, className, className.Capacity);

            var candidate = new Candidate();
            candidate.Hwnd = hWnd;
            candidate.Pid = pid;
            candidate.Title = title.ToString();
            candidate.ClassName = className.ToString();
            candidate.Rect = rect;
            candidate.Visible = IsWindowVisible(hWnd) && !IsIconic(hWnd);
            candidate.Minimized = IsIconic(hWnd);
            candidate.Area = width * height;
            candidate.Foreground = hWnd == foreground;
            candidates.Add(candidate);
            return true;
        }, IntPtr.Zero);

        Candidate selected = null;
        foreach (Candidate candidate in candidates)
        {
            if (!candidate.Foreground) continue;
            if (selected == null || candidate.Area > selected.Area) selected = candidate;
        }
        if (selected == null)
        {
            foreach (Candidate candidate in candidates)
            {
                if (!candidate.Visible) continue;
                if (selected == null || candidate.Area > selected.Area) selected = candidate;
            }
        }
        if (selected == null)
        {
            foreach (Candidate candidate in candidates)
            {
                if (selected == null || candidate.Area > selected.Area) selected = candidate;
            }
        }

        var result = new Dictionary<string, object>();
        result["found"] = selected != null;
        result["foregroundPid"] = foregroundPid;
        result["foregroundHwnd"] = foreground.ToInt64();
        result["foregroundIsCodex"] = codexPids.Contains(foregroundPid);
        result["foregroundIsSelf"] = selfPid > 0 && foregroundPid == selfPid;
        result["codexPids"] = new List<int>(codexPids);
        if (selected != null)
        {
            ProcInfo info = ReadProcess(selected.Pid);
            result["hwnd"] = selected.Hwnd.ToInt64();
            result["pid"] = selected.Pid;
            result["title"] = selected.Title;
            result["className"] = selected.ClassName;
            result["visible"] = selected.Visible;
            result["minimized"] = selected.Minimized;
            result["exe"] = info.Path ?? "";
            result["processName"] = info.Name ?? "";
            var rect = new Dictionary<string, object>();
            rect["left"] = selected.Rect.Left;
            rect["top"] = selected.Rect.Top;
            rect["right"] = selected.Rect.Right;
            rect["bottom"] = selected.Rect.Bottom;
            result["rect"] = rect;
        }
        else
        {
            result["hwnd"] = 0L;
            result["pid"] = 0;
            result["title"] = "";
            result["className"] = "";
            result["visible"] = false;
            result["minimized"] = false;
            result["exe"] = "";
            result["processName"] = "";
            result["rect"] = null;
        }
        return new JavaScriptSerializer().Serialize(result);
    }
}
'@

Add-Type -TypeDefinition $source -ReferencedAssemblies System.Web.Extensions, System.Core
[CodexWindowWatcher]::EnableDpiAwareness()

[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$last = $null
$tick = 0
while ($true) {
  if ($SelfPid -gt 0 -and ($tick % 10) -eq 0) {
    if (-not (Get-Process -Id $SelfPid -ErrorAction SilentlyContinue)) {
      break
    }
  }
  $tick++
  try {
    $snapshot = [CodexWindowWatcher]::Snapshot($SelfPid)
    if ($snapshot -ne $last) {
      $last = $snapshot
      [Console]::Out.WriteLine($snapshot)
      [Console]::Out.Flush()
    }
  } catch {
    [Console]::Error.WriteLine("window-watcher: " + $_.Exception.Message)
  }
  Start-Sleep -Milliseconds $IntervalMs
}
