param([Parameter(Mandatory=$true)][string]$Spec)
$ErrorActionPreference = 'Stop'
try {
  # This private spec has already been written and closed by the host.
  # Keep startup independent of providers, modules and the open RPC stdin.
  $maxSpecBytes = 1048576
  $stream = [System.IO.File]::OpenRead($Spec)
  try {
    if ($stream.Length -lt 1 -or $stream.Length -gt $maxSpecBytes) { throw 'Invalid helper spec size' }
    $reader = [System.IO.StreamReader]::new($stream, [System.Text.UTF8Encoding]::new($false, $true), $false)
    try { $text = $reader.ReadToEnd() } finally { $reader.Dispose() }
  } finally { $stream.Dispose() }

  # Use the .NET Framework parser by strong name, without a type resolver.
  [void][System.Reflection.Assembly]::Load('System.Web.Extensions, Version=4.0.0.0, Culture=neutral, PublicKeyToken=31bf3856ad364e35')
  $parser = [System.Web.Script.Serialization.JavaScriptSerializer]::new()
  $parser.MaxJsonLength = $maxSpecBytes
  $parser.RecursionLimit = 8
  $launch = $parser.DeserializeObject($text)
  if ($launch -isnot [System.Collections.Generic.Dictionary[string,object]] -or $launch.Count -ne 7) { throw 'Invalid helper spec object' }
  foreach ($field in @('executable','cwd','ownerFile','args','hostPid','maxProcesses','maxMemoryBytes')) {
    if (-not $launch.ContainsKey($field)) { throw 'Missing helper spec field' }
  }
  foreach ($field in @('executable','cwd','ownerFile')) {
    $value = $launch[$field]
    if ($value -isnot [string] -or [string]::IsNullOrWhiteSpace($value) -or -not [System.IO.Path]::IsPathRooted($value) -or $value.IndexOf([char]0) -ge 0) { throw 'Invalid helper spec path' }
  }
  $launchArgs = $launch['args']
  if ($launchArgs -isnot [System.Collections.IList] -or $launchArgs.Count -gt 64) { throw 'Invalid helper spec arguments' }
  foreach ($arg in $launchArgs) {
    if ($arg -isnot [string] -or $arg.IndexOf([char]0) -ge 0) { throw 'Invalid helper spec argument' }
  }
  $hostPid = $launch['hostPid']
  $maxProcesses = $launch['maxProcesses']
  $maxMemory = $launch['maxMemoryBytes']
  if ($hostPid -isnot [int] -or $hostPid -lt 1 -or $maxProcesses -isnot [int] -or $maxProcesses -lt 1 -or $maxProcesses -gt 32) { throw 'Invalid helper process limits' }
  if (($maxMemory -isnot [int] -and $maxMemory -isnot [long]) -or $maxMemory -lt 32MB -or $maxMemory -gt 4GB) { throw 'Invalid helper memory limit' }
  Add-Type -Path ([System.IO.Path]::Combine($PSScriptRoot, 'windows-job.cs'))
  $code = [OfmHelperProcessOwner]::Run($launch['executable'], [string[]]$launchArgs, $launch['cwd'], $hostPid, $launch['ownerFile'], [uint32]$maxProcesses, [uint64]$maxMemory)
  exit $code
} catch {
  [Console]::Error.WriteLine('HELPER_WINDOWS_JOB_FAILED')
  exit 127
}
