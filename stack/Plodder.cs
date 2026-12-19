// Plodder.exe: the Plodder app's process, so Windows shows "Plodder" (Task Manager, the taskbar, notifications)
// instead of PowerShell. It sets the app id Plodder.App (the shortcuts install.ps1 makes carry the same id), runs
// stack\plodder.ps1 hidden, and exits when it exits. Built by stack\install.ps1 into data\bin; the repo root is
// found from there (data\bin -> two folders up), or from PLODDER_ROOT. Plan 2026-12-19-plodder-takeover-plan, Task 7.
using System;
using System.Diagnostics;
using System.IO;
using System.Reflection;
using System.Runtime.InteropServices;

[assembly: AssemblyTitle("Plodder")]
[assembly: AssemblyProduct("Plodder")]
[assembly: AssemblyDescription("Plodder")]

static class PlodderApp {
    [DllImport("shell32.dll")]
    static extern int SetCurrentProcessExplicitAppUserModelID([MarshalAs(UnmanagedType.LPWStr)] string id);

    [STAThread]
    static int Main(string[] args) {
        SetCurrentProcessExplicitAppUserModelID("Plodder.App");
        string root = Environment.GetEnvironmentVariable("PLODDER_ROOT");
        if (string.IsNullOrEmpty(root)) root = Path.GetFullPath(Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "..", ".."));
        string script = Path.Combine(root, "stack", "plodder.ps1");
        if (!File.Exists(script)) return 2;
        var psi = new ProcessStartInfo("powershell.exe",
            "-NoProfile -STA -ExecutionPolicy Bypass -WindowStyle Hidden -File \"" + script + "\" " + string.Join(" ", args));
        psi.UseShellExecute = false;
        psi.CreateNoWindow = true;
        psi.WorkingDirectory = root;
        using (var p = Process.Start(psi)) {
            p.WaitForExit();
            return p.ExitCode;
        }
    }
}
