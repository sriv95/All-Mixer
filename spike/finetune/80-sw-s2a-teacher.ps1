# S2a: sw long-mode teacher targets for the 86 MUSDB train songs outside VALID14. Resumable by song.
$ErrorActionPreference = 'Stop'
. D:\All-Mixer-Train-model\td\spike\finetune\sw_job_lib.ps1
Start-SwJob 'sw_ft_s2a.ok' @()
$lim = [int](Env1 'SWFT_LIMIT_SONGS' 0); $l = ''; if ($lim) { $l = "--limit $lim" }
Assert-Py (Invoke-Py 's2a' "-u spike\finetune\make_targets.py --sw --musdb $musdb\train --holdout --device cuda $l $run\teacher")
$want = if ($lim) { $lim } else { 86 }
$ids = @(Get-Content "$run\teacher\targets.tsv" | Select-Object -Skip 1 | ForEach-Object { ($_ -split "`t")[0] } | Sort-Object -Unique)
if ($ids.Count -ne $want) { Finish 1 "teacher has $($ids.Count) songs, want $want" }
foreach ($i in $ids) { $n = @(Get-ChildItem -LiteralPath "$run\teacher\$i" -Filter '*.flac' -File | Where-Object { $_.Name -notlike '.tmp.*' -and $_.Length -gt 0 }).Count; if ($n -ne 7) { Finish 1 "$i has $n of 7 files" } }
Write-Marker 'sw_ft_s2a.ok' "$($ids.Count) songs"
