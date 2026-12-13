#!/usr/bin/env bash
set -euo pipefail

python -m venv "$RUNNER_TEMP/venv"
"$RUNNER_TEMP/venv/bin/python" -m pip install --disable-pip-version-check --no-deps -r tests/requirements-backend.txt
"$RUNNER_TEMP/venv/bin/python" -m pip check
"$RUNNER_TEMP/venv/bin/python" -VV
