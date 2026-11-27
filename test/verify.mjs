#!/usr/bin/env node
/**
 * Portable end-to-end stdio MCP verification for `server.mjs` against a live
 * Everything HTTP server (`EVERYTHING_HTTP_URL`, default `http://127.0.0.1:18000`).
 *
 * Creates an isolated temporary fixture tree under `os.tmpdir()`, waits up to
 * 6 seconds for Everything to index it, executes all 10 test suites, and always
 * cleans up the temporary directory afterwards.
 */

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const SERVER_PATH = join(__dirname, '..', 'server.mjs');
const NODE_EXE = process.execPath;
const HTTP_URL = (process.env.EVERYTHING_HTTP_URL || 'http://127.0.0.1:18000').trim();

class McpTestClient {
  constructor(extraEnv = {}) {
    this.child = spawn(NODE_EXE, [SERVER_PATH], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, ...extraEnv },
      windowsHide: true,
    });
    this.nextId = 1;
    this.pending = new Map();
    this.stderr = '';

    this.child.stderr.on('data', (chunk) => {
      this.stderr += chunk.toString('utf8');
    });

    this.rl = readline.createInterface({ input: this.child.stdout, crlfDelay: Infinity });
    this.rl.on('line', (line) => {
      if (!line.trim()) return;
      const msg = JSON.parse(line);
      if (Object.prototype.hasOwnProperty.call(msg, 'id') && this.pending.has(msg.id)) {
        const { resolve } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        resolve(msg);
      }
    });
  }

  request(method, params) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Timeout waiting for ${method} (id=${id}). stderr=${this.stderr}`));
      }, 10_000);
      this.pending.set(id, {
        resolve: (msg) => {
          clearTimeout(timer);
          resolve(msg);
        },
      });
      this.child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });
  }

  notify(method, params) {
    this.child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`);
  }

  async callTool(args) {
    const res = await this.request('tools/call', { name: 'find_files', arguments: args });
    assert.ok(res.result, `Expected result, got: ${JSON.stringify(res)}`);
    const text = res.result.content?.[0]?.text ?? '';
    return { isError: res.result.isError === true, text };
  }

  async close() {
    this.child.stdin.end();
    await new Promise((resolve) => this.child.once('close', resolve));
    this.rl.close();
  }
}

async function createFixtureTree() {
  const root = await mkdtemp(join(tmpdir(), 'mcp-everything-verify-'));
  const files = [
    'src/es-client.ts',
    'src/candidates.ts',
    'src/ignored.meta',
    'test/es-client.test.js',
    'test/candidates.test.js',
    'assets/logo.png',
    'node_modules/pkg/package.json',
    '.git/HEAD',
    'README.md',
    'package.json',
    '全局配置测试.txt',
  ];
  for (const rel of files) {
    const full = join(root, rel);
    await mkdir(dirname(full), { recursive: true });
    await writeFile(full, `fixture:${rel}\n`, 'utf8');
  }
  return root;
}

async function waitForIndex(client, fixtureRoot) {
  const deadline = Date.now() + 6_000;
  let lastText = '';
  while (Date.now() < deadline) {
    const probe = await client.callTool({ path: fixtureRoot, limit: 50 });
    if (probe.isError) {
      throw new Error(`Everything HTTP preflight failed: ${probe.text}`);
    }
    lastText = probe.text;
    if (
      probe.text.includes('全局配置测试.txt') &&
      probe.text.includes(`${fixtureRoot}\\src\\es-client.ts`) &&
      probe.text.includes(`${fixtureRoot}\\test\\candidates.test.js`)
    ) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  throw new Error(
    `Timed out waiting for Everything to index temp fixture under ${fixtureRoot}. ` +
      `Ensure %TEMP% is included in Everything's index. Last response:\n${lastText}`,
  );
}

async function run() {
  const fixtureRoot = await createFixtureTree();
  const client = new McpTestClient({ EVERYTHING_HTTP_URL: HTTP_URL });
  try {
    // 1. Handshake & discovery
    const init = await client.request('initialize', {
      protocolVersion: '2025-03-26',
      capabilities: {},
      clientInfo: { name: 'verify', version: '1.0.0' },
    });
    assert.equal(init.result.protocolVersion, '2025-03-26');
    assert.equal(init.result.serverInfo.name, 'everything-search');

    client.notify('notifications/initialized', {});

    const ping = await client.request('ping', {});
    assert.deepEqual(ping.result, {});

    const listed = await client.request('tools/list', {});
    assert.equal(listed.result.tools.length, 1);
    assert.equal(listed.result.tools[0].name, 'find_files');
    console.log('[PASS] 1. MCP handshake, ping, and tools/list');

    await waitForIndex(client, fixtureRoot);

    // 2. Basic scoped search
    const basic = await client.callTool({ query: 'es-client', path: fixtureRoot });
    assert.equal(basic.isError, false, basic.text);
    assert.ok(basic.text.includes(`${fixtureRoot}\\src\\es-client.ts`), basic.text);
    assert.ok(basic.text.includes(`${fixtureRoot}\\test\\es-client.test.js`), basic.text);
    console.log('[PASS] 2. Basic scoped search');

    // 3. excludeDirs + foldersOnly
    const dirs = await client.callTool({
      path: fixtureRoot,
      foldersOnly: true,
      excludeDirs: ['node_modules', '.git'],
    });
    assert.equal(dirs.isError, false, dirs.text);
    for (const folder of ['assets\\', 'src\\', 'test\\']) {
      assert.ok(dirs.text.includes(`${fixtureRoot}\\${folder}`), `Missing folder ${folder} in:\n${dirs.text}`);
    }
    assert.ok(!dirs.text.includes('node_modules'), 'node_modules should be excluded');
    assert.ok(!dirs.text.includes('.git'), '.git should be excluded');
    console.log('[PASS] 3. excludeDirs + foldersOnly');

    // 4. excludeDirs non-collision + excludeFiles
    const nonCollide = await client.callTool({
      path: fixtureRoot,
      excludeDirs: ['node_modules', '.git', 'es'],
      limit: 200,
    });
    assert.equal(nonCollide.isError, false, nonCollide.text);
    assert.ok(nonCollide.text.includes(`${fixtureRoot}\\assets\\`), nonCollide.text);
    assert.ok(nonCollide.text.includes(`${fixtureRoot}\\test\\`), nonCollide.text);
    assert.ok(nonCollide.text.includes(`${fixtureRoot}\\src\\es-client.ts`), nonCollide.text);

    const exclSrc = await client.callTool({
      path: fixtureRoot,
      query: 'candidates',
      excludeDirs: ['node_modules', '.git', 'src'],
    });
    assert.equal(exclSrc.isError, false, exclSrc.text);
    assert.ok(!exclSrc.text.includes('\\src\\'), `src should be excluded:\n${exclSrc.text}`);
    assert.ok(exclSrc.text.includes(`${fixtureRoot}\\test\\candidates.test.js`), exclSrc.text);

    const exclFiles = await client.callTool({
      path: fixtureRoot,
      excludeDirs: ['node_modules', '.git'],
      excludeFiles: ['*.meta', '*.md'],
      filesOnly: true,
      limit: 200,
    });
    assert.equal(exclFiles.isError, false, exclFiles.text);
    assert.ok(!exclFiles.text.includes('ignored.meta'), `ignored.meta should be excluded:\n${exclFiles.text}`);
    assert.ok(!exclFiles.text.includes('README.md'), `README.md should be excluded:\n${exclFiles.text}`);
    assert.ok(exclFiles.text.includes(`${fixtureRoot}\\package.json`), exclFiles.text);
    console.log('[PASS] 4. excludeDirs non-collision and excludeFiles');

    // 5. Relative path fragment
    const relFrag = await client.callTool({
      query: 'src/es-client',
      path: fixtureRoot,
    });
    assert.equal(relFrag.isError, false, relFrag.text);
    assert.ok(relFrag.text.includes(`${fixtureRoot}\\src\\es-client.ts`), relFrag.text);
    assert.ok(!relFrag.text.includes('es-client.test.js'), relFrag.text);
    console.log('[PASS] 5. Relative path fragment query');

    // 6. Regex + caseSensitive + path scoping
    const rxMatch = await client.callTool({
      query: '^es-client\\.ts$',
      regex: true,
      caseSensitive: true,
      path: fixtureRoot,
      excludeDirs: ['node_modules', '.git'],
    });
    assert.equal(rxMatch.isError, false, rxMatch.text);
    assert.match(rxMatch.text, /1 match\(es\)/);
    assert.ok(rxMatch.text.includes(`${fixtureRoot}\\src\\es-client.ts`), rxMatch.text);

    const rxCaseMiss = await client.callTool({
      query: '^ES-client\\.ts$',
      regex: true,
      caseSensitive: true,
      path: fixtureRoot,
    });
    assert.equal(rxCaseMiss.isError, false, rxCaseMiss.text);
    assert.match(rxCaseMiss.text, /^No matches under/);
    console.log('[PASS] 6. Regex + caseSensitive + path scoping');

    // 7. Fuzzy subsequence fallback
    const fuzzy = await client.callTool({
      query: 'esclt',
      path: fixtureRoot,
      excludeDirs: ['node_modules', '.git'],
    });
    assert.equal(fuzzy.isError, false, fuzzy.text);
    assert.match(fuzzy.text, /fuzzy subsequence match/);
    assert.ok(fuzzy.text.includes(`${fixtureRoot}\\src\\es-client.ts`), fuzzy.text);
    console.log('[PASS] 7. Fuzzy subsequence fallback');

    // 8. Pagination
    const page1 = await client.callTool({
      path: fixtureRoot,
      excludeDirs: ['node_modules', '.git'],
      filesOnly: true,
      limit: 2,
      offset: 0,
    });
    const page2 = await client.callTool({
      path: fixtureRoot,
      excludeDirs: ['node_modules', '.git'],
      filesOnly: true,
      limit: 2,
      offset: 2,
    });
    assert.equal(page1.isError, false, page1.text);
    assert.equal(page2.isError, false, page2.text);
    assert.match(page1.text, /offset: 2/);
    const page1Lines = page1.text.split('\n').filter((l) => l.startsWith(fixtureRoot));
    const page2Lines = page2.text.split('\n').filter((l) => l.startsWith(fixtureRoot));
    assert.equal(page1Lines.length, 2);
    assert.equal(page2Lines.length, 2);
    for (const line of page1Lines) {
      assert.ok(!page2Lines.includes(line), `Overlap between pages: ${line}`);
    }
    console.log('[PASS] 8. Pagination (offset + limit)');

    // 9. CJK UTF-8 filename query
    const cjk = await client.callTool({
      query: '全局配置',
      path: fixtureRoot,
    });
    assert.equal(cjk.isError, false, cjk.text);
    assert.ok(cjk.text.includes(`${fixtureRoot}\\全局配置测试.txt`), `Expected UTF-8 CJK match, got:\n${cjk.text}`);
    console.log('[PASS] 9. CJK UTF-8 filename query');

    // 10a. Validation errors
    const emptyErr = await client.callTool({});
    assert.equal(emptyErr.isError, true);
    const conflictErr = await client.callTool({ path: fixtureRoot, filesOnly: true, foldersOnly: true });
    assert.equal(conflictErr.isError, true);
    const badExclErr = await client.callTool({ path: fixtureRoot, excludeDirs: ['a\\b'] });
    assert.equal(badExclErr.isError, true);
    console.log('[PASS] 10a. Input validation error handling');
  } finally {
    await client.close();
    await rm(fixtureRoot, { recursive: true, force: true }).catch(() => {});
  }

  // 10b. Unreachable Everything server error handling
  const downClient = new McpTestClient({ EVERYTHING_HTTP_URL: 'http://127.0.0.1:1', EVERYTHING_TIMEOUT_MS: '1000' });
  try {
    await downClient.request('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'v', version: '1' } });
    const downRes = await downClient.callTool({ query: 'package.json', path: 'C:\\' });
    assert.equal(downRes.isError, true);
    assert.match(downRes.text, /http:\/\/127\.0\.0\.1:1/);
    assert.match(downRes.text, /Everything HTTP server/);
    console.log('[PASS] 10b. Unreachable server error handling');
  } finally {
    await downClient.close();
  }

  console.log('\nAll 10 verification suites passed!');
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
