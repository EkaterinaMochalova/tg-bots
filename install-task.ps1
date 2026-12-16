# Registers the scheduled task "TgBots": starts at logon, checked every 5 minutes, restarted if it died.
$node = (Get-Command node).Source
$action = New-ScheduledTaskAction -Execute 'wscript.exe' -Argument "//B //Nologo `"$PSScriptRoot\run.vbs`" `"$node`"" -WorkingDirectory $PSScriptRoot
$triggers = @(
  (New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME),
  (New-ScheduledTaskTrigger -Once -At (Get-Date) -RepetitionInterval (New-TimeSpan -Minutes 5))
)
$settings = New-ScheduledTaskSettingsSet -Hidden -StartWhenAvailable -MultipleInstances IgnoreNew -ExecutionTimeLimit ([TimeSpan]::Zero) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
Register-ScheduledTask -TaskName 'TgBots' -Action $action -Trigger $triggers -Settings $settings -User $env:USERNAME -Force
