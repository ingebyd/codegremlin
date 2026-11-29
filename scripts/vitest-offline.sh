#!/bin/sh
# Run vitest in the current package (a vendored pi package) with no access to real LLMs:
# an empty environment (no API keys), an empty temporary HOME (no saved credentials such as
# ~/.pi/agent/auth.json, nothing refreshed or rewritten) and PI_NO_LOCAL_LLM=1 (no Ollama,
# LM Studio or llama.cpp tests). Provider tests then skip themselves.
# Used by the `test` script of packages/pi-ai and packages/pi-agent-core; `test:live` runs raw vitest.
set -eu
home=$(mktemp -d)
trap 'rm -rf "$home"' EXIT
env -i PATH="$PATH" HOME="$home" TMPDIR="${TMPDIR:-/tmp}" PI_NO_LOCAL_LLM=1 vitest --run "$@"
