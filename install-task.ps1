# Registers two scheduled tasks. "TgBots": starts at logon, checked every 5 minutes, restarted if it died.
# "TgBotsUpdate": every 5 minutes runs update.mjs (new commit of origin/main -> tests -> restart of the bots).
$node = (Get-Command node).Source
$repeat = New-ScheduledTaskTrigger -Once -At (Get-Date) -RepetitionInterval (New-TimeSpan -Minutes 5)
$settings = New-ScheduledTaskSettingsSet -Hidden -StartWhenAvailable -MultipleInstances IgnoreNew -ExecutionTimeLimit ([TimeSpan]::Zero) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
$bots = New-ScheduledTaskAction -Execute 'wscript.exe' -Argument "//B //Nologo `"$PSScriptRoot\run.vbs`" `"$node`"" -WorkingDirectory $PSScriptRoot
Register-ScheduledTask -TaskName 'TgBots' -Action $bots -Trigger @((New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME), $repeat) -Settings $settings -User $env:USERNAME -Force
$upd = New-ScheduledTaskAction -Execute 'wscript.exe' -Argument "//B //Nologo `"$PSScriptRoot\run.vbs`" `"$node`" update.mjs" -WorkingDirectory $PSScriptRoot
Register-ScheduledTask -TaskName 'TgBotsUpdate' -Action $upd -Trigger $repeat -Settings $settings -User $env:USERNAME -Force
