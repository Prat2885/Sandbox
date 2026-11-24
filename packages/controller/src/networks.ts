import { docker, lines } from './docker';

/** Running (non one-off) containers of one compose service. */
export async function serviceContainers(project: string, service: string): Promise<string[]> {
  return lines(
    await docker([
      'ps',
      '-q',
      '--filter',
      `label=com.docker.compose.project=${project}`,
      '--filter',
      `label=com.docker.compose.service=${service}`,
      '--filter',
      'label=com.docker.compose.oneoff=False',
    ]),
  );
}

export async function containerNetworks(id: string): Promise<string[]> {
  const json = await docker(['inspect', '-f', '{{json .NetworkSettings.Networks}}', id]);
  return Object.keys(JSON.parse(json) ?? {});
}

/**
 * Reconnects containers to any declared network they are missing.
 * Docker Compose 2.24.x occasionally drops one network when a container joins more than one.
 */
export async function repairNetworks(project: string, expected: Record<string, string[]>): Promise<string[]> {
  const repaired: string[] = [];
  for (const [service, networks] of Object.entries(expected)) {
    for (const id of await serviceContainers(project, service)) {
      const actual = await containerNetworks(id);
      for (const network of networks.filter((n) => !actual.includes(n))) {
        await docker(['network', 'connect', '--alias', service, network, id]);
        repaired.push(`${service} -> ${network}`);
      }
    }
  }
  return repaired;
}

export async function findTraefik(): Promise<string | null> {
  const ids = lines(
    await docker(['ps', '-q', '--filter', 'label=sbx.role=platform', '--filter', 'label=com.docker.compose.service=traefik']),
  );
  return ids[0] ?? null;
}

/** Connects Traefik to a sandbox's edge network. Returns false if it was already attached. */
export async function attachTraefik(traefik: string, network: string): Promise<boolean> {
  if ((await containerNetworks(traefik)).includes(network)) return false;
  await docker(['network', 'connect', network, traefik]);
  return true;
}

/** Disconnects Traefik from every edge network belonging to a sandbox. */
export async function detachTraefik(sandbox: string): Promise<string[]> {
  const traefik = await findTraefik();
  if (!traefik) return [];
  const edgeNetworks = lines(
    await docker([
      'network',
      'ls',
      '--format',
      '{{.Name}}',
      '--filter',
      `label=sbx.name=${sandbox}`,
      '--filter',
      'label=sbx.role=edge',
    ]),
  );
  const attached = await containerNetworks(traefik);
  const detached: string[] = [];
  for (const network of edgeNetworks.filter((n) => attached.includes(n))) {
    await docker(['network', 'disconnect', network, traefik]);
    detached.push(network);
  }
  return detached;
}
