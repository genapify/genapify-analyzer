// Stages what the Mac app carries beside its executable: the Python runtime and kernel that
// run Python cells, the assistant's program, and a Node to run it on.
//
// `pnpm app:build` runs this through `beforeBundleCommand`, and `src-tauri/tauri.conf.json`
// lists the result under `bundle.macOS.files`. The folder is generated, ignored by git and
// about 700 MB, so it is only rebuilt when something that goes into it has changed.
//
// The Python is uv's managed CPython, which runs from wherever it is put, with the packages
// of sidecar/requirements.txt installed into it. It is not a virtual environment: a venv's
// paths would point back at the machine that built it.

import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const out = path.join(root, 'sidecar', '.bundle');
const kernel = path.join(root, 'sidecar', 'analyzer_kernel');
const requirements = path.join(root, 'sidecar', 'requirements.txt');
const agentProgram = path.join(root, 'agent', 'dist', 'agent.js');
const pythonOut = path.join(out, 'python');
const python = path.join(pythonOut, 'bin', 'python3.12');
const node = path.join(out, 'node');
const stampFile = path.join(out, 'stamp.json');

function run(command, args, options = {}) {
  const result = spawnSync(command, args, { stdio: 'inherit', cwd: root, ...options });
  if (result.error) throw new Error(`cannot run ${command}: ${result.error.message}`);
  if (result.status !== 0) throw new Error(`${command} exited with code ${result.status}`);
  return result;
}

// The prefix of uv's managed CPython 3.12, fetched first when this machine has none.
function managedPython() {
  const find = () => spawnSync('uv', ['python', 'find', '--managed-python', '3.12'], { encoding: 'utf8' });
  let found = find();
  if (found.error) throw new Error('uv is needed to stage the Python runtime: https://docs.astral.sh/uv/');
  if (found.status !== 0) {
    run('uv', ['python', 'install', '3.12']);
    found = find();
  }
  if (found.status !== 0) throw new Error('uv did not provide a managed CPython 3.12');
  // The real path: the name uv prints can be a link to the installation, and a link would be
  // copied as a link.
  const bin = fs.realpathSync(found.stdout.trim());
  if (path.basename(bin) !== 'python3.12') throw new Error(`uv found ${bin}, which is not CPython 3.12`);
  return path.dirname(path.dirname(bin));
}

// The bytes of a folder, not following links.
function size(dir) {
  let total = 0;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const entryPath = path.join(dir, entry.name);
    total += entry.isDirectory() ? size(entryPath) : fs.lstatSync(entryPath).size;
  }
  return total;
}

// Leaves out what only a Python with a window, a package manager or a compiler would need.
function trim() {
  const lib = path.join(pythonOut, 'lib');
  const drop = [
    'include',
    'lib/pkgconfig',
    'share',
    'lib/python3.12/tkinter',
    'lib/python3.12/idlelib',
    'lib/python3.12/turtledemo',
    'lib/python3.12/lib2to3',
    'lib/python3.12/ensurepip',
    'lib/python3.12/site-packages/pandas/tests',
    'lib/python3.12/site-packages/pyarrow/tests',
    'lib/python3.12/site-packages/pyarrow/include',
    'lib/python3.12/site-packages/matplotlib/tests',
  ];
  for (const entry of drop) fs.rmSync(path.join(pythonOut, entry), { recursive: true, force: true });
  for (const name of fs.readdirSync(path.join(pythonOut, 'bin'))) {
    if (name !== 'python3.12') fs.rmSync(path.join(pythonOut, 'bin', name), { recursive: true, force: true });
  }
  for (const name of fs.readdirSync(lib)) {
    if (/^(itcl|thread|tcl|tk|libtcl)/.test(name)) fs.rmSync(path.join(lib, name), { recursive: true, force: true });
  }
}

// Compiles the bytecode the app imports. It is written in the form that Python trusts without
// comparing the source's timestamp, because the copy that reaches the app has new timestamps,
// and the app itself must not write next to its code.
function compile() {
  const env = { ...process.env };
  delete env.PYTHONDONTWRITEBYTECODE;
  const args = ['-m', 'compileall', '-q', '-j', '0', '-f', '--invalidation-mode', 'unchecked-hash', path.join(pythonOut, 'lib', 'python3.12'), kernelOut];
  const result = spawnSync(python, args, { encoding: 'utf8', env });
  if (result.status !== 0) {
    const lines = result.stderr.trim().split('\n').slice(0, 10).join('\n');
    console.warn(`Some of the staged Python did not compile. It is compiled again each time it is imported.\n${lines}`);
  }
}

// The first link in a folder, if it has one. The app must not carry links: one that points out
// of the bundle breaks its signature.
function findLink(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const entryPath = path.join(dir, entry.name);
    if (entry.isSymbolicLink()) return entryPath;
    if (entry.isDirectory()) {
      const found = findLink(entryPath);
      if (found) return found;
    }
  }
  return null;
}

// The staged runtime has to work from where it is, with nothing else of this machine's Python.
function check() {
  const env = { ...process.env, PYTHONPATH: path.join(out, 'sidecar'), PYTHONDONTWRITEBYTECODE: '1', PYTHONNOUSERSITE: '1' };
  delete env.PYTHONHOME;
  delete env.VIRTUAL_ENV;
  const program = 'import sys, IPython, pyarrow, polars, pandas, altair, plotly, matplotlib, analyzer_kernel; print(f"Python {sys.version.split()[0]} in {sys.prefix}")';
  const result = spawnSync(python, ['-c', program], { encoding: 'utf8', env });
  if (result.status !== 0) throw new Error(`the staged Python does not work:\n${result.stderr}`);
  console.log(result.stdout.trim());
}

if (process.platform !== 'darwin') {
  console.log('Only the Mac app carries the Python runtime and the assistant: nothing to stage.');
  process.exit(0);
}

if (!fs.existsSync(agentProgram)) {
  console.log('Building the assistant…');
  run('pnpm', ['--filter', 'analyzer-agent', 'build']);
}

const base = managedPython();
const hash = createHash('sha256');
hash.update(fs.readFileSync(fileURLToPath(import.meta.url)));
const sources = [requirements, agentProgram, ...fs.readdirSync(kernel).filter((name) => name.endsWith('.py')).sort().map((name) => path.join(kernel, name))];
for (const file of sources) hash.update(fs.readFileSync(file));
const stamp = `${hash.digest('hex')} ${base} ${process.version} ${process.execPath}`;

const staged = [python, node, path.join(out, 'agent', 'dist', 'agent.js'), path.join(out, 'sidecar', 'analyzer_kernel', 'kernel.py')];
if (fs.existsSync(stampFile) && fs.readFileSync(stampFile, 'utf8') === stamp && staged.every((file) => fs.existsSync(file))) {
  console.log(`sidecar/.bundle is up to date (${Math.round(size(out) / 1e6)} MB)`);
  process.exit(0);
}

console.log('Staging the Python runtime, the kernel, the assistant and Node in sidecar/.bundle…');
fs.rmSync(out, { recursive: true, force: true });
fs.mkdirSync(out, { recursive: true });

const kernelOut = path.join(out, 'sidecar', 'analyzer_kernel');
fs.mkdirSync(kernelOut, { recursive: true });
for (const name of fs.readdirSync(kernel).filter((name) => name.endsWith('.py'))) {
  fs.copyFileSync(path.join(kernel, name), path.join(kernelOut, name));
}

fs.mkdirSync(path.join(out, 'agent', 'dist'), { recursive: true });
fs.copyFileSync(agentProgram, path.join(out, 'agent', 'dist', 'agent.js'));

fs.copyFileSync(process.execPath, node);
fs.chmodSync(node, 0o755);

fs.cpSync(base, pythonOut, { recursive: true });
// The copy is not uv's installation any more, and uv installs into nothing that says it is.
fs.rmSync(path.join(pythonOut, 'lib', 'python3.12', 'EXTERNALLY-MANAGED'), { force: true });
run('uv', ['pip', 'install', '--python', python, '--system', '-r', requirements]);
trim();
compile();
check();
const link = findLink(out);
if (link) throw new Error(`the staged files must not contain links, but ${path.relative(root, link)} is one`);

fs.writeFileSync(stampFile, stamp);
console.log(`Staged sidecar/.bundle (${Math.round(size(out) / 1e6)} MB)`);
