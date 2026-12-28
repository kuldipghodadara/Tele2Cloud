' Explorer right-click handler. Sends the clicked path straight to the running Tele2Cloud app,
' which makes the link, copies it and shows the notification. No Node or PowerShell start-up, no window.
' Arguments: action, clicked path, runtime.json, program or script that starts the app when it is closed
Option Explicit
Dim fso, args, action, target, runtimeFile, startScript, i
Set fso = CreateObject("Scripting.FileSystemObject")
Set args = WScript.Arguments
If args.Count < 4 Then WScript.Quit 1
action = args(0)
target = args(1)
runtimeFile = args(2)
startScript = args(3)

If SendAction() Then WScript.Quit 0

' The app is closed: start it in the tray and try again for up to 25 seconds.
If fso.FileExists(startScript) Then
  If LCase(Right(startScript, 4)) = ".exe" Then
    CreateObject("WScript.Shell").Run """" & startScript & """ --hidden", 0, False
  Else
    CreateObject("WScript.Shell").Run "wscript.exe //B //NoLogo """ & startScript & """", 0, False
  End If
  For i = 1 To 50
    WScript.Sleep 500
    If SendAction() Then WScript.Quit 0
  Next
End If
CreateObject("WScript.Shell").Popup "Tele2Cloud is not running. Start it and try again.", 6, "Tele2Cloud", 48
WScript.Quit 1

Function SendAction()
  Dim json, port, token, http
  SendAction = False
  On Error Resume Next
  If Not fso.FileExists(runtimeFile) Then Exit Function
  json = fso.OpenTextFile(runtimeFile, 1).ReadAll
  port = Field(json, """port"":(\d+)")
  token = Field(json, """shellToken"":""([0-9a-f]+)""")
  If Err.Number <> 0 Or port = "" Or token = "" Then Exit Function
  Set http = CreateObject("WinHttp.WinHttpRequest.5.1")
  http.SetProxy 1
  http.SetTimeouts 1000, 1000, 3000, 20000
  http.Open "POST", "http://127.0.0.1:" & port & "/api/shell/" & action, False
  http.SetRequestHeader "Content-Type", "application/json"
  http.SetRequestHeader "X-Tele2Cloud-Token", token
  http.Send "{""path"":""" & JsonText(target) & """}"
  If Err.Number = 0 Then SendAction = (http.Status = 200 Or http.Status = 400)
End Function

Function Field(text, pattern)
  Dim re, found
  Field = ""
  Set re = New RegExp
  re.Pattern = pattern
  Set found = re.Execute(text)
  If found.Count > 0 Then Field = found(0).SubMatches(0)
End Function

' Escape everything that is not plain ASCII, so names in any language arrive intact.
Function JsonText(text)
  Dim n, code, out
  out = ""
  For n = 1 To Len(text)
    code = AscW(Mid(text, n, 1))
    If code < 0 Then code = code + 65536
    If code < 32 Or code > 126 Or code = 34 Or code = 92 Then
      out = out & "\u" & Right("0000" & Hex(code), 4)
    Else
      out = out & Chr(code)
    End If
  Next
  JsonText = out
End Function
