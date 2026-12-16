' Runs a script without a console window: wscript //B run.vbs "<node.exe>" [script.mjs, default bots.mjs]
Set sh = CreateObject("WScript.Shell")
Set fso = CreateObject("Scripting.FileSystemObject")
dir = fso.GetParentFolderName(WScript.ScriptFullName)
sh.CurrentDirectory = dir
script = "bots.mjs"
If WScript.Arguments.Count > 1 Then script = WScript.Arguments(1)
WScript.Quit sh.Run("""" & WScript.Arguments(0) & """ """ & dir & "\" & script & """", 0, True)
