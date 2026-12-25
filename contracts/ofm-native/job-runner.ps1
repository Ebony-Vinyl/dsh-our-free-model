param([Parameter(Mandatory=$true)][string]$InputFile)
$ErrorActionPreference = 'Stop'
try {
    $jobInput = Get-Content -Encoding UTF8 -LiteralPath $InputFile -Raw | ConvertFrom-Json
    Add-Type -Path (Join-Path $PSScriptRoot 'job-runner.cs')
    $jobResult = [OfmAcceptanceJob]::Run([string]$jobInput.executable, [string[]]$jobInput.args, [string]$jobInput.cwd)
    exit $jobResult
} catch {
    [Console]::Error.WriteLine('OFM_PROCESS_JOB_FAILED: ' + $_.Exception.Message)
    exit 1
}
