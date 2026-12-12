# System sampler for the harness dashboard: prints one JSON line every ~5 s on stdout (the dashboard reads it).
# GPU engine utilisation is not sampled: Windows reports nonsense (over 20,000%) for this card's compute queue.
$ErrorActionPreference = 'SilentlyContinue'
$ramTotal = [double](Get-CimInstance Win32_ComputerSystem).TotalPhysicalMemory
$cores = [Environment]::ProcessorCount
$ctrs = @(
  '\GPU Adapter Memory(*)\Dedicated Usage', '\GPU Adapter Memory(*)\Shared Usage',
  '\Processor(_Total)\% Processor Time', '\Memory\Available MBytes',
  '\Process(llama-server)\% Processor Time', '\Process(llama-server)\Elapsed Time', '\Process(llama-server)\Working Set - Private',
  '\Process(strata-vision)\Working Set - Private'
)
function pick($s, $like) { ($s | Where-Object { $_.Path -like $like } | Measure-Object CookedValue -Maximum).Maximum }
while ($true) {
  $s = (Get-Counter -Counter $ctrs -ErrorAction SilentlyContinue).CounterSamples
  $o = [ordered]@{
    t        = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
    vram     = pick $s '*dedicated usage'
    shared   = pick $s '*shared usage'
    cpu      = pick $s '*processor(_total)*'
    ramUsed  = $ramTotal - 1MB * (pick $s '*available mbytes')
    ramTotal = $ramTotal
    llamaCpu = $(if ($null -ne ($v = pick $s '*llama-server)\% processor*')) { $v / $cores } else { $null })
    llamaUp  = pick $s '*llama-server)\elapsed time'
    llamaMem = pick $s '*llama-server)\working set*'
    visionMem = pick $s '*strata-vision)\working set*'
  }
  [Console]::Out.WriteLine(($o | ConvertTo-Json -Compress))
  [Console]::Out.Flush()
  Start-Sleep -Seconds 4
}
