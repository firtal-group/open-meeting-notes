#!/usr/bin/env bash
#
# EXPERIMENTAL — the HF->MLX conversion below currently produces INCORRECT
# transcription output (hallucinations). Do not rely on the result yet; use the
# default large-v3 model for Danish. Kept for future work on a correct mapping.
#
# Convert a Danish-finetuned Whisper model to MLX format for local transcription.
#
# The default upstream Whisper (large-v3) already transcribes Danish reasonably
# when the language is pinned to "da". For noticeably better Danish, this script
# converts a Danish-finetuned Whisper checkpoint to MLX once; point
# MEETING_NOTES_MODEL at the output dir afterwards (or run setup.sh --whisper hviske).
#
# Source model (default): syvai/hviske-v3 — a Danish-finetuned Whisper-large-v3.
# Override with --hf <hf-repo> to use a different Danish Whisper.
#
# Usage:
#   scripts/convert-danish-model.sh [--hf <repo>] [--out <dir>] [--quantize]
#
set -euo pipefail

HF_REPO="syvai/hviske-v3"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
OUT_DIR="$REPO_DIR/models/hviske-v3-mlx"
QUANTIZE=""

while [[ $# -gt 0 ]]; do
  case "$1" in
    --hf) HF_REPO="$2"; shift 2 ;;
    --out) OUT_DIR="$2"; shift 2 ;;
    --quantize) QUANTIZE="--quantize"; shift ;;
    -h|--help) grep '^#' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "Unknown option: $1" >&2; exit 1 ;;
  esac
done

if [[ "$(uname -s)" != "Darwin" || "$(uname -m)" != "arm64" ]]; then
  echo "ERROR: MLX conversion requires macOS on Apple Silicon (arm64)." >&2
  exit 1
fi
command -v uv >/dev/null || { echo "ERROR: 'uv' not found (brew install uv)." >&2; exit 1; }

echo "Converting $HF_REPO -> $OUT_DIR (MLX)"
mkdir -p "$(dirname "$OUT_DIR")"

# hviske ships in Hugging Face Transformers format, which the mlx-examples
# converter does NOT accept (it only takes OpenAI-format checkpoints). We use
# our own HF->MLX remapper, run through uv so no venv is needed.
DTYPE="float16"
[[ -n "$QUANTIZE" ]] && DTYPE="float16"  # quantization not yet wired; keep fp16
uv run --with transformers --with torch --with safetensors --with mlx \
       --with mlx-whisper --with numpy \
  python "$SCRIPT_DIR/hf_whisper_to_mlx.py" "$HF_REPO" "$OUT_DIR" --dtype "$DTYPE"

echo
echo "Done. Use it by setting:"
echo "  MEETING_NOTES_MODEL=$OUT_DIR"
echo "or re-run:  scripts/setup.sh --whisper hviske --lang da"
