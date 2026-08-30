#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { builtinModules, createRequire } from 'node:module';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';

const packageDir = path.resolve(new URL('..', import.meta.url).pathname);
const repoRoot = path.resolve(packageDir, '..', '..');
const tempRoot = mkdtempSync(path.join(os.tmpdir(), 'pi-delegate-pack-smoke-'));
const keepTemp = process.env.KEEP_PI_DELEGATE_PACK_SMOKE === '1';
const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';

function fail(message) {
  throw new Error(message);
}

function run(command, args, options = {}) {
  return execFileSync(command, args, {
    cwd: options.cwd ?? packageDir,
    encoding: 'utf8',
    stdio: options.stdio ?? ['ignore', 'pipe', 'pipe'],
    env: {
      ...process.env,
      npm_config_audit: 'false',
      npm_config_fund: 'false',
      npm_config_progress: 'false',
      ...options.env,
    },
  });
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function listFiles(dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listFiles(full));
    else if (entry.isFile()) out.push(full);
  }
  return out;
}

function packageNameForSpecifier(specifier) {
  if (specifier.startsWith('node:')) return null;
  if (specifier.startsWith('.') || specifier.startsWith('/')) return null;
  const [first, second] = specifier.split('/');
  return first?.startsWith('@') ? `${first}/${second}` : first;
}

function assertNoUndeclaredRuntimeImports(pkg) {
  const declared = new Set([
    ...Object.keys(pkg.dependencies ?? {}),
    ...Object.keys(pkg.peerDependencies ?? {}),
    ...Object.keys(pkg.optionalDependencies ?? {}),
  ]);
  const builtins = new Set([...builtinModules, ...builtinModules.map((name) => `node:${name}`)]);
  const missing = new Set();
  for (const file of listFiles(path.join(packageDir, 'src')).filter((name) => name.endsWith('.ts'))) {
    const source = fs.readFileSync(file, 'utf8');
    const imports = source.matchAll(/(?:^|\n)\s*import(?:\s+type)?(?:[\s\S]*?\sfrom\s*)?['"]([^'"]+)['"]/g);
    for (const match of imports) {
      const specifier = match[1];
      if (builtins.has(specifier)) continue;
      const packageName = packageNameForSpecifier(specifier);
      if (packageName && !declared.has(packageName)) missing.add(`${path.relative(packageDir, file)} imports ${specifier} (declare ${packageName})`);
    }
  }
  if (missing.size) fail(`Undeclared runtime import(s):\n${Array.from(missing).sort().join('\n')}`);
}

function assertManifest(pkg, packedFiles) {
  if (pkg.pi?.extensions?.[0] !== './src/index.ts') fail('package.json pi.extensions must include ./src/index.ts');
  if (pkg.exports?.['.'] !== './src/index.ts') fail('package.json exports["."] must target ./src/index.ts');
  if (pkg.exports?.['./footer'] !== './src/footer.ts') fail('package.json exports["./footer"] must target ./src/footer.ts');

  const required = ['package.json', 'README.md', 'DEVELOPMENT.md', 'src/index.ts', 'src/footer.ts', 'scripts/pack-smoke.mjs'];
  for (const file of required) {
    if (!packedFiles.has(file)) fail(`Packed tarball is missing ${file}`);
  }
  for (const file of listFiles(path.join(packageDir, 'src'))) {
    const rel = path.relative(packageDir, file).split(path.sep).join('/');
    if (!packedFiles.has(rel)) fail(`Packed tarball is missing source file ${rel}`);
  }
  for (const extension of pkg.pi.extensions ?? []) {
    const rel = extension.replace(/^\.\//, '');
    if (!packedFiles.has(rel)) fail(`Packed tarball is missing pi extension entry ${extension}`);
  }
}

function npmPack() {
  const json = run(npm, ['pack', '--json', '--pack-destination', tempRoot]);
  const [packed] = JSON.parse(json);
  if (!packed?.filename || !Array.isArray(packed.files)) fail('npm pack did not return a file manifest');
  return {
    tarball: path.join(tempRoot, packed.filename),
    files: new Set(packed.files.map((file) => file.path)),
  };
}

function installTarballWithoutNetwork(tarball, pkg) {
  const installDir = path.join(tempRoot, 'install');
  const packageRoot = path.join(installDir, 'node_modules', '@mkellerman');
  const extractDir = path.join(tempRoot, 'extract');
  fs.mkdirSync(packageRoot, { recursive: true });
  fs.mkdirSync(extractDir, { recursive: true });
  writeFileSync(path.join(installDir, 'package.json'), '{"type":"module","private":true}\n');
  run('tar', ['-xzf', tarball, '-C', extractDir]);
  fs.renameSync(path.join(extractDir, 'package'), path.join(packageRoot, 'pi-delegate'));

  const declared = new Set([
    ...Object.keys(pkg.dependencies ?? {}),
    ...Object.keys(pkg.peerDependencies ?? {}),
    ...Object.keys(pkg.optionalDependencies ?? {}),
  ]);
  for (const dependency of declared) {
    const source = path.join(repoRoot, 'node_modules', ...dependency.split('/'));
    if (!fs.existsSync(source)) fail(`Declared dependency is unavailable in the test fixture: ${dependency}`);
    const destination = path.join(installDir, 'node_modules', ...dependency.split('/'));
    fs.mkdirSync(path.dirname(destination), { recursive: true });
    fs.symlinkSync(source, destination, process.platform === 'win32' ? 'junction' : 'dir');
  }
  return installDir;
}


function resolvePiPackageDir() {
  if (process.env.PI_CODING_AGENT_PACKAGE_DIR) return process.env.PI_CODING_AGENT_PACKAGE_DIR;
  const globalRoot = run(npm, ['root', '-g']).trim();
  return path.join(globalRoot, '@earendil-works', 'pi-coding-agent');
}

async function assertPiLoad(installDir) {
  const piPackageDir = resolvePiPackageDir();
  const piEntry = path.join(piPackageDir, 'dist', 'index.js');
  if (!fs.existsSync(piEntry)) fail(`Cannot find Pi package entry at ${piEntry}`);
  const { discoverAndLoadExtensions } = await import(pathToFileURL(piEntry).href);
  const installedPackageDir = path.join(installDir, 'node_modules', '@mkellerman', 'pi-delegate');
  const agentDir = path.join(tempRoot, 'agent');
  fs.mkdirSync(agentDir);
  const footerFixture = path.join(installDir, 'footer-consumer.ts');
  writeFileSync(footerFixture, `import { buildDelegateStateSnapshot, DELEGATE_STATE_SCHEMA_VERSION } from '@mkellerman/pi-delegate/footer';
export default function () {
  if (typeof buildDelegateStateSnapshot !== 'function' || DELEGATE_STATE_SCHEMA_VERSION !== 'delegate.state.v1') throw new Error('bad footer export');
}
`);
  const result = await discoverAndLoadExtensions([installedPackageDir, footerFixture], installDir, agentDir);
  if (result.errors.length) fail(`Pi failed to load packed extension source: ${JSON.stringify(result.errors)}`);
  if (result.extensions.length !== 2) fail(`Expected Pi to load two extensions, loaded ${result.extensions.length}`);
  const extension = result.extensions.find((candidate) => candidate.tools.has('delegate'));
  if (!extension) fail('Loaded extension did not register delegate tool');
  if (!extension.commands.has('delegate')) fail('Loaded extension did not register /delegate command');
}

try {
  const pkg = readJson(path.join(packageDir, 'package.json'));
  assertNoUndeclaredRuntimeImports(pkg);
  const packed = npmPack();
  assertManifest(pkg, packed.files);
  const installDir = installTarballWithoutNetwork(packed.tarball, pkg);
  await assertPiLoad(installDir);
  console.log(`pack smoke ok: ${path.basename(packed.tarball)} (${packed.files.size} files)`);
} finally {
  if (!keepTemp) rmSync(tempRoot, { recursive: true, force: true });
  else console.error(`kept temp dir: ${tempRoot}`);
}
