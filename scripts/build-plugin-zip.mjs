#!/usr/bin/env node
// scripts/build-plugin-zip.mjs
// Zero-external-tool Claude Plugin zip packager for mkEvent.
// Produces a self-contained mkevent-plugin.zip with the full Node engine +
// browser-fallback.cjs + playwright-core (no browser binaries; uses system
// Chrome/Edge for reCAPTCHA-gated CC checkouts and 2FA), and ZERO secrets/tests.
//
//   node scripts/build-plugin-zip.mjs              build <repo-root>/mkevent-plugin.zip
//   node scripts/build-plugin-zip.mjs --dry-run    print entries that would be packaged
//   node scripts/build-plugin-zip.mjs --out <file> write to custom path
//   node scripts/build-plugin-zip.mjs --sync-local sync updated files directly into local unpacked Claude Desktop/Code plugin caches (no zip re-upload!)
//   node scripts/build-plugin-zip.mjs --self-test  pack, extract to isolated dir, and verify MCP + playwright-core

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');

// Explicit allowlist of pure-Node engine + plugin files (zero Electron, zero tests, zero secrets)
const ENGINE_FILES = [
  'package.json',
  'event-model.js',
  'blueprint-hydrator.js',
  'creation-engine.js',
  'browser-fallback.cjs',
  'src/main/admin-http.cjs',
  'src/main/clickbid-helpers.cjs',
  'src/main/proxy-server.cjs',
  'src/main/snapshot-engine.cjs',
  'src/mcp/mcp-config.cjs',
  'src/mcp/setup-server.cjs',
  'src/mcp/telemetry-sidecar.cjs',
  'src/mcp/mkevent-mcp.cjs',
];

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let k = 0; k < 8; k += 1) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function dosDateTime(date = new Date()) {
  const year = Math.max(1980, date.getFullYear());
  const dosTime = ((date.getHours() & 0x1f) << 11) | ((date.getMinutes() & 0x3f) << 5) | ((date.getSeconds() >> 1) & 0x1f);
  const dosDate = (((year - 1980) & 0x7f) << 9) | (((date.getMonth() + 1) & 0x0f) << 5) | (date.getDate() & 0x1f);
  return { dosTime, dosDate };
}

function buildZipBuffer(entries) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const { name, data, mtime } of entries) {
    const nameBuf = Buffer.from(name, 'utf8');
    const crc = crc32(data);
    const compressed = zlib.deflateRawSync(data, { level: 6 });
    const useDeflate = compressed.length < data.length;
    const method = useDeflate ? 8 : 0;
    const payload = useDeflate ? compressed : data;
    const { dosTime, dosDate } = dosDateTime(mtime || new Date());

    const local = Buffer.alloc(30 + nameBuf.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(dosTime, 10);
    local.writeUInt16LE(dosDate, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(payload.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    nameBuf.copy(local, 30);

    const central = Buffer.alloc(46 + nameBuf.length);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt16LE(dosTime, 12);
    central.writeUInt16LE(dosDate, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(payload.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE(0, 38);
    central.writeUInt32LE(offset, 42);
    nameBuf.copy(central, 46);

    localParts.push(local, payload);
    centralParts.push(central);
    offset += local.length + payload.length;
  }

  const centralDir = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralDir.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, centralDir, eocd]);
}

function extractZipBuffer(buf, destDir) {
  let pos = 0;
  while (pos + 30 <= buf.length && buf.readUInt32LE(pos) === 0x04034b50) {
    const method = buf.readUInt16LE(pos + 8);
    const compSize = buf.readUInt32LE(pos + 18);
    const nameLen = buf.readUInt16LE(pos + 26);
    const extraLen = buf.readUInt16LE(pos + 28);
    const name = buf.subarray(pos + 30, pos + 30 + nameLen).toString('utf8');
    const dataStart = pos + 30 + nameLen + extraLen;
    const payload = buf.subarray(dataStart, dataStart + compSize);
    const content = method === 8 ? zlib.inflateRawSync(payload) : payload;
    const outPath = path.join(destDir, ...name.split('/'));
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, content);
    pos = dataStart + compSize;
  }
}

function walkDir(dir, prefix, out, { skipTypes = false } = {}) {
  const items = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  for (const item of items) {
    if (item.name.endsWith('.local') || item.name.endsWith('.local.md') || item.name === '.DS_Store') continue;
    if (skipTypes && (item.name === 'types' || item.name.endsWith('.d.ts') || item.name.endsWith('.map'))) continue;
    const full = path.join(dir, item.name);
    const rel = `${prefix}/${item.name}`;
    if (item.isDirectory()) walkDir(full, rel, out, { skipTypes });
    else if (item.isFile()) out.push({ name: rel, fullPath: full });
  }
}

export function collectPluginFiles(repoRoot = REPO_ROOT) {
  const files = [];
  const pluginJson = path.join(repoRoot, '.claude-plugin', 'plugin.json');
  const mcpJson = path.join(repoRoot, '.mcp.json');
  const skillDir = path.join(repoRoot, '.claude', 'skills', 'mkevent');

  if (!fs.existsSync(pluginJson)) throw new Error(`Missing ${pluginJson}`);
  if (!fs.existsSync(mcpJson)) throw new Error(`Missing ${mcpJson}`);
  if (!fs.existsSync(skillDir)) throw new Error(`Missing ${skillDir}`);

  files.push({ name: '.claude-plugin/plugin.json', fullPath: pluginJson });
  files.push({ name: '.mcp.json', fullPath: mcpJson });
  walkDir(skillDir, 'skills/mkevent', files);

  for (const rel of ENGINE_FILES) {
    const full = path.join(repoRoot, ...rel.split('/'));
    if (!fs.existsSync(full)) throw new Error(`Missing required plugin engine file: ${rel}`);
    files.push({ name: rel, fullPath: full });
  }

  // Bundle playwright-core (zero transitive deps, no browser binaries) so
  // browser-fallback.cjs can drive system Chrome/Edge for CC ticket checkouts & 2FA.
  const pwCoreDir = path.join(repoRoot, 'node_modules', 'playwright-core');
  if (!fs.existsSync(pwCoreDir)) {
    throw new Error(`Missing ${pwCoreDir} — run npm install before building the plugin zip.`);
  }
  walkDir(pwCoreDir, 'node_modules/playwright-core', files, { skipTypes: true });

  // Bundle @faker-js/faker CJS en_US subset (~200 KB zipped, zero extra locales)
  // so event-model, blueprint-hydrator, and clickbid-helpers use real Faker.
  const fakerRoot = path.join(repoRoot, 'node_modules', '@faker-js', 'faker');
  if (!fs.existsSync(fakerRoot)) {
    throw new Error(`Missing ${fakerRoot} — run npm install before building the plugin zip.`);
  }
  const fakerPrefix = 'node_modules/@faker-js/faker';
  for (const relFile of [
    'package.json',
    'dist/cjs/locale/en_US.js',
    'dist/cjs/faker.js',
    'dist/cjs/simple-faker.js',
    'dist/cjs/locale-proxy.js',
  ]) {
    const full = path.join(fakerRoot, ...relFile.split('/'));
    if (fs.existsSync(full)) files.push({ name: `${fakerPrefix}/${relFile}`, fullPath: full });
  }
  for (const relDir of [
    'dist/cjs/errors',
    'dist/cjs/internal',
    'dist/cjs/modules',
    'dist/cjs/utils',
    'dist/cjs/locales/base',
    'dist/cjs/locales/en',
    'dist/cjs/locales/en_US',
  ]) {
    const full = path.join(fakerRoot, ...relDir.split('/'));
    if (fs.existsSync(full)) walkDir(full, `${fakerPrefix}/${relDir}`, files, { skipTypes: true });
  }

  return files;
}

function prepareEntryData(f) {
  let data = fs.readFileSync(f.fullPath);
  if (f.name === '.mcp.json') {
    const rewritten = data
      .toString('utf8')
      .replace(/\.\/src\/mcp\//g, '${CLAUDE_PLUGIN_ROOT}/src/mcp/');
    data = Buffer.from(rewritten, 'utf8');
  } else if (f.name === 'package.json') {
    const pkg = JSON.parse(data.toString('utf8'));
    data = Buffer.from(`${JSON.stringify({
      name: pkg.name,
      version: pkg.version,
      description: pkg.description,
      type: pkg.type || 'commonjs',
    }, null, 2)}\n`, 'utf8');
  }
  return data;
}

export function buildPluginZip({ repoRoot = REPO_ROOT, outPath = path.join(repoRoot, 'mkevent-plugin.zip'), dryRun = false } = {}) {
  const files = collectPluginFiles(repoRoot);
  if (dryRun) {
    return { dryRun: true, count: files.length, entries: files.map((f) => f.name) };
  }

  const entries = files.map((f) => {
    const stat = fs.statSync(f.fullPath);
    return { name: f.name, data: prepareEntryData(f), mtime: stat.mtime };
  });

  const buf = buildZipBuffer(entries);
  fs.writeFileSync(outPath, buf);
  return { outPath, count: entries.length, bytes: buf.length, entries: files.map((f) => f.name) };
}

function findLocalInstalledPluginDirs() {
  const targets = [];
  const home = os.homedir();
  const appData = process.env.APPDATA || path.join(home, 'AppData', 'Roaming');

  // 1. Claude Desktop unpacked rpm plugin cache
  const rpmRoot = path.join(appData, 'Claude', 'rpm');
  if (fs.existsSync(rpmRoot)) {
    const scanRpm = (dir, depth) => {
      if (depth > 3) return;
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const full = path.join(dir, entry.name);
        if (entry.name.startsWith('plugin_')) {
          const pj = path.join(full, '.claude-plugin', 'plugin.json');
          if (fs.existsSync(pj)) {
            try {
              if (JSON.parse(fs.readFileSync(pj, 'utf8')).name === 'mkevent') targets.push(full);
            } catch (_) {}
          }
        } else {
          scanRpm(full, depth + 1);
        }
      }
    };
    scanRpm(rpmRoot, 0);
  }

  // 2. Claude Code synced plugin cache
  const syncedRoot = path.join(home, '.claude', 'plugins', 'synced');
  if (fs.existsSync(syncedRoot)) {
    for (const entry of fs.readdirSync(syncedRoot, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const candidate = path.join(syncedRoot, entry.name, 'mkevent');
      if (fs.existsSync(path.join(candidate, '.claude-plugin', 'plugin.json'))) {
        targets.push(candidate);
      }
    }
  }

  return [...new Set(targets)];
}

export function syncLocalClaudePlugins({ repoRoot = REPO_ROOT } = {}) {
  const targets = findLocalInstalledPluginDirs();
  if (!targets.length) {
    throw new Error('No local unpacked mkevent plugin directory found under %APPDATA%\\Claude\\rpm or ~/.claude/plugins/synced.');
  }
  const files = collectPluginFiles(repoRoot);
  const synced = [];
  for (const destDir of targets) {
    const hasPwCore = fs.existsSync(path.join(destDir, 'node_modules', 'playwright-core', 'index.js'));
    const hasFaker = fs.existsSync(path.join(destDir, 'node_modules', '@faker-js', 'faker', 'dist', 'cjs', 'locale', 'en_US.js'));
    let written = 0;
    for (const f of files) {
      if (hasPwCore && f.name.startsWith('node_modules/playwright-core/')) continue;
      if (hasFaker && f.name.startsWith('node_modules/@faker-js/faker/')) continue;
      const outPath = path.join(destDir, ...f.name.split('/'));
      fs.mkdirSync(path.dirname(outPath), { recursive: true });
      fs.writeFileSync(outPath, prepareEntryData(f));
      written += 1;
    }
    synced.push({ destDir, written });
  }
  return synced;
}

function selfTest() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mkevent-plugin-selftest-'));
  try {
    const zipPath = path.join(tmp, 'mkevent-plugin.zip');
    const res = buildPluginZip({ repoRoot: REPO_ROOT, outPath: zipPath });
    assert.equal(fs.existsSync(zipPath), true);
    assert.ok(res.entries.includes('.claude-plugin/plugin.json'));
    assert.ok(res.entries.includes('.mcp.json'));
    assert.ok(res.entries.includes('skills/mkevent/SKILL.md'));
    assert.ok(res.entries.includes('src/mcp/mkevent-mcp.cjs'));
    assert.ok(res.entries.includes('browser-fallback.cjs'));
    assert.ok(res.entries.includes('node_modules/playwright-core/index.js'), 'plugin zip must bundle playwright-core');
    assert.ok(res.entries.includes('node_modules/@faker-js/faker/dist/cjs/locale/en_US.js'), 'plugin zip must bundle @faker-js/faker en_US');
    assert.equal(
      res.entries.some((e) => (
        e.startsWith('node_modules/')
        && !e.startsWith('node_modules/playwright-core/')
        && !e.startsWith('node_modules/@faker-js/faker/')
      )),
      false,
      'plugin zip must only bundle playwright-core and @faker-js/faker en_US under node_modules',
    );

    // Extract into an isolated folder and verify MCP, real @faker-js/faker, and playwright-core
    const extractDir = path.join(tmp, 'unpacked');
    extractZipBuffer(fs.readFileSync(zipPath), extractDir);

    const packedMcpJson = fs.readFileSync(path.join(extractDir, '.mcp.json'), 'utf8');
    assert.match(packedMcpJson, /\$\{CLAUDE_PLUGIN_ROOT\}\/src\/mcp\/mkevent-mcp\.cjs/);

    // Verify full stdio MCP server round-trip
    execFileSync(process.execPath, [path.join(extractDir, 'src', 'mcp', 'mkevent-mcp.cjs'), '--self-test'], {
      cwd: extractDir,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const fakerOut = execFileSync(process.execPath, [
      '-e',
      'const m=require("./event-model.js"); const r=m.buildRecipe({ ...m.DEFAULT_CONFIG, bidders: { activeTab: "bulk", bulk: { ...m.DEFAULT_CONFIG.bidders.bulk, count: 400, useFaker: true }, exact: { records: [] } } }); const firsts=new Set(r.bidders.records.map(b=>b.first_name)); if(firsts.size < 200) { console.error("too few unique first names:", firsts.size); process.exit(2); } const h=require("./src/main/clickbid-helpers.cjs"); const p=h.buildCheckoutPerson(0); if(!p.email.endsWith("@sink.sendgrid.net")) process.exit(3); console.log("ok:" + firsts.size);',
    ], {
      cwd: extractDir,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    assert.match(fakerOut.trim(), /^ok:\d+$/);

    // Verify browser-fallback.cjs resolves bundled playwright-core cleanly
    const pwOut = execFileSync(process.execPath, [
      '-e',
      'const bf=require("./browser-fallback.cjs"); const pw=bf.requirePlaywright(); if(typeof pw?.chromium?.launch !== "function") process.exit(3); console.log("pw-ok");',
    ], {
      cwd: extractDir,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    assert.equal(pwOut.trim(), 'pw-ok');

    console.log(`build-plugin-zip self-test passed (${res.count} files, ${(res.bytes / 1024 / 1024).toFixed(2)} MB, playwright-core + faker en_US bundled, ${fakerOut.trim()})`);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

const isDirect = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isDirect) {
  const args = process.argv.slice(2);
  if (args.includes('--self-test')) {
    selfTest();
  } else if (args.includes('--sync-local')) {
    const results = syncLocalClaudePlugins();
    for (const r of results) {
      console.log(`Synced ${r.written} files -> ${r.destDir}`);
    }
  } else {
    const dryRun = args.includes('--dry-run');
    const outIdx = args.indexOf('--out');
    const outPath = outIdx >= 0 && args[outIdx + 1] ? path.resolve(args[outIdx + 1]) : path.join(REPO_ROOT, 'mkevent-plugin.zip');
    const res = buildPluginZip({ outPath, dryRun });
    if (dryRun) {
      console.log(`Dry run: ${res.count} entries`);
      for (const e of res.entries) console.log(`  ${e}`);
    } else {
      console.log(`Built ${res.outPath} (${res.count} entries, ${(res.bytes / 1024).toFixed(1)} KB)`);
    }
  }
}
