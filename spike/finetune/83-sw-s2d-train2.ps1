# S2b part 2: resume to the final step. Marker only when snap_<steps>.pt exists.
$ErrorActionPreference = 'Stop'
. D:\All-Mixer-Train-model\td\spike\finetune\sw_job_lib.ps1
Start-SwJob 'sw_ft_s2b2.ok' @('sw_ft_check.ok')
if (-not (Test-Path "$run\run\last.pt")) { Finish 1 'no last.pt to resume' }
Assert-Py (Invoke-Py 's2b2' (Train-Args '--resume'))
if (-not (Test-Path "$run\run\snap_$steps.pt")) { Finish 1 "step $steps not reached" }
Write-Marker 'sw_ft_s2b2.ok' "snap_$steps.pt"
