param(
    [Parameter(Mandatory = $true)][string]$NodePath,
    [Parameter(Mandatory = $true)][ValidatePattern('^[1-9A-HJ-NP-Za-km-z]{32,44}$')][string]$ExpectedOwner
)

$ErrorActionPreference = 'Stop'
$workerPath = Join-Path (Split-Path -Parent $PSScriptRoot) 'src\wallet-connect.mjs'
$secret = $null
$pointer = [IntPtr]::Zero
$bytes = $null
$worker = $null
$exitCode = 1

try {
    if ([Console]::IsInputRedirected -or [Console]::IsOutputRedirected) { throw 'An interactive console is required.' }
    Write-Host ('Signing account: ' + $ExpectedOwner)
    Write-Host 'Check that this is your dedicated bot account. The bot will be able to sign for it.'
    Write-Host 'Use only its Base58 private key. Never enter a recovery phrase.'
    Write-Host 'Input is hidden. The key will be encrypted for your Windows account.'
    $secret = Read-Host 'Private key (one line)' -AsSecureString
    if ($secret.Length -lt 64 -or $secret.Length -gt 88) { throw 'Invalid key length.' }

    $info = New-Object System.Diagnostics.ProcessStartInfo
    $info.FileName = $NodePath
    $info.Arguments = '"' + $workerPath + '" --stdin ' + $ExpectedOwner
    $info.UseShellExecute = $false
    $info.CreateNoWindow = $true
    $info.RedirectStandardInput = $true
    $info.RedirectStandardOutput = $true
    $info.RedirectStandardError = $true
    $worker = New-Object System.Diagnostics.Process
    $worker.StartInfo = $info
    if (-not $worker.Start()) { throw 'Could not launch local importer.' }
    $stdout = $worker.StandardOutput.ReadToEndAsync()
    $stderr = $worker.StandardError.ReadToEndAsync()

    # Write the ASCII key directly into the local child pipe. Avoid putting
    # the secret into an argument, environment variable, file or shell command.
    $pointer = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secret)
    $bytes = New-Object byte[] $secret.Length
    for ($i = 0; $i -lt $secret.Length; $i++) {
        $value = [Runtime.InteropServices.Marshal]::ReadInt16($pointer, 2 * $i)
        if ($value -lt 33 -or $value -gt 126) { throw 'Invalid key character.' }
        $bytes[$i] = [byte]$value
    }
    $inputPipe = $worker.StandardInput.BaseStream
    $inputPipe.Write($bytes, 0, $bytes.Length)
    $inputPipe.Close()
    [Array]::Clear($bytes, 0, $bytes.Length)
    [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($pointer)
    $pointer = [IntPtr]::Zero
    $secret.Dispose()
    $secret = $null

    $worker.WaitForExit()
    if ($worker.ExitCode -ne 0) { throw 'Local import failed.' }
    Write-Host ('Connected wallet: ' + $ExpectedOwner) -ForegroundColor Green
    Write-Host 'Encrypted on this computer. Connecting did not start trading.'
    $exitCode = 0
} catch {
    Write-Host 'Import failed. Check the public address, Base58 account key and Windows profile.' -ForegroundColor Yellow
} finally {
    if ($null -ne $bytes) { [Array]::Clear($bytes, 0, $bytes.Length) }
    if ($pointer -ne [IntPtr]::Zero) { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($pointer) }
    if ($null -ne $secret) { $secret.Dispose() }
    if ($null -ne $worker) {
        try { if (-not $worker.HasExited) { $worker.StandardInput.Close() } } catch { }
        $worker.Dispose()
    }
}
exit $exitCode
