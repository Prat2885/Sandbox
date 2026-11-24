import { loadSpec, SpecError } from '../index';

const file = process.argv[2] ?? 'sandbox.yaml';

try {
  const { spec } = loadSpec(file);
  const sample = '<sandbox>';

  console.log(`✔ ${file} is valid\n`);
  console.log(`app:     ${spec.name}`);
  console.log(`build:   ${spec.build.mode}`);
  console.log(`limits:  memory ${spec.limits.memory}, ttl ${spec.limits.ttl}\n`);

  console.log('services:');
  for (const [name, svc] of Object.entries(spec.services)) {
    const source = svc.build ? `build ${svc.build.context}` : `image ${svc.image}`;
    const url =
      spec.primary === name
        ? `http://${sample}.localhost`
        : svc.expose
          ? `http://${name}.${sample}.localhost`
          : 'private';
    console.log(`  ${name.padEnd(10)} ${source.padEnd(28)} ${url}`);
  }

  const mocks = Object.entries(spec.mocks);
  if (mocks.length > 0) {
    console.log('\nmocks:');
    for (const [name, mock] of mocks) {
      const url = mock.expose ? `http://${name}.${sample}.localhost` : 'private';
      console.log(`  ${name.padEnd(10)} ${mock.type.padEnd(28)} ${url}`);
    }
  }

  if (spec.data) {
    const { database, migrate, seed } = spec.data;
    console.log('\ndata:');
    console.log(`  database   ${database.engine} '${database.name}' on service ${database.service}`);
    if (migrate) console.log(`  migrate    ${migrate.service}: ${migrate.command.join(' ')}`);
    if (seed) console.log(`  seed       ${seed.service}: ${seed.command.join(' ')}`);
    console.log(`  snapshot   ${spec.data.snapshot_after_seed ? 'after seed' : 'off'}`);
  }
} catch (err) {
  if (err instanceof SpecError) {
    console.error(`✖ ${err.file} is invalid:`);
    for (const problem of err.problems) console.error(`  - ${problem}`);
    process.exit(1);
  }
  throw err;
}
