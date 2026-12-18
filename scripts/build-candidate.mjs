// Package a committed checkout without changing its working tree, refs or installer digests.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const product = 'dsh-taskbridge';
const digest = (bytes, algorithm = 'sha256', encoding = 'hex') =>
  createHash(algorithm).update(bytes).digest(encoding);
const json = path => JSON.parse(readFileSync(path, 'utf8'));

function run(command, args, cwd, capture = false) {
  return execFileSync(command, args, {
    cwd, windowsHide: true, stdio: ['ignore', capture ? 'pipe' : 'inherit', 'inherit'],
    encoding: 'utf8', maxBuffer: 16 * 1024 * 1024,
  })?.trim();
}

function npm(args, cwd, capture = false) {
  const cli = process.env.npm_execpath || join(dirname(process.execPath), 'node_modules/npm/bin/npm-cli.js');
  if (existsSync(cli) && basename(cli) === 'npm-cli.js') return run(process.execPath, [cli, ...args], cwd, capture);
  if (process.platform !== 'win32') return run('npm', args, cwd, capture);
  throw new Error('Run npm run pack:candidate with Node 24 and npm installed together.');
}

export function candidateName(version) {
  if (typeof version !== 'string' || !/^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)-(?:test|preview)\.?[1-9]\d*$/u.test(version)) {
    throw new Error('Expected a numbered local version such as 2.0.0-test4 or 2.0.0-preview.1');
  }
  return product + '-' + version + '.tgz';
}

export function archiveStamp(date) {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Shanghai', hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit',
  }).formatToParts(date);
  const p = Object.fromEntries(parts.map(({ type, value }) => [type, value]));
  return p.year + p.month + p.day + '-' + p.hour + p.minute + p.second;
}

function outsideRepository(repo, target) {
  // Resolve the nearest existing ancestor before creating a directory, including junctions.
  let parent = resolve(target);
  while (!existsSync(parent)) {
    if (parent === dirname(parent)) throw new Error('No usable parent for output');
    parent = dirname(parent);
  }
  const path = resolve(realpathSync(parent), relative(parent, resolve(target)));
  const rel = relative(repo, path);
  if (!isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep)) throw new Error('Output must be outside the source checkout');
  return path;
}

export function validatePack(info, version, bytes) {
  if (info?.name !== product || info.version !== version || info.filename !== candidateName(version)
    || info.size !== bytes.length || info.integrity !== 'sha512-' + digest(bytes, 'sha512', 'base64')) {
    throw new Error('npm pack identity, size or integrity mismatch');
  }
  const paths = new Set();
  for (const { path } of info.files) {
    if (paths.has(path) || path.includes('\\') || path.includes(':') || path.split('/').some(part => ['', '.', '..'].includes(part))
      || /(^|\/)(benchmarks?|general-benchmark|taskbridge-benchmark|runs|baselines|fixtures-upstream|bench\.mjs|RUNBOOK\.md)(\/|$)/iu.test(path)
      || /^(snapshots|node_modules|tests|scripts|handoffs)\/|\.tgz(?:\.sha256)?$/iu.test(path)) {
      throw new Error('Unexpected package entry ' + path);
    }
    paths.add(path);
  }
  if (paths.size !== info.entryCount) throw new Error('Invalid package entry count');
  for (const path of ['package.json', 'src/index.js', 'lib/client.js', 'bin/dsh-delegate-mcp.js']) {
    if (!paths.has(path)) throw new Error('Missing package entry ' + path);
  }
}

export function saveCandidate(root, metadata, bytes) {
  const { version, createdAt, sha256 } = metadata;
  const name = candidateName(version);
  if (sha256 !== digest(bytes)) throw new Error('Candidate digest changed before archival');
  const kind = version.includes('-preview') ? 'preview' : 'test';
  const directory = join(root, kind + '-' + version + '-' + archiveStamp(new Date(createdAt)));
  mkdirSync(root, { recursive: true });
  mkdirSync(directory); // Never reuse a snapshot, even on a same-second collision.
  try {
    writeFileSync(join(directory, name), bytes, { flag: 'wx' });
    if (digest(readFileSync(join(directory, name))) !== sha256) throw new Error('Archive copy mismatch');
    writeFileSync(join(directory, name + '.sha256'), sha256 + '  ' + name + '\n', { flag: 'wx' });
    writeFileSync(join(directory, 'build.json'), JSON.stringify(metadata, null, 2) + '\n', { flag: 'wx' });
    return join(directory, name);
  } catch (error) {
    // Only this invocation's newly created directory can enter this path.
    rmSync(directory, { recursive: true, force: true });
    throw error;
  }
}

export function buildCandidate({ repo = '.', ref = 'HEAD', version, out, verify, offline = false, full = false }) {
  const filename = candidateName(version);
  if (Boolean(out) === Boolean(verify)) throw new Error('Choose one of --out or --verify');
  const source = realpathSync(run('git', ['rev-parse', '--show-toplevel'], repo, true));
  const sourceCommit = run('git', ['rev-parse', '--verify', '--end-of-options', ref + '^{commit}'], source, true);
  const destination = out ? outsideRepository(source, out) : null;
  const expected = verify ? digest(readFileSync(verify)) : null;
  const temp = mkdtempSync(join(outsideRepository(source, tmpdir()), 'taskbridge-pack-'));
  try {
    const staging = join(temp, 'source');
    mkdirSync(staging);
    const archive = join(temp, 'source.tar');
    run('git', ['archive', '--format=tar', '--output=' + archive, sourceCommit], source);
    run('tar', ['-xf', archive, '-C', staging], temp);
    const manifest = json(join(staging, 'package.json'));
    if (manifest.name !== product) throw new Error('Expected the TaskBridge source repository');
    const install = ['ci', '--ignore-scripts', '--no-audit', '--no-fund', offline ? '--offline' : '--prefer-offline'];
    npm(install, staging);
    npm(['run', 'check:client'], staging);
    npm(['run', 'check:integrations'], staging);
    if (full) npm(['test'], staging);
    else if (out) run(process.execPath, ['--test', 'tests/package.test.js'], staging);
    npm(['version', version, '--no-git-tag-version', '--ignore-scripts', '--no-audit', '--no-fund'], staging);
    npm(['run', 'build:integrations'], staging);
    npm(['run', 'check:integrations'], staging);
    const [info] = JSON.parse(npm(['pack', '--ignore-scripts', '--json'], staging, true));
    const bytes = readFileSync(join(staging, filename));
    validatePack(info, version, bytes);
    const sha256 = digest(bytes);
    if (expected && expected !== sha256) throw new Error('Rebuild differs from the selected package. Got ' + sha256);
    const metadata = {
      name: product, version, sourceCommit, baseVersion: manifest.version,
      createdAt: new Date().toISOString(), node: process.version, npm: npm(['--version'], staging, true),
      entryCount: info.entryCount, size: bytes.length, unpackedSize: info.unpackedSize, sha256,
      checks: full ? 'full' : out ? 'package' : 'rebuild',
    };
    const file = destination ? saveCandidate(destination, metadata, bytes) : resolve(verify);
    return { ...metadata, file };
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { values } = parseArgs({ options: {
    version: { type: 'string' }, ref: { type: 'string' }, repo: { type: 'string' },
    out: { type: 'string' }, verify: { type: 'string' }, offline: { type: 'boolean' }, full: { type: 'boolean' },
  } });
  try {
    console.log(JSON.stringify(buildCandidate(values), null, 2));
  } catch (error) {
    console.error('Candidate build failed — ' + error.message);
    process.exitCode = 1;
  }
}
