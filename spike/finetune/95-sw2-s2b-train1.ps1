# Second run of 81-sw-s2b-train1 (dropout 0, true stems): own output dir and markers (sw_ft2), shipped start weights, first run's teacher targets.
$ErrorActionPreference = 'Stop'
$env:SWFT_TAG = 'sw_ft2'
$env:SWFT_MUSDB = 'D:\All-Mixer-Train-model\td\.cache\musdb18hq_true'
& D:\All-Mixer-Train-model\td\spike\finetune\81-sw-s2b-train1.ps1
exit $LASTEXITCODE
