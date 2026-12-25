# S4: picked snapshot against shipped sw on the MUSDB test songs, 4 cells, gate_verdict --sw. Exit 0 = a verdict was produced (PASS or FAIL, in the marker). Resumable.
$ErrorActionPreference = 'Stop'
. D:\All-Mixer-Train-model\td\spike\finetune\sw_job_lib.ps1
Start-SwJob "${tag}_s4.ok" @("${tag}_s3.ok", 'sw_ft_test_stems.ok')
$picked = (Get-Content "$mk\${tag}_s3.ok" -TotalCount 1).Trim()
if ($picked -eq 'stock') { Finish 1 'no snapshot beats shipped sw on VALID14: nothing to gate' }
$lim = [int](Env1 'SWFT_GATE_LIMIT' 0); $q = ''; if ($lim) { $q = "--limit $lim --limit-sec $(Env1 'SWFT_LIMIT_SEC' 0)" }
$common = "-u spike\segmem\gate_sw.py --device cuda --root $musdb\test --set spike\finetune\eval_set.json $q"
Assert-Py (Invoke-Py 's4-base' "$common --out $run\gate\base.json")
$rc = Invoke-Py 's4-cand' "$common --ckpt $picked --out $run\gate\cand.json --base $run\gate\base.json"
$v = Select-String -Path $out -Pattern '^GATE: (PASS|FAIL)' | Select-Object -Last 1
if (-not $v -or $rc -gt 1) { Finish $(if ($rc) { $rc } else { 1 }) 'no gate verdict' }
$want = if ($lim) { $lim } else { 49 }
$n = (Get-Content "$run\gate\cand_cells\on3s.json" -Raw | ConvertFrom-Json).songs.Count
if ($n -ne $want) { Finish 1 "gate scored $n songs, want $want" }
Write-Marker "${tag}_s4.ok" $v.Line
