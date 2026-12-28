$dir = Split-Path -Parent $PSScriptRoot
$desktop = [Environment]::GetFolderPath('Desktop')
$shortcutPath = Join-Path $desktop 'Tele2Cloud.lnk'
$vbs = Join-Path $dir 'Start Tele2Cloud.vbs'
$icon = Join-Path $dir 'assets\icon.ico'

# Remove the shortcut from before the rename
$old = Join-Path $desktop 'Telegram Drive.lnk'
if (Test-Path $old) { Remove-Item $old }

$wsh = New-Object -ComObject WScript.Shell
$sc = $wsh.CreateShortcut($shortcutPath)
$sc.TargetPath = 'wscript.exe'
$sc.Arguments = "//B //NoLogo `"$vbs`""
$sc.WorkingDirectory = $dir
$sc.IconLocation = "$icon,0"
$sc.Description = 'Tele2Cloud - Telegram as a Windows drive'
$sc.Save()

Write-Host "Created Desktop shortcut: $shortcutPath"
