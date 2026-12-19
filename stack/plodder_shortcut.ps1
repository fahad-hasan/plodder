# Makes the "Plodder" desktop shortcut for plodder_start.ps1, with the mascot as its icon (plodder.ico).
$Utils = 'D:\Code\_utils'
Add-Type -AssemblyName System.Drawing
$src = [Drawing.Image]::FromFile('D:\Code\_harness\dashboard\icons\icon-512.png')
$ms = New-Object IO.MemoryStream
$bmp = New-Object Drawing.Bitmap 256, 256
$g = [Drawing.Graphics]::FromImage($bmp); $g.InterpolationMode = 'HighQualityBicubic'; $g.DrawImage($src, 0, 0, 256, 256); $g.Dispose()
$bmp.Save($ms, [Drawing.Imaging.ImageFormat]::Png); $bmp.Dispose(); $src.Dispose()
$png = $ms.ToArray()
# An .ico holding one 256 px PNG: 6-byte header, one 16-byte entry, then the PNG.
$f = New-Object IO.BinaryWriter([IO.File]::Create("$Utils\plodder.ico"))
$f.Write([uint16]0); $f.Write([uint16]1); $f.Write([uint16]1)
$f.Write([byte]0); $f.Write([byte]0); $f.Write([byte]0); $f.Write([byte]0)
$f.Write([uint16]1); $f.Write([uint16]32); $f.Write([uint32]$png.Length); $f.Write([uint32]22)
$f.Write($png); $f.Close()
$lnk = Join-Path ([Environment]::GetFolderPath('Desktop')) 'Plodder.lnk'
$s = (New-Object -ComObject WScript.Shell).CreateShortcut($lnk)
$s.TargetPath = "$env:WINDIR\System32\WindowsPowerShell\v1.0\powershell.exe"
$s.Arguments = "-NoProfile -ExecutionPolicy Bypass -File `"$Utils\plodder_start.ps1`""
$s.WorkingDirectory = $Utils
$s.IconLocation = "$Utils\plodder.ico,0"
$s.Description = 'Start the local LLM stack (Plodder)'
$s.Save()
"shortcut: $lnk"
