# Opt in from an elevated Windows PowerShell on an isolated test machine:
# .\scripts\desktop-firewall-test.ps1 -Executable .\packages\desktop\src-tauri\target\release\ofm-desktop.exe -Apply
param([string]$Executable, [switch]$Apply)
$ErrorActionPreference = 'Stop'
if (!$Apply -or !$Executable -or $env:OS -ne 'Windows_NT') {
  throw 'Windows only. Supply -Executable and -Apply to test real firewall changes.'
}
$principal = [Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()
if (!$principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
  throw 'Run in an elevated Windows PowerShell so cleanup cannot be interrupted by UAC.'
}

$exe = Get-Item -LiteralPath $Executable
$node = Get-Item -LiteralPath (Join-Path $exe.DirectoryName 'runtime\node.exe')
$id = 'com.ourfreemodel.desktop.loopback'
$label = 'Our Free Model Local Backend'

function Get-ProductRule {
  try { Get-NetFirewallRule -PolicyStore PersistentStore -Name $id }
  catch {
    if ($_.FullyQualifiedErrorId -ne 'CmdletizationQuery_NotFound_InstanceID,Get-NetFirewallRule') { throw }
  }
}

function Get-OtherRules {
  Get-NetFirewallRule -PolicyStore PersistentStore |
    Where-Object { $_.DisplayName -eq $label -and $_.Name -ne $id } |
    ForEach-Object { "$($_.Name) $(($_ | Get-NetFirewallApplicationFilter).Program)" } |
    Sort-Object
}

function Invoke-FirewallHook($directory, $option) {
  $app = Join-Path $directory $exe.Name
  $process = Start-Process -FilePath $app -ArgumentList $option -WindowStyle Hidden -PassThru -Wait
  if ($process.ExitCode -ne 0) { throw "$option failed ($($process.ExitCode))" }
}

function Assert-ProductRule($directory) {
  $rule = Get-ProductRule
  if (@($rule).Count -ne 1 -or $rule.DisplayName -ne $label -or $rule.Enabled -ne 'True' -or
      $rule.Direction -ne 'Inbound' -or $rule.Action -ne 'Allow' -or $rule.Profile -ne 'Any' -or
      $rule.EdgeTraversalPolicy -ne 'Block') {
    throw 'Expected one enabled inbound Allow rule for all profiles.'
  }
  $address = $rule | Get-NetFirewallAddressFilter
  $ports = $rule | Get-NetFirewallPortFilter
  if (($rule | Get-NetFirewallApplicationFilter).Program -ne (Join-Path $directory 'runtime\node.exe') -or
      $ports.Protocol -ne 'TCP' -or ($ports.LocalPort -join ',') -ne 'Any' -or ($ports.RemotePort -join ',') -ne 'Any' -or
      ($address.LocalAddress -join ',') -ne '127.0.0.1' -or ($address.RemoteAddress -join ',') -ne '127.0.0.1') {
    throw 'Expected only the bundled runtime and IPv4 loopback at both ends.'
  }
}

if (Get-ProductRule) { throw 'Product rule already exists. Use a clean test machine.' }
$before = @(Get-OtherRules)
$temp = (Get-Item -LiteralPath ([IO.Path]::GetTempPath())).FullName.TrimEnd('\')
$root = Join-Path $temp "ofm desktop $([guid]::NewGuid())"
# ASCII source also runs under Windows PowerShell 5.1 without a UTF-8 BOM.
$first = Join-Path $root ("O'Brien " + [char]0x684c + [char]0x9762)
$second = Join-Path $root 'new location'
New-Item -ItemType Directory -Path $root | Out-Null
try {
  foreach ($directory in $first, $second) {
    $runtime = New-Item -ItemType Directory -Path (Join-Path $directory 'runtime') -Force
    Copy-Item -LiteralPath $exe.FullName -Destination $directory
    Copy-Item -LiteralPath $node.FullName -Destination $runtime.FullName
  }
  foreach ($directory in $first, $first, $second) {
    Invoke-FirewallHook $directory '--ofm-firewall-install'
    Assert-ProductRule $directory
  }
  Invoke-FirewallHook $first '--ofm-firewall-remove'
  Assert-ProductRule $second
  Remove-Item -LiteralPath (Join-Path $second 'runtime\node.exe')
  Invoke-FirewallHook $second '--ofm-firewall-remove'
  if (Get-ProductRule) { throw 'Uninstall left the product rule behind.' }
  if (($before -join "`n") -ne (@(Get-OtherRules) -join "`n")) { throw 'A same-label rule changed.' }
  Write-Output 'PASS: install, reinstall, relocation, stale uninstall, removal and same-label rules.'
} finally {
  $leftover = Get-ProductRule
  $programs = foreach ($directory in $first, $second) { Join-Path $directory 'runtime\node.exe' }
  if ($leftover -and ($leftover | Get-NetFirewallApplicationFilter).Program -in $programs) {
    $leftover | Remove-NetFirewallRule
  }
  if ((Resolve-Path -LiteralPath $root).Path -eq $root -and (Split-Path -Parent $root) -eq $temp) {
    Remove-Item -LiteralPath $root -Recurse -Force
  }
}
