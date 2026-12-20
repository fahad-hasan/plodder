# install.ps1: installs the Plodder app (plan 2026-12-19-plodder-takeover-plan, Task 7).
#   - builds data\bin\Plodder.exe from stack\Plodder.cs with the .NET Framework compiler, the mascot as its icon;
#   - registers the scheduled task "Plodder": at logon, in the desktop session, not elevated, runs the exe;
#   - makes "Plodder" shortcuts in the Start menu and on the desktop, carrying the app id Plodder.App, so
#     notifications and the taskbar name Plodder;
#   - registers the task "PlodderTrim" (highest privileges, inline code): stack.ps1 runs it before a model starts;
#   - starts it now (-NoStart: not).
# install.ps1 -Uninstall stops it and removes the task, the shortcuts and the exe. Works over SSH (the task runs it
# in the desktop session).
param([switch]$Uninstall, [switch]$NoStart)
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'Paths.ps1')
$Root     = Get-PlodderRoot
$Bin      = Join-Path (Get-PlodderData) 'bin'
$Exe      = Join-Path $Bin 'Plodder.exe'
$Ico      = Join-Path $Root 'dashboard\icons\plodder.ico'
$Csc      = 'C:\Windows\Microsoft.NET\Framework64\v4.0.30319\csc.exe'
$TaskName = 'Plodder'
$AppId    = 'Plodder.App'
$Links    = @((Join-Path ([Environment]::GetFolderPath('Programs')) 'Plodder.lnk'), (Join-Path ([Environment]::GetFolderPath('Desktop')) 'Plodder.lnk'))

function Stop-Plodder {
    if (Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue) { Stop-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue }
    Get-Process Plodder -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue
    Get-CimInstance Win32_Process -Filter "Name = 'powershell.exe'" -ErrorAction SilentlyContinue |
        Where-Object { $_.CommandLine -match 'plodder\.ps1' -and $_.CommandLine -notmatch '-StartAll' } |
        ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
}

if ($Uninstall) {
    Stop-Plodder
    if (Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue) { Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false }
    foreach ($l in $Links) { Remove-Item $l -ErrorAction SilentlyContinue }
    if (Get-ScheduledTask -TaskName 'PlodderTrim' -ErrorAction SilentlyContinue) { Unregister-ScheduledTask -TaskName 'PlodderTrim' -Confirm:$false }
    Start-Sleep 1; Remove-Item $Exe -ErrorAction SilentlyContinue
    "Plodder removed: task, shortcuts and $Exe."
    exit 0
}

# 1. The exe. A running copy is stopped first (the file is locked while it runs).
Stop-Plodder
New-Item -ItemType Directory -Force -Path $Bin | Out-Null
if (-not (Test-Path $Csc)) { throw "No .NET Framework compiler at $Csc" }
$out = & $Csc /nologo /target:winexe /optimize+ "/out:$Exe" "/win32icon:$Ico" (Join-Path $PSScriptRoot 'Plodder.cs') 2>&1
if ($LASTEXITCODE -ne 0) { throw "csc failed:`n$($out -join "`n")" }
[IO.File]::WriteAllText((Join-Path $Bin 'root.txt'), $Root, (New-Object Text.UTF8Encoding $false))   # where the exe finds the repo
"built $Exe"

# 2. The task: at logon, desktop session, normal token; never stopped for running long.
$user = [Security.Principal.WindowsIdentity]::GetCurrent().Name   # $env:USERDOMAIN says WORKGROUP over SSH
Register-ScheduledTask -TaskName $TaskName -Force -Description "Plodder app (tray). Managed by $PSCommandPath" `
    -Action (New-ScheduledTaskAction -Execute $Exe -WorkingDirectory $Root) `
    -Principal (New-ScheduledTaskPrincipal -UserId $user -LogonType Interactive -RunLevel Limited) `
    -Settings (New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -MultipleInstances IgnoreNew -ExecutionTimeLimit ([TimeSpan]::Zero)) `
    -Trigger (New-ScheduledTaskTrigger -AtLogOn -User $user) | Out-Null
"task $TaskName registered"
. (Join-Path $PSScriptRoot 'trim.ps1'); Register-TrimTask   # empties working sets before a model starts
"task PlodderTrim registered"

# 3. Shortcuts with the app id (System.AppUserModel.ID, set through the shortcut's property store).
Add-Type -TypeDefinition @'
using System; using System.Runtime.InteropServices;
namespace PlodderInstall {
  [ComImport, Guid("886D8EEB-8CF2-4446-8D02-CDBA1DBDCF99"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  interface IPropertyStore { int GetCount(out uint c); int GetAt(uint i, out PropertyKey k); int GetValue(ref PropertyKey k, out PropVariant v); int SetValue(ref PropertyKey k, ref PropVariant v); int Commit(); }
  [StructLayout(LayoutKind.Sequential, Pack = 4)] public struct PropertyKey { public Guid fmtid; public uint pid; }
  [StructLayout(LayoutKind.Sequential)] public struct PropVariant { public ushort vt; ushort r1, r2, r3; public IntPtr p; IntPtr p2; }
  public static class Link {
    [DllImport("shell32.dll", CharSet = CharSet.Unicode, PreserveSig = false)]
    static extern void SHGetPropertyStoreFromParsingName(string path, IntPtr bc, int flags, ref Guid iid, [MarshalAs(UnmanagedType.Interface)] out IPropertyStore store);
    static PropertyKey Key() { return new PropertyKey { fmtid = new Guid("9F4C2855-9F79-4B39-A8D0-E1D42DE1D5F3"), pid = 5 }; }
    public static void SetAppId(string lnk, string id) {
      Guid iid = typeof(IPropertyStore).GUID; IPropertyStore s;
      SHGetPropertyStoreFromParsingName(lnk, IntPtr.Zero, 2 /* GPS_READWRITE */, ref iid, out s);
      var k = Key(); var v = new PropVariant { vt = 31 /* VT_LPWSTR */, p = Marshal.StringToCoTaskMemUni(id) };
      try { Marshal.ThrowExceptionForHR(s.SetValue(ref k, ref v)); Marshal.ThrowExceptionForHR(s.Commit()); }
      finally { Marshal.FreeCoTaskMem(v.p); Marshal.ReleaseComObject(s); }
    }
    public static string GetAppId(string lnk) {
      Guid iid = typeof(IPropertyStore).GUID; IPropertyStore s;
      SHGetPropertyStoreFromParsingName(lnk, IntPtr.Zero, 0, ref iid, out s);
      var k = Key(); PropVariant v;
      try { s.GetValue(ref k, out v); return v.vt == 31 ? Marshal.PtrToStringUni(v.p) : null; } finally { Marshal.ReleaseComObject(s); }
    }
  }
}
'@
$shell = New-Object -ComObject WScript.Shell
foreach ($l in $Links) {
    New-Item -ItemType Directory -Force -Path (Split-Path $l) | Out-Null
    $s = $shell.CreateShortcut($l)
    $s.TargetPath = $Exe; $s.WorkingDirectory = $Root; $s.IconLocation = "$Ico,0"; $s.Description = 'Plodder'
    $s.Save()
    [PlodderInstall.Link]::SetAppId($l, $AppId)
    "shortcut $l (app id $([PlodderInstall.Link]::GetAppId($l)))"
}

# 4. Start it now, in the desktop session.
if (-not $NoStart) { Start-ScheduledTask -TaskName $TaskName; "started (look in the tray, or the overflow ^)" }
