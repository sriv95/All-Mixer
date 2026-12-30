"""Native ORT CPU (fp32) on the inputs cpu_fast.mjs dumped: writes y.bin / splY.bin, prints MDX step times as JSON."""
import json
import sys
import time

import numpy as np
import onnxruntime as ort

work, T, steps = sys.argv[1], int(sys.argv[2]), int(sys.argv[3])
x = np.fromfile(f"{work}/x.bin", np.float32).reshape(1, 4, 2048, T)
spl_x = np.fromfile(f"{work}/splX.bin", np.float32).reshape(2, 1, 64, 1024)
mdx = ort.InferenceSession(f"{work}/mdx32.onnx", providers=["CPUExecutionProvider"])
spl = ort.InferenceSession(f"{work}/spl32.onnx", providers=["CPUExecutionProvider"])
times = []
for i in range(steps + 3):
    a = time.perf_counter()
    y = mdx.run(None, {mdx.get_inputs()[0].name: x})[0]
    if i >= 3:
        times.append((time.perf_counter() - a) * 1000)
y.astype(np.float32).tofile(f"{work}/y.bin")
spl.run(None, {spl.get_inputs()[0].name: spl_x})[0].astype(np.float32).tofile(f"{work}/splY.bin")
print(json.dumps({"ort": ort.__version__, "mdx": {"p50": float(np.percentile(times, 50)), "p90": float(np.percentile(times, 90))}}))
