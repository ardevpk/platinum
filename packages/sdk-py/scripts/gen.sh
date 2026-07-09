#!/usr/bin/env bash
# Regenerate the Python typed models from the OpenAPI spec.
#   pip install 'datamodel-code-generator[http]==0.68.1' black isort
#   packages/sdk-py/scripts/gen.sh
# Pin the generator version (see CI) — an unpinned bump reshapes the models and
# would spuriously fail the codegen drift gate.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../../.." && pwd)"
python3 -m datamodel_code_generator \
  --input "$ROOT/apps/api/openapi.codegen.json" --input-file-type openapi \
  --output "$ROOT/packages/sdk-py/platinum/_generated/models.py" \
  --output-model-type pydantic_v2.BaseModel \
  --formatters black --formatters isort \
  --use-schema-description
echo "wrote packages/sdk-py/platinum/_generated/models.py"
