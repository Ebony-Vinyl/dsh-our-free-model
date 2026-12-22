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
  # Invoke the Windows .NET Framework compiler directly: Windows PowerShell's
  # Add-Type path can consume the helper's full startup budget before the Job
  # exists. Keep the existing language-mode boundary and the fixed OFM source.
  if ($ExecutionContext.SessionState.LanguageMode -ne 'FullLanguage') { throw 'Windows helper requires FullLanguage' }
  $sourcePath = [System.IO.Path]::Combine($PSScriptRoot, 'windows-job.cs')
  $source = [System.IO.File]::OpenRead($sourcePath)
  try {
    $length = $source.Length
    if ($length -lt 1 -or $length -gt 65536) { throw 'Invalid Windows helper source size' }
    $binary = [System.IO.BinaryReader]::new($source)
    try { $sourceBytes = $binary.ReadBytes([int]$length) } finally { $binary.Dispose() }
    if ($sourceBytes.Length -ne $length) { throw 'Incomplete Windows helper source' }
  } finally { $source.Dispose() }
  $hash = [System.Security.Cryptography.SHA256]::Create()
  try { $sourceSha = [System.BitConverter]::ToString($hash.ComputeHash($sourceBytes)).Replace('-', '').ToLowerInvariant() } finally { $hash.Dispose() }
  if ($sourceSha -cne 'b887787273cfe2ecc609e1da7230221217adc17eeccfa847e56c126d3ea8588c') { throw 'Windows helper source integrity check failed' }

  $provider = [Microsoft.CSharp.CSharpCodeProvider]::new()
  $compiler = [System.CodeDom.Compiler.CompilerParameters]::new()
  $compiler.GenerateExecutable = $false
  $compiler.GenerateInMemory = $true
  $compiler.IncludeDebugInformation = $false
  $compiler.CompilerOptions = '/noconfig /optimize+'
  $framework = [System.Runtime.InteropServices.RuntimeEnvironment]::GetRuntimeDirectory()
  [void]$compiler.ReferencedAssemblies.Add([System.IO.Path]::Combine($framework, 'System.dll'))
  # The host starts this process in the private session directory; nothing is
  # loaded from a cache or left behind for the next launch.
  $compiler.TempFiles = [System.CodeDom.Compiler.TempFileCollection]::new([System.IO.Directory]::GetCurrentDirectory(), $false)
  try {
    $codeText = [System.Text.UTF8Encoding]::new($false, $true).GetString($sourceBytes)
    $result = $provider.CompileAssemblyFromSource($compiler, [string[]]@($codeText))
    if ($result.NativeCompilerReturnValue -ne 0 -or $result.Errors.HasErrors -or $null -eq $result.CompiledAssembly) { throw 'Windows helper compilation failed' }
    $supervisor = $result.CompiledAssembly.GetType('OfmHelperProcessOwner', $true, $false)
  } finally { $compiler.TempFiles.Delete(); $provider.Dispose() }
  $code = $supervisor::Run($launch['executable'], [string[]]$launchArgs, $launch['cwd'], $hostPid, $launch['ownerFile'], [uint32]$maxProcesses, [uint64]$maxMemory)
  exit $code
} catch {
  [Console]::Error.WriteLine('HELPER_WINDOWS_JOB_FAILED')
  exit 127
}
