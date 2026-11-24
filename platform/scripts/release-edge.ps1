<#
  Run before `docker compose down` for a sandbox. Detaches the platform's
  Traefik from the sandbox's edge network; Docker refuses to remove a network
  that still has containers attached.

  Usage:
    .\platform\scripts\release-edge.ps1 -Name alpha
#>
param(
  [Parameter(Mandatory)][string]$Name
)

$ErrorActionPreference = 'Stop'

$traefik = docker ps -q --filter "label=sbx.role=platform" --filter "label=com.docker.compose.service=traefik"
if (-not $traefik) {
  Write-Host "ok: traefik is not running, nothing to detach"
  return
}

$edgeNetworks = docker network ls --format '{{.Name}}' --filter "label=sbx.name=$Name" --filter "label=sbx.role=edge"
$traefikNetworks = @((docker inspect -f '{{range $k, $v := .NetworkSettings.Networks}}{{$k}} {{end}}' $traefik).Trim() -split ' ')

foreach ($net in $edgeNetworks) {
  if ($traefikNetworks -contains $net) {
    docker network disconnect $net $traefik | Out-Null
    Write-Host "detached: traefik -x $net"
  }
}
