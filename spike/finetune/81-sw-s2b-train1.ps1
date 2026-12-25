# S2b part 1: about 1 h of the 5400-step schedule (cosine stays on --steps; --max-hours only stops).
$ErrorActionPreference = 'Stop'
. D:\All-Mixer-Train-model\td\spike\finetune\sw_job_lib.ps1
Start-SwJob "${tag}_s2b1.ok" @('sw_ft_s2a.ok')
$res = ''; if (Test-Path "$run\run\last.pt") { $res = '--resume' }
Assert-Py (Invoke-Py 's2b1' (Train-Args "--max-hours $(Env1 'SWFT_PART1_H' 1) $res"))
if (-not (Select-String -Path $out -Pattern '^max-hours reached' -Quiet)) { Finish 1 'part 1 did not stop on --max-hours' }
$s = Last-Snap "$run\run"
if (-not $s -or $s.Name -eq 'snap_0.pt') { Finish 1 'no trained snapshot' }
Write-Marker "${tag}_s2b1.ok" $s.Name
