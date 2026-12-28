# Closes a running Tele2Cloud before an update. A program that is already running keeps using the old code.
$dir = Split-Path -Parent $PSScriptRoot
$exe = Join-Path $dir 'node_modules\electron\dist\electron.exe'
function Test-Running { [bool](Get-Process electron -ErrorAction SilentlyContinue | Where-Object { $_.Path -eq $exe }) }

if (-not (Test-Running)) { exit 0 }
Write-Host 'Closing the running Tele2Cloud...'
Start-Process -FilePath $exe -ArgumentList "`"$dir`"", '--quit' -WorkingDirectory $dir
for ($i = 0; $i -lt 12 -and (Test-Running); $i++) { Start-Sleep -Seconds 1 }
if (Test-Running) {
  Write-Host ''
  Write-Host 'The old version is still running. Right-click the Tele2Cloud icon next to the clock and choose Quit.'
  Write-Host 'If you do not see the icon, click the small arrow (^) next to the clock first.'
  Write-Host 'This window continues by itself after that.'
  while (Test-Running) { Start-Sleep -Seconds 1 }
}
