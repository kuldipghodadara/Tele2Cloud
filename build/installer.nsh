; Additions to the setup that electron-builder generates.

; Close Tele2Cloud before its files are replaced. The app normally hides next to the clock when its
; window is closed, so ask it to quit (it saves and disconnects the drive), then stop what is left.
!macro customCheckAppRunning
  ${if} ${FileExists} "$INSTDIR\${APP_EXECUTABLE_FILENAME}"
    DetailPrint "Closing Tele2Cloud..."
    nsExec::Exec '"$INSTDIR\${APP_EXECUTABLE_FILENAME}" --quit'
    Pop $0
    nsExec::Exec `"$PowerShellPath" -NoProfile -NonInteractive -Command "function Left { Get-Process Tele2Cloud,rclone -ErrorAction SilentlyContinue | Where-Object { $$_.Path -and $$_.Path.StartsWith('$INSTDIR\') } }; for ($$i = 0; $$i -lt 24 -and (Left); $$i++) { Start-Sleep -Milliseconds 500 }; Left | Stop-Process -Force; Start-Sleep -Milliseconds 300"`
    Pop $0
  ${endIf}
!macroend

!macro customInstall
  ; The drive needs WinFsp. Its own installer asks for administrator permission.
  ${ifNot} ${FileExists} "$PROGRAMFILES32\WinFsp\bin\winfsp-x64.dll"
    DetailPrint "Installing WinFsp..."
    ExecWait '"$SYSDIR\msiexec.exe" /i "$INSTDIR\resources\vendor\winfsp.msi" /passive /norestart' $0
    ${ifNot} ${FileExists} "$PROGRAMFILES32\WinFsp\bin\winfsp-x64.dll"
      MessageBox MB_OK|MB_ICONEXCLAMATION "WinFsp was not installed, so the drive cannot work fully yet.$\r$\n$\r$\nRun this setup again and choose Yes when Windows asks for permission." /SD IDOK
    ${endIf}
  ${endIf}
!macroend

!macro customUnInstall
  ${ifNot} ${isUpdated}
    DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "Tele2Cloud"
    DeleteRegKey HKCU "Software\Classes\*\shell\Tele2Cloud01CopyLink"
    DeleteRegKey HKCU "Software\Classes\*\shell\Tele2Cloud02Share"
    DeleteRegKey HKCU "Software\Classes\*\shell\Tele2Cloud03Open"
    DeleteRegKey HKCU "Software\Classes\Directory\shell\Tele2Cloud01CopyLink"
    DeleteRegKey HKCU "Software\Classes\Directory\shell\Tele2Cloud02Share"
    DeleteRegKey HKCU "Software\Classes\Directory\shell\Tele2Cloud03Open"
  ${endIf}
!macroend
