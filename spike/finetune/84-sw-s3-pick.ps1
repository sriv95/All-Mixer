# S3: pick among 10 snapshots spread over the run (final included) on VALID14, mean instrumental delta of off3 and off5. Resumable.
$ErrorActionPreference = 'Stop'
. D:\All-Mixer-Train-model\td\spike\finetune\sw_job_lib.ps1
Start-SwJob "${tag}_s3.ok" @("${tag}_s2b2.ok")
$n = [int](Env1 'SWFT_PICK_N' 10)
Assert-Py (Invoke-Py 'select' "-u spike\duality_ft\job_util.py select $run\run $run\pick10 $n $steps")
$q = ''; if ($env:SWFT_SONGS) { $q = "--songs `"$env:SWFT_SONGS`" --limit-sec $(Env1 'SWFT_LIMIT_SEC' 0)" }
if (Test-Path "$run\picked.txt") { Remove-Item "$run\picked.txt" }
Assert-Py (Invoke-Py 's3' "-u spike\duality_ft\pick_snapshot.py --model sw --snaps $run\pick10 --musdb $musdb\train --out $run\pick.json --out-pick $run\picked.txt --device cuda $q")
$picked = (Get-Content "$run\picked.txt" -TotalCount 1).Trim()
if ($picked -ne 'stock' -and -not (Test-Path $picked)) { Finish 1 "picked path not found: $picked" }
Write-Marker "${tag}_s3.ok" $picked
