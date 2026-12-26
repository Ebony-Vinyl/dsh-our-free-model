# Embedded in the desktop binary. No script is loaded from the install directory.
$ErrorActionPreference = 'Stop'
Import-Module ($PSHOME + '\Modules\Microsoft.PowerShell.Management\Microsoft.PowerShell.Management.psd1')
Import-Module ($PSHOME + '\Modules\Microsoft.PowerShell.Utility\Microsoft.PowerShell.Utility.psd1')
$apply = {
    param($node64, $operation, $checkOnly)
    $ErrorActionPreference = 'Stop'
    $node = [Text.Encoding]::Unicode.GetString([Convert]::FromBase64String($node64))
    if ($node -notmatch '^[a-z]:\\.+\\runtime\\node\.exe$' -or $node -match '[*?]|%[^%]+%') { throw 'Invalid runtime path' }

    Import-Module ($PSHOME + '\Modules\NetSecurity\NetSecurity.psd1')
    $id = 'com.ourfreemodel.desktop.loopback'
    $name = 'Our Free Model Local Backend'
    $key = @{ Name = $id; PolicyStore = 'PersistentStore' }
    try { $rule = Get-NetFirewallRule @key }
    catch {
        if ($_.CategoryInfo.Category -ne 'ObjectNotFound') { throw }
        $rule = $null
    }
    if ($rule -and $rule.DisplayName -ne $name) { throw 'Rule ID in use' }
    $same = $rule -and ($rule | Get-NetFirewallApplicationFilter).Program -eq $node
    if ($operation -eq 'remove') {
        # An old uninstaller must not remove a newer installation's rule.
        if (!$same) { return }
        if ($checkOnly) { return $true }
        Remove-NetFirewallRule @key
        return
    }
    if ($operation -ne 'install' -or ![IO.File]::Exists($node)) { throw 'Missing runtime' }

    $loopback = '127.0.0.1'
    $filters = @{
        Program = $node; Direction = 'Inbound'; Action = 'Allow'; Enabled = 'True'
        Profile = 'Any'; Protocol = 'TCP'; LocalAddress = $loopback; RemoteAddress = $loopback
        LocalPort = 'Any'; RemotePort = 'Any'; EdgeTraversalPolicy = 'Block'
    }
    if ($same) {
        $addresses = $rule | Get-NetFirewallAddressFilter
        $ports = $rule | Get-NetFirewallPortFilter
        if ($rule.Enabled -eq 'True' -and $rule.Direction -eq 'Inbound' -and
            $rule.Action -eq 'Allow' -and $rule.Profile -eq 'Any' -and $rule.EdgeTraversalPolicy -eq 'Block' -and
            ($addresses.LocalAddress -join ',') -eq $loopback -and ($addresses.RemoteAddress -join ',') -eq $loopback -and
            $ports.Protocol -eq 'TCP' -and ($ports.LocalPort -join ',') -eq 'Any' -and ($ports.RemotePort -join ',') -eq 'Any') { return }
    }
    if ($checkOnly) { return $true }
    if ($rule) { Set-NetFirewallRule @key @filters }
    else { $null = New-NetFirewallRule @key @filters -DisplayName $name }
}

$node64 = [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($env:OFM_FIREWALL_NODE))
$operation = $env:OFM_FIREWALL_ACTION
if ($operation -notin 'install', 'remove') { exit 1 }
$principal = [Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()
if ($principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
    & $apply $node64 $operation $false
    exit 0
}
if (!(& $apply $node64 $operation $true)) { exit 0 }
if ($env:OFM_FIREWALL_QUIET -eq '1') { exit 2 }

Add-Type -AssemblyName System.Windows.Forms
$message = if ($operation -eq 'remove') {
    '是否允许 Windows PowerShell 删除本次安装的 Our Free Model 本机回环防火墙规则？'
} else {
    '是否允许 Windows PowerShell 配置防火墙，让内置服务仅通过本机 127.0.0.1 接受 TCP 连接？不会开放局域网访问。'
}
if ($env:OFM_FIREWALL_REPAIR -eq '1') { $message = '本地服务已启动，但连接超时，可能被防火墙拦截。' + $message }
if ([Windows.Forms.MessageBox]::Show($message, 'Our Free Model', 'YesNo', 'Question') -ne 'Yes') { exit 2 }

# RunAs does not propagate our environment. Only Base64 data and a closed
# operation name cross this boundary. Never interpolate the raw path into code.
$payload = "& { $apply } '$node64' '$operation' 0"
$encoded = [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($payload))
$child = Start-Process -FilePath ($PSHOME + '\powershell.exe') -WorkingDirectory $PSHOME -Verb RunAs -Wait -PassThru -WindowStyle Hidden -ArgumentList @(
    '-NoProfile', '-NonInteractive', '-EncodedCommand', $encoded
)
exit $child.ExitCode
