#!/bin/sh

set -eu

for project in python/frameworks/*; do
  framework=${project##*/}
  uv run --locked --project "$project" mypy --config-file=python/pyproject.toml \
    python/examples/"${framework}"_*.py
  uv run --locked --project "$project" pytest python/tests/frameworks/test_"${framework}"_*.py
done
