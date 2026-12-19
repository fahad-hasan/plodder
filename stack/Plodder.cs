// Plodder.exe: the Plodder app's process, so Windows shows "Plodder" (Task Manager, the taskbar, notifications)
// instead of PowerShell. It sets the app id Plodder.App (the shortcuts install.ps1 makes carry the same id), runs
// stack\plodder.ps1 hidden, and exits when it exits. Built by stack\install.ps1 into data\bin. The repo root is
// PLODDER_ROOT, else root.txt beside the exe (install.ps1 writes it, so a data folder kept elsewhere still works), else
// the first folder above the exe holding stack\plodder.ps1. Without one it says why (a message box at the desktop,
// stderr otherwise) and exits 2. Plan 2026-12-19-plodder-takeover-plan, Task 7; final review M9.
using System;
using System.Diagnostics;
using System.IO;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Windows.Forms;

[assembly: AssemblyTitle("Plodder")]
[assembly: AssemblyProduct("Plodder")]
[assembly: AssemblyDescription("Plodder")]

static class PlodderApp {
    [DllImport("shell32.dll")]
    static extern int SetCurrentProcessExplicitAppUserModelID([MarshalAs(UnmanagedType.LPWStr)] string id);

    [STAThread]
    static int Main(string[] args) {
        SetCurrentProcessExplicitAppUserModelID("Plodder.App");
        string root = FindRoot();
        if (root == null) {
            string why = "Plodder could not find its files (stack\\plodder.ps1). It looked at PLODDER_ROOT, at "
                + Path.Combine(ExeDir(), "root.txt") + " and in the folders above " + ExeDir()
                + ". Run stack\\install.ps1 from the Plodder folder again.";
            if (Environment.UserInteractive) MessageBox.Show(why, "Plodder", MessageBoxButtons.OK, MessageBoxIcon.Error);
            else Console.Error.WriteLine(why);
            return 2;
        }
        string script = Path.Combine(root, "stack", "plodder.ps1");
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

    static string ExeDir() { return AppDomain.CurrentDomain.BaseDirectory.TrimEnd('\\'); }
    static bool IsRoot(string d) { return !string.IsNullOrEmpty(d) && File.Exists(Path.Combine(d, "stack", "plodder.ps1")); }
    static string FindRoot() {
        string env = Environment.GetEnvironmentVariable("PLODDER_ROOT");
        if (IsRoot(env)) return env;
        string txt = Path.Combine(ExeDir(), "root.txt");
        if (File.Exists(txt)) { string r = File.ReadAllText(txt).Trim(); if (IsRoot(r)) return r; }
        for (var d = new DirectoryInfo(ExeDir()); d != null; d = d.Parent) if (IsRoot(d.FullName)) return d.FullName;
        return null;
    }
}
