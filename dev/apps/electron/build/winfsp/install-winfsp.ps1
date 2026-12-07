# Install the official WinFsp MSI that ships beside this script.
# Windows asks for administrator permission. Declining leaves the in-app file manager working.
$ErrorActionPreference = "Stop"
$msi = Join-Path $PSScriptRoot "winfsp-2.2.26323.msi"
if (-not (Test-Path -LiteralPath $msi)) {
  Write-Error "WinFsp installer is missing."
  exit 1
}
# Start-Process joins its arguments with spaces and quotes none, so the MSI's
# path, which holds the user's folder name, is quoted here.
$proc = Start-Process -FilePath "$env:SystemRoot\System32\msiexec.exe" -ArgumentList @("/i", "`"$msi`"", "/qn", "/norestart") -Verb RunAs -Wait -PassThru
if ($null -eq $proc) {
  exit 1
}
exit $proc.ExitCode
