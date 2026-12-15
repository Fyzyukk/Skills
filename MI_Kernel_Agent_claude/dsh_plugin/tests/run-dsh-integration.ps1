# Run dsh-integration.spec.ts against real DSH services from a DSH checkout.
# The spec is copied next to DSH's own Agent Team tests (its relative imports
# need that location), run with the checkout's vitest, then removed.
#
#   pwsh -File dsh_plugin/tests/run-dsh-integration.ps1 -DshCheckout <path-to>\deepseek-harness
param(
  [string]$DshCheckout = '<path-to>\deepseek-harness'
)
$ErrorActionPreference = 'Stop'
$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$spec = Join-Path $here 'dsh-integration.spec.ts'
$plugin = (Resolve-Path (Join-Path $here '..\index.mjs')).Path
$target = Join-Path $DshCheckout 'packages\experimental\tool-agent-team\tests\mi-kernel-team.local.spec.ts'
if (-not (Test-Path (Join-Path $DshCheckout 'packages\experimental\tool-agent-team'))) {
  throw "Not a DSH 0.2.x checkout: $DshCheckout"
}
Copy-Item $spec $target -Force
$env:MI_DSH_PLUGIN = $plugin
Push-Location $DshCheckout
try {
  pnpm exec vitest run packages/experimental/tool-agent-team/tests/mi-kernel-team.local.spec.ts --reporter=verbose
  $code = $LASTEXITCODE
} finally {
  Pop-Location
  Remove-Item $target -Force -ErrorAction SilentlyContinue
}
exit $code
