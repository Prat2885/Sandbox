# Runs the sbx CLI from PowerShell: .\sbx up alpha  (or just `sbx` once this folder is on PATH)
& node "$PSScriptRoot\node_modules\tsx\dist\cli.mjs" "$PSScriptRoot\packages\cli\src\main.ts" @args
exit $LASTEXITCODE
