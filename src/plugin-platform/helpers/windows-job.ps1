param([Parameter(Mandatory=$true)][string]$Spec)
$ErrorActionPreference = 'Stop'
try {
  $launch = Get-Content -Encoding UTF8 -LiteralPath $Spec -Raw | ConvertFrom-Json
  Add-Type -Path (Join-Path $PSScriptRoot 'windows-job.cs')
  $code = [OfmHelperProcessOwner]::Run([string]$launch.executable, [string[]]$launch.args, [string]$launch.cwd, [int]$launch.hostPid, [string]$launch.ownerFile, [uint32]$launch.maxProcesses, [uint64]$launch.maxMemoryBytes)
  exit $code
} catch {
  [Console]::Error.WriteLine('HELPER_WINDOWS_JOB_FAILED')
  exit 127
}
