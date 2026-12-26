#!/bin/sh
# Fetch the raw KKBox tables (1.5 GB) from a public Hugging Face mirror.
set -eu
cd "$(dirname "$0")/.."
mkdir -p data/raw data/built
for table in targets members transactions; do
  curl -fL --retry 3 -o "data/raw/$table.parquet" \
    "https://huggingface.co/datasets/athrvmrjkr/telecom-cvm-kkbox/resolve/main/data/$table.parquet"
done
