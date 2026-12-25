# Second run of 83-sw-s2d-train2 (dropout 0, true stems): own output dir and markers (sw_ft2), shipped start weights, first run's teacher targets.
$ErrorActionPreference = 'Stop'
$env:SWFT_TAG = 'sw_ft2'
$env:SWFT_MUSDB = 'D:\All-Mixer-Train-model\td\.cache\musdb18hq_true'
& D:\All-Mixer-Train-model\td\spike\finetune\83-sw-s2d-train2.ps1
exit $LASTEXITCODE
