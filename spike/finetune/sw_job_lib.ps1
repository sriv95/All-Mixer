# Shared by the sw fine-tune job chain 80..85 (dot-sourced; never put this file in the queue).
# First run: no SWFT_* env is set. Later runs (9x-sw2-*.ps1) set SWFT_TAG (output dir and marker prefix) and SWFT_MUSDB. The dry run overrides them.
# The teacher targets of the first run (sw_ft\teacher) are shared and only read by later runs.
# Exit codes: 0 ok, 1 failed or not verified, 2 marker of an earlier job missing, 3 deadline (resumable), 4 killed at the hard deadline, 10 checkpoint STOP.
$ErrorActionPreference = 'Stop'
function Env1($n, $d) { $v = [Environment]::GetEnvironmentVariable($n); if ($v) { $v } else { $d } }
$td = 'D:\All-Mixer-Train-model\td'; Set-Location $td
$py = 'C:\Users\srivi\AppData\Local\Python\pythoncore-3.12-64\python.exe'
$base = Env1 'SWFT_BASE' $td; $tag = Env1 'SWFT_TAG' 'sw_ft'; $run = "$base\$tag"; $mk = "$base\markers"; $teacher = "$base\sw_ft\teacher"
$musdb = Env1 'SWFT_MUSDB' "$td\.cache\musdb18hq"
$steps = [int](Env1 'SWFT_STEPS' 5400)
# PC lent until 2026-12-25 23:00 +07. soft: scripts save and exit by themselves. hard: the process tree is killed.
$soft = [DateTimeOffset]::Parse((Env1 'SWFT_DEADLINE' '2026-12-25T22:25:00+07:00'))
$hard = [DateTimeOffset]::Parse((Env1 'SWFT_HARD' '2026-12-25T22:40:00+07:00'))
$env:SW_DEADLINE = "$($soft.ToUnixTimeSeconds())"
$env:PYTHONPATH = "$td\probe_sw_s1\pylib"; $env:MODELS_CACHE = "$td\.cache\models"; $env:PYTHONUNBUFFERED = '1'
function Say($m) { [Console]::Out.WriteLine("$(Get-Date -f s) $m"); [Console]::Out.Flush() }  # not the pipeline: must not end up in a function result
function Finish($code, $m) { Say "$m (exit $code)"; exit $code }
function Start-SwJob($own, $needs) {
  New-Item -ItemType Directory -Force "$run\logs", $mk | Out-Null
  if (Test-Path "$mk\$own") { Remove-Item "$mk\$own" }  # a rerun must earn its marker again
  foreach ($n in $needs) { if (-not (Test-Path "$mk\$n")) { Finish 2 "missing marker $mk\$n" } }
  if ([DateTimeOffset]::Now -ge $soft) { Finish 3 "deadline $($soft.ToString('s')) passed, not starting" }
}
# Runs python; returns its exit code. Sets $script:out to the stdout log. Ends the job itself at the hard deadline.
function Invoke-Py($name, $argline) {
  $script:out = "$run\logs\$name.log"; $err = "$run\logs\$name.err"
  if ([DateTimeOffset]::Now -ge $soft) { Finish 3 "deadline passed before $name" }
  Say "python $argline"
  $p = Start-Process $py -ArgumentList $argline -NoNewWindow -PassThru -RedirectStandardOutput $script:out -RedirectStandardError $err
  $null = $p.Handle
  while (-not $p.WaitForExit(2000)) {
    if ([DateTimeOffset]::Now -ge $hard) {
      & taskkill.exe /T /F /PID $p.Id | Out-Null
      $p.WaitForExit()
      Finish 4 "hard deadline: killed process tree of $name"
    }
  }
  $p.WaitForExit()
  Get-Content $script:out -Tail 15 | ForEach-Object { Say "  $_" }
  if ($p.ExitCode -ne 0) { Get-Content $err -Tail 15 | ForEach-Object { Say "  err $_" } }
  Say "$name python exit $($p.ExitCode)"
  return $p.ExitCode
}
function Assert-Py($code) { if ($code -ne 0) { Finish $code 'step did not complete' } }
function Write-Marker($own, $text) {
  Set-Content "$mk\$own.tmp" $text -Encoding ascii; Move-Item -Force "$mk\$own.tmp" "$mk\$own"
  Say "marker $own = $text"
}
function Last-Snap($dir) {
  Get-ChildItem $dir -Filter 'snap_*.pt' -File | Where-Object { $_.Name -match '^snap_(\d+)\.pt$' } | Sort-Object { [int]($_.BaseName -replace '\D', '') } | Select-Object -Last 1
}
function Train-Args($extra) {
  $f = Env1 'SWFT_FRAMES' '97,143,153,186,230,254,280'
  $s = ''; if ($env:SWFT_SNAPMIN) { $s = "--snap-min $env:SWFT_SNAPMIN --snap-first $env:SWFT_SNAPMIN" }
  "-u spike\duality_ft\train_duality.py --model sw --teacher-dir $teacher --musdb $musdb\train --holdout --out $run\run --eval-clips 0 --bs 1 --accum 4 --lr 1e-5 --grad-ckpt --workers 2 --frames $f --steps $steps $s $extra"
}
