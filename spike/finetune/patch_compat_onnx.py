"""Patch trained MDX weights into the shipped compat-mdx.onnx graph (do NOT use mdx_torch.export_onnx: opset 17, 173 nodes, other graph).
  python spike/finetune/patch_compat_onnx.py TRAINED.pt [--base models-out/hf/v2/compat-mdx.onnx] --out new-compat-mdx.onnx [--fp16 mdx-fp16.onnx]
TRAINED.pt = trainable state dict (snap_*.pt / best_by_sdr.pt; mdx_torch.save). Keys are onnx2torch module names '<NodeName>.weight|bias' (Conv_*, ConvTranspose_*):
the initializer is the node's input[1] (weight) / input[2] (bias). r2 patched 90 (80 Conv + 10 ConvTranspose keys). BatchNorm tensors stay from the base.
Asserts: every key maps to exactly one initializer, no initializer is hit twice, equal shape and dtype, node count, opset, IO names/dims unchanged. Writes fp32 onnx; --fp16 then runs scripts/mdx-to-fp16.py on it.
Parity (torch vs patched ONNX on 3 test clips, expect > 40 dB fp32): .venv/bin/python spike/finetune/parity_mdx.py --onnx new-compat-mdx.onnx --pt TRAINED.pt --T 64"""
import argparse, pathlib, subprocess, sys
import numpy as np, onnx, torch
from onnx import numpy_helper

ROOT = pathlib.Path(__file__).resolve().parents[2]


def sig(m):  # graph invariants
    io = lambda ts: [(t.name, [d.dim_param or d.dim_value for d in t.type.tensor_type.shape.dim], t.type.tensor_type.elem_type) for t in ts]
    return dict(nodes=len(m.graph.node), ops=sorted(n.op_type for n in m.graph.node), opset=[(o.domain, o.version) for o in m.opset_import], inputs=io(m.graph.input), outputs=io(m.graph.output),
                node_names=[n.name for n in m.graph.node], n_init=len(m.graph.initializer))


def patch(sd, base):
    m = onnx.load(str(base)); before = sig(m); nodes = {n.name: n for n in m.graph.node}; ini = {i.name: i for i in m.graph.initializer}; used = {}
    for k, v in sd.items():
        mod, p = k.rsplit('.', 1); n = nodes.get(mod); assert n is not None and p in ('weight', 'bias'), f'no node for {k}'
        idx = 1 if p == 'weight' else 2; assert len(n.input) > idx, f'{k}: node {mod} has {len(n.input)} inputs'
        name = n.input[idx]; assert name in ini, f'{k}: input {name} is not an initializer'; assert name not in used, f'{name} mapped twice ({used[name]}, {k})'
        old = numpy_helper.to_array(ini[name]); new = v.detach().cpu().numpy()
        assert tuple(old.shape) == tuple(new.shape), f'{k}: shape {old.shape} vs {new.shape}'; assert old.dtype == np.float32, f'{k}: base dtype {old.dtype}'
        ini[name].CopyFrom(numpy_helper.from_array(new.astype(np.float32), name)); used[name] = k
    assert len(used) == len(sd), (len(used), len(sd))
    after = sig(m); assert before == after, 'graph invariants changed: ' + str([x for x in before if before[x] != after[x]])
    return m, used


if __name__ == '__main__':
    ap = argparse.ArgumentParser(); ap.add_argument('pt'); ap.add_argument('--base', default=str(ROOT / 'models-out/hf/v2/compat-mdx.onnx')); ap.add_argument('--out', required=True); ap.add_argument('--fp16')
    a = ap.parse_args(); sd = torch.load(a.pt, map_location='cpu', weights_only=False); sd = sd.get('model', sd)
    m, used = patch(sd, a.base); onnx.save(m, a.out)
    s = sig(m); print(f'patched {len(used)} initializers into {a.out}: {s["nodes"]} nodes, opset {s["opset"]}, inputs {[i[0] for i in s["inputs"]]}, outputs {[o[0] for o in s["outputs"]]}')
    if a.fp16: subprocess.run([sys.executable, str(ROOT / 'scripts/mdx-to-fp16.py'), a.out, a.fp16], check=True); print('fp16 ->', a.fp16)
