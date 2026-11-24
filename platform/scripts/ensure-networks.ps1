<#
  Run after `docker compose up` for a sandbox. It:
    1. Checks that every container is attached to all the networks its compose
       file declares, and reconnects any that are missing.
    2. Attaches the platform's Traefik to the sandbox's edge network, so the
       sandbox's exposed services become routable.

  Step 1 exists because Docker Compose 2.24.x occasionally drops one network
  when a container joins more than one, which silently breaks routing (edge
  network) or service-to-service traffic (the sandbox's private network).

  Usage:
    .\platform\scripts\ensure-networks.ps1 -Name alpha -File examples\demo-shop\docker-compose.sandbox.yml
#>
param(
  [Parameter(Mandatory)][string]$Name,
  [Parameter(Mandatory)][string]$File
)

$ErrorActionPreference = 'Stop'
$project = "sbx-$Name"
$env:SBX_NAME = $Name

try {
  $config = docker compose -p $project -f $File config --format json | ConvertFrom-Json
} finally {
  Remove-Item Env:SBX_NAME -ErrorAction SilentlyContinue
}

$repaired = 0
foreach ($svc in $config.services.PSObject.Properties) {
  $service = $svc.Name
  $expected = @($svc.Value.networks.PSObject.Properties.Name | ForEach-Object { $config.networks.$_.name })

  $containers = docker ps -q `
    --filter "label=com.docker.compose.project=$project" `
    --filter "label=com.docker.compose.service=$service"

  foreach ($id in $containers) {
    $containerName = (docker inspect -f '{{.Name}}' $id).TrimStart('/')
    $actual = @((docker inspect -f '{{range $k, $v := .NetworkSettings.Networks}}{{$k}} {{end}}' $id).Trim() -split ' ')

    foreach ($net in $expected | Where-Object { $actual -notcontains $_ }) {
      docker network connect --alias $service $net $id | Out-Null
      Write-Host "repaired: $containerName reconnected to $net"
      $repaired++
    }
  }
}

if ($repaired -eq 0) {
  Write-Host "ok: all $project containers are on their declared networks"
}

$traefik = docker ps -q --filter "label=sbx.role=platform" --filter "label=com.docker.compose.service=traefik"
if (-not $traefik) {
  throw "Traefik is not running. Start it with: docker compose -f platform/docker-compose.yml up -d"
}

$edgeNetworks = docker network ls --format '{{.Name}}' --filter "label=sbx.name=$Name" --filter "label=sbx.role=edge"
$traefikNetworks = @((docker inspect -f '{{range $k, $v := .NetworkSettings.Networks}}{{$k}} {{end}}' $traefik).Trim() -split ' ')

foreach ($net in $edgeNetworks) {
  if ($traefikNetworks -contains $net) {
    Write-Host "ok: traefik already attached to $net"
  } else {
    docker network connect $net $traefik | Out-Null
    Write-Host "attached: traefik -> $net"
  }
}
