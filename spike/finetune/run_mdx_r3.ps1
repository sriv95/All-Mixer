& nvidia-smi -pl 150; $pl = [double]((& nvidia-smi --query-gpu=power.limit --format=csv,noheader,nounits) | Select-Object -First 1); if ($pl -ne 150) { Write-Error "power limit is $pl W, not 150 W"; exit 1 }
$py='C:\Users\srivi\AppData\Local\Python\pythoncore-3.12-64\python.exe'; $b='D:\All-Mixer-Train-model'; $td="$b\td"
$env:FRAC='0.85'  # 8 GiB x 0.85 cap: OOM instead of spilling into shared memory
# r3: init r2 best_by_sdr, time-based cosine (peak 5e-6, 500 warmup steps, 8 h deadline), weighted short crops, 10 held-out songs for in-run eval (T=64), snap every 45 min, snaps never deleted
& $py $td\bench.py train_mdx --onnx $td\models\compat-mdx.onnx --init $td\runs\mdx_r2\best_by_sdr.pt --teacher-dir $td\targets\deux --musdb $b\data\train --holdout $td\spike\finetune\holdout_r3.txt --out $td\runs\mdx_r3 --bs 2 --workers 2 --steps 10000000 --lr 5e-6 --sched time --deadline-hours 8 --warmup-steps 500 --frame-weights 0.30,0.30,0.12,0.08,0.08,0.06,0.06 --eval-every 4000 --eval-clips 10 --eval-frames 64 --snap-every 4000 --snap-minutes 45 --save-every 500
exit $LASTEXITCODE
