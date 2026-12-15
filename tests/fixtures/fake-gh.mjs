// Stand-in for the GitHub CLI in updater tests (synthetic; never used by real runs).
// `--version`, and `attestation verify <file> --bundle <jsonl> ...` which "accepts" a bundle made by the
// test mock for this file's SHA-256 and echoes the certificate fields the mock put in it.
import { createHash } from 'node:crypto';
import fs from 'node:fs';

const a = process.argv.slice(2);
if (a[0] === '--version') { console.log(`gh version ${process.env.FAKE_GH_VERSION || '2.89.0'} (fake)`); process.exit(0); }
if (Object.keys(process.env).some((k) => /TOKEN|^GH_HOST$/i.test(k))) { console.error('token must not reach gh'); process.exit(9); }
if (a[0] !== 'attestation' || a[1] !== 'verify') process.exit(2);
const file = a[2];
const bundle = a[a.indexOf('--bundle') + 1];
for (const need of ['--repo', '--signer-workflow', '--deny-self-hosted-runners']) if (!a.includes(need)) { console.error(`missing ${need}`); process.exit(2); }
const hex = createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const bundles = fs.readFileSync(bundle, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
const b = bundles.find((x) => x.fakeFor === hex && !x.reject);
if (!b) { console.error('Error: verifying with issuer "sigstore.dev": no matching attestation'); process.exit(1); }
const repo = b.repo ?? 'https://github.com/oyueo-mm/AgentDock';
console.log(JSON.stringify([{ verificationResult: {
  statement: { subject: [{ name: 'x.zip', digest: { sha256: hex } }] },
  signature: { certificate: {
    issuer: 'https://token.actions.githubusercontent.com', runnerEnvironment: 'github-hosted', sourceRepositoryURI: repo,
    buildSignerURI: `${repo}/.github/workflows/release.yml@refs/heads/main`, sourceRepositoryRef: b.ref ?? 'refs/heads/main',
    sourceRepositoryIdentifier: b.repoId ?? '1494239090',
  } },
} }]));
