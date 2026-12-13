param([string]$Config)
$ErrorActionPreference = 'Stop'
$settings = Get-Content -LiteralPath $Config -Encoding UTF8 | ConvertFrom-Json
$handles = @()
try {
  foreach ($target in $settings.paths) {
    $handles += [System.IO.File]::Open($target, [System.IO.FileMode]::Open, [System.IO.FileAccess]::Read, [System.IO.FileShare]::Read)
  }
  [Console]::Out.WriteLine('LOCKED')
  [Console]::Out.Flush()
  [Console]::In.ReadLine() | Out-Null
} finally {
  foreach ($handle in $handles) { $handle.Dispose() }
}
