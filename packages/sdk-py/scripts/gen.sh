#!/usr/bin/env bash
# Regenerate the Python typed models from the OpenAPI spec.
#   pip install 'datamodel-code-generator==0.68.1' 'black==26.5.1' 'isort==8.0.1'
#   packages/sdk-py/scripts/gen.sh
# Pin generator AND formatter versions (see CI) — an unpinned bump reshapes the
# models and spuriously fails the codegen drift gate. --disable-timestamp keeps
# the output deterministic (the header timestamp otherwise changes every run).
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../../.." && pwd)"
python3 -m datamodel_code_generator \
  --input "$ROOT/apps/api/openapi.codegen.json" --input-file-type openapi \
  --output "$ROOT/packages/sdk-py/platinum/_generated/models.py" \
  --output-model-type pydantic_v2.BaseModel \
  --formatters black --formatters isort \
  --disable-timestamp \
  --use-schema-description
echo "wrote packages/sdk-py/platinum/_generated/models.py"
