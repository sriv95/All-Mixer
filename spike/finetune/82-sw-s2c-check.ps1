# Checkpoint: last part 1 snapshot against shipped sw on VALID14 (off3, off5). STOP (exit 10, no marker) if the paired bootstrap 95% CI upper bound of the instrumental delta is below 0.
$ErrorActionPreference = 'Stop'
. D:\All-Mixer-Train-model\td\spike\finetune\sw_job_lib.ps1
Start-SwJob "${tag}_check.ok" @("${tag}_s2b1.ok")
$snap = (Get-Content "$mk\${tag}_s2b1.ok" -TotalCount 1).Trim()
New-Item -ItemType Directory -Force "$run\ckpt" | Out-Null
if (@(Get-ChildItem "$run\ckpt" -Filter 'snap_*.pt' | Where-Object Name -ne $snap).Count) { Finish 1 "$run\ckpt holds another snapshot" }
if (-not (Test-Path "$run\ckpt\$snap")) { New-Item -ItemType HardLink -Path "$run\ckpt\$snap" -Target "$run\run\$snap" | Out-Null }
$q = ''; if ($env:SWFT_SONGS) { $q = "--songs `"$env:SWFT_SONGS`" --limit-sec $(Env1 'SWFT_LIMIT_SEC' 0)" }
Assert-Py (Invoke-Py 'check-score' "-u spike\duality_ft\pick_snapshot.py --model sw --snaps $run\ckpt --musdb $musdb\train --out $run\check_scores.json --device cuda $q")
$rc = Invoke-Py 'check-rule' "-u spike\duality_ft\job_util.py rule $run\check_scores.json $run\check_verdict.json"
if ($rc -eq 10) { Finish 10 'checkpoint verdict STOP: later jobs must not run' }
Assert-Py $rc
Write-Marker "${tag}_check.ok" 'CONTINUE'
