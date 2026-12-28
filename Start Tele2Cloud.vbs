' Double-click to start Tele2Cloud (no terminal window to accidentally close).
Option Explicit
Dim shell, fso, dir, electronExe
Set shell = CreateObject("WScript.Shell")
Set fso = CreateObject("Scripting.FileSystemObject")
dir = fso.GetParentFolderName(WScript.ScriptFullName)
electronExe = dir & "\node_modules\electron\dist\electron.exe"
If Not fso.FileExists(electronExe) Then
  MsgBox "Tele2Cloud is not installed yet." & vbCrLf & vbCrLf & "Open a terminal in this folder and run:  npm install", vbExclamation, "Tele2Cloud"
  WScript.Quit 1
End If
shell.CurrentDirectory = dir
shell.Run """" & electronExe & """ """ & dir & """", 1, False
