#!/usr/bin/env python3
"""
EXPERIMENTAL / KNOWN-INCORRECT OUTPUT.

The key remapping loads cleanly into MLX-Whisper, but the converted model
currently produces wrong transcriptions (hallucinations) — the numerical mapping
is not yet bit-faithful to the HF reference. Do NOT use the output as the default
model; large-v3 with language=da is recommended for Danish. This file is kept as
a starting point for getting the conversion correct (validate against the HF
model's own output before trusting it).

Convert a Hugging Face Transformers Whisper checkpoint (e.g. a Danish-finetuned
model like syvai/hviske-v3) into the MLX-Whisper on-disk format that
mlx_whisper.load_models.load_model expects: a config.json with MLX
ModelDimensions fields + a weights.safetensors with MLX key names.

The standard mlx-examples converter only accepts OpenAI-format checkpoints, and
hviske ships in HF-transformers format — hence this dedicated remapper.

Usage:
  uv run --with transformers --with torch --with safetensors --with mlx \
     scripts/hf_whisper_to_mlx.py <hf-repo-or-path> <out-dir> [--dtype float16|float32]
"""
import argparse
import json
from pathlib import Path

import mlx.core as mx
import numpy as np
import torch
from safetensors.numpy import save_file
from transformers import WhisperForConditionalGeneration


def remap_key(k: str) -> str | None:
    """HF Whisper state_dict key -> MLX Whisper key. Returns None to drop."""
    k = k.replace("model.", "", 1) if k.startswith("model.") else k
    # tied output projection — MLX reuses token_embedding, so drop it.
    if k.startswith("proj_out"):
        return None
    # The encoder positional embedding is a fixed sinusoid buffer in MLX-Whisper
    # (not a loaded parameter), so drop the HF copy — MLX recomputes it.
    if k == "encoder.embed_positions.weight":
        return None
    # top-level embeddings / norms
    k = k.replace("decoder.embed_positions.weight", "decoder.positional_embedding")
    k = k.replace("decoder.embed_tokens.weight", "decoder.token_embedding.weight")
    k = k.replace("encoder.layer_norm.", "encoder.ln_post.")
    k = k.replace("decoder.layer_norm.", "decoder.ln.")
    # per-layer blocks
    k = k.replace("encoder.layers.", "encoder.blocks.")
    k = k.replace("decoder.layers.", "decoder.blocks.")
    # attention projections
    k = k.replace("self_attn.q_proj", "attn.query")
    k = k.replace("self_attn.k_proj", "attn.key")
    k = k.replace("self_attn.v_proj", "attn.value")
    k = k.replace("self_attn.out_proj", "attn.out")
    k = k.replace("self_attn_layer_norm", "attn_ln")
    k = k.replace("encoder_attn.q_proj", "cross_attn.query")
    k = k.replace("encoder_attn.k_proj", "cross_attn.key")
    k = k.replace("encoder_attn.v_proj", "cross_attn.value")
    k = k.replace("encoder_attn.out_proj", "cross_attn.out")
    k = k.replace("encoder_attn_layer_norm", "cross_attn_ln")
    # mlp
    k = k.replace("fc1", "mlp1")
    k = k.replace("fc2", "mlp2")
    k = k.replace("final_layer_norm", "mlp_ln")
    return k


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("hf")
    ap.add_argument("out")
    ap.add_argument("--dtype", default="float16", choices=["float16", "float32"])
    args = ap.parse_args()

    out = Path(args.out)
    out.mkdir(parents=True, exist_ok=True)
    np_dtype = np.float16 if args.dtype == "float16" else np.float32

    print(f"loading HF model {args.hf} ...", flush=True)
    model = WhisperForConditionalGeneration.from_pretrained(args.hf, torch_dtype=torch.float32)
    hf = model.config
    sd = model.state_dict()

    dims = {
        "n_mels": hf.num_mel_bins,
        "n_audio_ctx": hf.max_source_positions,
        "n_audio_state": hf.d_model,
        "n_audio_head": hf.encoder_attention_heads,
        "n_audio_layer": hf.encoder_layers,
        "n_vocab": hf.vocab_size,
        "n_text_ctx": hf.max_target_positions,
        "n_text_state": hf.d_model,
        "n_text_head": hf.decoder_attention_heads,
        "n_text_layer": hf.decoder_layers,
    }
    print("dims:", dims, flush=True)

    weights = {}
    dropped = 0
    for k, v in sd.items():
        nk = remap_key(k)
        if nk is None:
            dropped += 1
            continue
        arr = v.detach().cpu().to(torch.float32).numpy()
        # MLX Conv1d weight is (out, kernel, in); PyTorch conv1d is (out, in, kernel).
        if (nk.endswith("conv1.weight") or nk.endswith("conv2.weight")) and arr.ndim == 3:
            arr = arr.transpose(0, 2, 1)
        weights[nk] = arr.astype(np_dtype)

    print(f"remapped {len(weights)} tensors, dropped {dropped}", flush=True)
    save_file(weights, str(out / "weights.safetensors"))
    with open(out / "config.json", "w") as f:
        json.dump(dims, f, indent=2)
    print(f"wrote {out}/weights.safetensors + config.json", flush=True)

    # Sanity-load through MLX so a broken mapping fails here, not at runtime.
    import mlx_whisper.load_models as lm
    m = lm.load_model(str(out), dtype=mx.float16)
    mx.eval(m.parameters())
    print("OK: MLX load_model succeeded", flush=True)


if __name__ == "__main__":
    main()
