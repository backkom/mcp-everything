#!/usr/bin/env node
/**
 * Zero-dependency MCP stdio server exposing `find_files` backed by Everything's
 * local HTTP JSON API (`http://127.0.0.1:18000` by default).
 *
 * Uses `node:http` directly rather than `fetch` so system HTTP(S)_PROXY
 * settings can never intercept loopback requests.
 */

import http from 'node:http';
import readline from 'node:readline';

const DEFAULT_HTTP_URL = 'http://127.0.0.1:18000';
const DEFAULT_TIMEOUT_MS = 10_000;
const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 500;
const INVALID_PATTERN_RE = /[\\/"<>|&^]/;

const TOOL_DESCRIPTION =
  'Find files and folders on this Windows machine by name or path fragment using the local Everything index (HTTP API). ' +
  'Much faster than directory walks and reaches ignored/huge trees (Library/, Output/, node_modules/, .git/). ' +
  'Searches names/paths only — never file contents (use grep for contents). ' +
  'In multi-clone machines, ALWAYS pass `path` (current workspace root) unless explicitly asked to search globally.';

const FIND_FILES_TOOL = {
  name: 'find_files',
  description: TOOL_DESCRIPTION,
  inputSchema: {
    type: 'object',
    additionalProperties: false,
    properties: {
      query: {
        type: 'string',
        description:
          'File/folder name, contiguous fragment, wildcard (e.g. `*.cs`), or relative path fragment with `/` or `\\` (e.g. `Assets/Scripts/Deep`). Case-insensitive unless `caseSensitive` is true. Omit or pass `*` to list entries under `path`.',
      },
      path: {
        type: 'string',
        description:
          'Absolute folder path to confine the search to, including subfolders (e.g. `C:\\Projects\\my-app`). Strongly recommended to avoid cross-repo matches. Omit to search all indexed drives.',
      },
      excludeDirs: {
        type: 'array',
        items: { type: 'string' },
        description:
          'Folder names or wildcard patterns (`*`, `?`) pruned in-query (both the folder itself and all contents), e.g. `["Library", "Output", "node_modules", ".git"]`. Leading `!` is stripped automatically.',
      },
      excludeFiles: {
        type: 'array',
        items: { type: 'string' },
        description:
          'File names or wildcard patterns (`*`, `?`) excluded in-query, e.g. `["*.meta", "Thumbs.db"]`. Leading `!` is stripped automatically.',
      },
      filesOnly: {
        type: 'boolean',
        description: 'Return only files.',
      },
      foldersOnly: {
        type: 'boolean',
        description: 'Return only folders.',
      },
      caseSensitive: {
        type: 'boolean',
        description: 'Enable case-sensitive matching (default false).',
      },
      regex: {
        type: 'boolean',
        description: 'Treat `query` as a regular expression against filenames/paths (default false).',
      },
      fuzzyFallback: {
        type: 'boolean',
        description:
          'When a plain filename query (2-32 chars, no `/`, `\\`, `*`, `?`, not `regex`) returns 0 matches, retry once as a subsequence wildcard (`*c1*c2*...*`). Default true.',
      },
      offset: {
        type: 'integer',
        minimum: 0,
        description: 'Pagination offset (default 0).',
      },
      limit: {
        type: 'integer',
        minimum: 1,
        maximum: MAX_LIMIT,
        description: `Max entries to return per page (default ${DEFAULT_LIMIT}, max ${MAX_LIMIT}).`,
      },
    },
  },
};

/**
 * Parse and validate runtime configuration from environment variables.
 * @returns {{ endpoint: URL, timeoutMs: number }}
 */
function readConfig() {
  const rawUrl = (process.env.EVERYTHING_HTTP_URL || DEFAULT_HTTP_URL).trim();
  let endpoint;
  try {
    endpoint = new URL(rawUrl);
  } catch {
    throw new Error(`Invalid EVERYTHING_HTTP_URL: ${JSON.stringify(rawUrl)}`);
  }
  if (endpoint.protocol !== 'http:') {
    throw new Error(`Unsupported protocol in EVERYTHING_HTTP_URL (expected http:): ${endpoint.protocol}`);
  }
  const rawTimeout = Number(process.env.EVERYTHING_TIMEOUT_MS);
  const timeoutMs = Number.isFinite(rawTimeout) && rawTimeout > 0 ? Math.floor(rawTimeout) : DEFAULT_TIMEOUT_MS;
  return { endpoint, timeoutMs };
}

/**
 * Normalize a Windows scope path. Preserves drive roots (`X:\`) and strips
 * trailing backslashes from deeper directories.
 * @param {string} rawPath
 * @returns {string}
 */
function normalizeScope(rawPath) {
  let normalized = rawPath.trim().replaceAll('/', '\\');
  if (normalized.includes('"')) {
    throw new Error('`path` must not contain double quotes (`"`).');
  }
  if (/^[a-zA-Z]:$/.test(normalized)) {
    return `${normalized}\\`;
  }
  if (/^[a-zA-Z]:\\+$/.test(normalized)) {
    return `${normalized.slice(0, 2)}\\`;
  }
  // Preserve UNC prefix `\\server\share` while stripping trailing slashes.
  const trimmed = normalized.replace(/\\+$/, '');
  return trimmed === '' ? normalized : trimmed;
}

/**
 * Validate and normalize an exclusion pattern list (`excludeDirs` or `excludeFiles`).
 * @param {unknown} value
 * @param {string} fieldName
 * @returns {string[]}
 */
function normalizePatterns(value, fieldName) {
  if (value === undefined) return [];
  if (!Array.isArray(value)) {
    throw new Error(`\`${fieldName}\` must be an array of strings.`);
  }
  const patterns = [];
  for (const raw of value) {
    if (typeof raw !== 'string') {
      throw new Error(`Every item in \`${fieldName}\` must be a string.`);
    }
    const stripped = raw.trim().replace(/^!+/, '').trim();
    if (stripped === '' || INVALID_PATTERN_RE.test(stripped)) {
      throw new Error(
        `Invalid pattern in \`${fieldName}\`: ${JSON.stringify(raw)} (must be non-empty and must not contain \\ / " < > | & ^).`,
      );
    }
    patterns.push(stripped);
  }
  return patterns;
}

/**
 * Clamp pagination `limit` to [1, MAX_LIMIT].
 * @param {unknown} value
 * @returns {number}
 */
function clampLimit(value) {
  if (value === undefined) return DEFAULT_LIMIT;
  const n = Number(value);
  if (!Number.isFinite(n) || n < 1) return DEFAULT_LIMIT;
  return Math.min(Math.floor(n), MAX_LIMIT);
}

/**
 * Clamp pagination `offset` to >= 0.
 * @param {unknown} value
 * @returns {number}
 */
function clampOffset(value) {
  if (value === undefined) return 0;
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) return 0;
  return Math.floor(n);
}

/**
 * Build the query-specific Everything term for `query`.
 * @param {string} rawQuery
 * @param {boolean} regex
 * @param {boolean} subsequence
 * @returns {string | undefined}
 */
function buildQueryTerm(rawQuery, regex, subsequence) {
  const trimmed = rawQuery.trim();
  if (trimmed === '' || (!regex && trimmed === '*')) {
    return undefined;
  }
  if (regex) {
    // Double quotes break Everything's quoted term wrapper; `\x22` matches `"` in PCRE.
    const safe = trimmed.replaceAll('"', '\\x22');
    return `regex:"${safe}"`;
  }
  const clean = trimmed.replaceAll('"', '');
  if (clean === '' || clean === '*') {
    return undefined;
  }
  if (clean.includes('/') || clean.includes('\\')) {
    const fragment = clean.replaceAll('/', '\\').replace(/^\\+|\\+$/g, '');
    if (fragment === '') return undefined;
    return `path:"*${fragment}*"`;
  }
  if (subsequence) {
    const chars = [...clean];
    if (chars.length === 0) return undefined;
    return `"*${chars.join('*')}*"`;
  }
  if (clean.includes('*') || clean.includes('?')) {
    return `"${clean}"`;
  }
  return `"*${clean}*"`;
}

/**
 * Build the complete Everything search expression.
 * @param {object} opts
 * @returns {string}
 */
function buildSearchExpression({ scope, query, regex, subsequence, filesOnly, foldersOnly, excludeDirs, excludeFiles }) {
  const terms = [];
  if (scope !== undefined) {
    const scopeWithSlash = scope.endsWith('\\') ? scope : `${scope}\\`;
    terms.push(`path:"${scopeWithSlash}"`);
  }
  if (foldersOnly) terms.push('folder:');
  if (filesOnly) terms.push('file:');

  for (const dirPat of excludeDirs) {
    // Exclude both contents beneath the folder and the folder entry itself,
    // using whole-filename (`wfn:`) so `es` does not match `assets` or `test`.
    terms.push(`!path:"*\\${dirPat}\\*"`);
    terms.push(`!folder:wfn:"${dirPat}"`);
  }
  for (const filePat of excludeFiles) {
    terms.push(`!file:wfn:"${filePat}"`);
  }

  const queryTerm = buildQueryTerm(query, regex, subsequence);
  if (queryTerm !== undefined) {
    terms.push(queryTerm);
  }
  return terms.join(' ');
}

/**
 * Execute a GET request directly against the local Everything HTTP endpoint.
 * @param {URL} endpoint
 * @param {number} timeoutMs
 * @param {{ search: string, count: number, offset: number, caseSensitive: boolean }} params
 * @returns {Promise<{ totalResults: number, results: Array<{ type: string, name: string, path?: string }> }>}
 */
function queryEverythingHttp(endpoint, timeoutMs, { search, count, offset, caseSensitive }) {
  const qs = new URLSearchParams({
    search,
    json: '1',
    path_column: '1',
    count: String(count),
    offset: String(offset),
  });
  if (caseSensitive) {
    qs.set('case', '1');
  }

  const basePath = endpoint.pathname.endsWith('/') ? endpoint.pathname : `${endpoint.pathname}/`;
  const reqPath = `${basePath}?${qs.toString()}`;
  const port = endpoint.port ? Number(endpoint.port) : 80;

  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: endpoint.hostname,
        port,
        path: reqPath,
        method: 'GET',
        timeout: timeoutMs,
        headers: {
          Accept: 'application/json',
        },
      },
      (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => {
          const body = Buffer.concat(chunks).toString('utf8');
          if ((res.statusCode ?? 0) < 200 || (res.statusCode ?? 0) >= 300) {
            reject(new Error(`Everything HTTP server returned status ${res.statusCode}: ${body.slice(0, 300)}`));
            return;
          }
          try {
            const parsed = JSON.parse(body);
            if (!parsed || !Array.isArray(parsed.results)) {
              reject(new Error('Unexpected Everything HTTP JSON response (missing `results` array).'));
              return;
            }
            resolve(parsed);
          } catch (err) {
            reject(new Error(`Failed to parse Everything HTTP JSON: ${err instanceof Error ? err.message : String(err)}`));
          }
        });
      },
    );

    req.on('timeout', () => {
      req.destroy(new Error(`Everything HTTP request timed out after ${timeoutMs} ms`));
    });
    req.on('error', (err) => {
      reject(err);
    });
    req.end();
  });
}

/**
 * Reconstruct a full Windows path from an Everything JSON row and verify scope containment.
 * @param {{ type?: string, name?: string, path?: string }} row
 * @param {string | undefined} scope
 * @returns {{ path: string, directory: boolean } | undefined}
 */
function rowToEntry(row, scope) {
  if (typeof row?.name !== 'string' || row.name === '') return undefined;
  const parent = typeof row.path === 'string' ? row.path.replaceAll('/', '\\') : '';
  let joined;
  if (parent === '') {
    joined = row.name;
  } else if (parent.endsWith('\\')) {
    joined = `${parent}${row.name}`;
  } else if (/^[a-zA-Z]:$/.test(parent)) {
    joined = `${parent}\\${row.name}`;
  } else {
    joined = `${parent}\\${row.name}`;
  }

  if (scope !== undefined) {
    const scopeLower = scope.toLowerCase();
    const prefixLower = scopeLower.endsWith('\\') ? scopeLower : `${scopeLower}\\`;
    const joinedLower = joined.toLowerCase();
    if (joinedLower !== scopeLower && !joinedLower.startsWith(prefixLower)) {
      return undefined;
    }
  }

  const directory = row.type === 'folder';
  const displayPath = directory && !joined.endsWith('\\') ? `${joined}\\` : joined;
  return { path: displayPath, directory };
}

/**
 * Render search results in the compact, truncation-aware format used by `find_files`.
 * @param {object} data
 * @returns {string}
 */
function renderResult({ entries, totalResults, rawCount, offset, scope, usedFuzzy }) {
  if (entries.length === 0) {
    return scope === undefined ? 'No matches.' : `No matches under ${scope}.`;
  }

  const scopeSuffix = scope === undefined ? '' : ` under ${scope}`;
  const fuzzyNote = usedFuzzy ? ' (fuzzy subsequence match)' : '';
  const head =
    offset > 0 || totalResults > entries.length
      ? `Showing ${entries.length} of ${totalResults} match(es)${scopeSuffix} (offset ${offset})${fuzzyNote}:`
      : `${entries.length} match(es)${scopeSuffix}${fuzzyNote}:`;

  const lines = entries.map((entry) => entry.path);
  const consumed = offset + rawCount;
  let tail = '';
  if (consumed < totalResults) {
    const remaining = totalResults - consumed;
    tail = `\n(${remaining} more match(es); raise \`limit\`, pass \`offset: ${consumed}\`, or narrow \`query\`/\`path\`/\`excludeDirs\`/\`excludeFiles\`)`;
  }
  return `${head}\n${lines.join('\n')}${tail}`;
}

/**
 * Execute the `find_files` tool call.
 * @param {Record<string, unknown>} rawArgs
 * @returns {Promise<{ content: Array<{ type: 'text', text: string }>, isError?: boolean }>}
 */
async function handleFindFiles(rawArgs) {
  const args = rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs) ? rawArgs : {};
  const { endpoint, timeoutMs } = readConfig();

  const rawPath = typeof args.path === 'string' ? args.path.trim() : '';
  const scope = rawPath === '' ? undefined : normalizeScope(rawPath);
  const query = typeof args.query === 'string' ? args.query.trim() : '';
  const filesOnly = args.filesOnly === true;
  const foldersOnly = args.foldersOnly === true;
  const caseSensitive = args.caseSensitive === true;
  const regex = args.regex === true;
  const fuzzyFallback = args.fuzzyFallback !== false;
  const limit = clampLimit(args.limit);
  const offset = clampOffset(args.offset);
  const excludeDirs = normalizePatterns(args.excludeDirs, 'excludeDirs');
  const excludeFiles = normalizePatterns(args.excludeFiles, 'excludeFiles');

  if (scope === undefined && query === '') {
    throw new Error('find_files needs something to find: pass `query` (a file/folder name) or `path` to list a folder.');
  }
  if (filesOnly && foldersOnly) {
    throw new Error('`filesOnly` and `foldersOnly` cannot both be true.');
  }

  const common = { scope, query, regex, filesOnly, foldersOnly, excludeDirs, excludeFiles };
  const primarySearch = buildSearchExpression({ ...common, subsequence: false });
  if (primarySearch === '') {
    throw new Error('find_files search expression is empty; provide a valid `query` or `path`.');
  }

  let response;
  try {
    response = await queryEverythingHttp(endpoint, timeoutMs, {
      search: primarySearch,
      count: limit,
      offset,
      caseSensitive,
    });
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new Error(
      `find_files cannot query Everything HTTP server at ${endpoint.origin} (${detail}). ` +
        'Ensure Everything is running with HTTP server enabled on 127.0.0.1, and fall back to built-in file search meanwhile.',
    );
  }

  let usedFuzzy = false;
  const charCount = [...query].length;
  const canFuzzy =
    fuzzyFallback &&
    !regex &&
    offset === 0 &&
    response.results.length === 0 &&
    charCount >= 2 &&
    charCount <= 32 &&
    !/[\\/*?"]/.test(query);

  if (canFuzzy) {
    const fuzzySearch = buildSearchExpression({ ...common, subsequence: true });
    if (fuzzySearch !== '') {
      const fuzzyResponse = await queryEverythingHttp(endpoint, timeoutMs, {
        search: fuzzySearch,
        count: limit,
        offset: 0,
        caseSensitive,
      });
      if (fuzzyResponse.results.length > 0) {
        response = fuzzyResponse;
        usedFuzzy = true;
      }
    }
  }

  const entries = [];
  for (const row of response.results) {
    const entry = rowToEntry(row, scope);
    if (entry !== undefined) entries.push(entry);
  }
  const totalResults = Number.isFinite(response.totalResults) ? Number(response.totalResults) : entries.length;

  return {
    content: [
      {
        type: 'text',
        text: renderResult({
          entries,
          totalResults,
          rawCount: response.results.length,
          offset,
          scope,
          usedFuzzy,
        }),
      },
    ],
  };
}

/**
 * Write a single JSON-RPC 2.0 message to stdout.
 * @param {object} payload
 */
function send(payload) {
  process.stdout.write(`${JSON.stringify(payload)}\n`);
}

/**
 * Dispatch a parsed JSON-RPC 2.0 request.
 * @param {any} msg
 */
async function handleMessage(msg) {
  if (!msg || typeof msg !== 'object') return;
  const hasId = Object.prototype.hasOwnProperty.call(msg, 'id') && msg.id !== undefined && msg.id !== null;
  const id = msg.id;

  // Notifications have no id and must not receive a response.
  if (!hasId) return;

  try {
    switch (msg.method) {
      case 'initialize': {
        const clientVersion =
          typeof msg.params?.protocolVersion === 'string' && msg.params.protocolVersion.trim() !== ''
            ? msg.params.protocolVersion
            : '2024-11-05';
        send({
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion: clientVersion,
            capabilities: { tools: {} },
            serverInfo: { name: 'everything-search', version: '1.0.0' },
          },
        });
        break;
      }
      case 'ping': {
        send({ jsonrpc: '2.0', id, result: {} });
        break;
      }
      case 'tools/list': {
        send({ jsonrpc: '2.0', id, result: { tools: [FIND_FILES_TOOL] } });
        break;
      }
      case 'tools/call': {
        const toolName = msg.params?.name;
        if (toolName !== 'find_files') {
          send({
            jsonrpc: '2.0',
            id,
            result: {
              isError: true,
              content: [{ type: 'text', text: `Unknown tool: ${String(toolName)}` }],
            },
          });
          break;
        }
        try {
          const result = await handleFindFiles(msg.params?.arguments);
          send({ jsonrpc: '2.0', id, result });
        } catch (err) {
          send({
            jsonrpc: '2.0',
            id,
            result: {
              isError: true,
              content: [{ type: 'text', text: err instanceof Error ? err.message : String(err) }],
            },
          });
        }
        break;
      }
      default: {
        send({
          jsonrpc: '2.0',
          id,
          error: { code: -32601, message: `Method not found: ${String(msg.method)}` },
        });
        break;
      }
    }
  } catch (err) {
    send({
      jsonrpc: '2.0',
      id,
      error: { code: -32603, message: err instanceof Error ? err.message : String(err) },
    });
  }
}

const rl = readline.createInterface({
  input: process.stdin,
  crlfDelay: Infinity,
});

// Serialize message processing while keeping stdin reading intact.
let queue = Promise.resolve();
rl.on('line', (line) => {
  const trimmed = line.trim();
  if (trimmed === '') return;
  let parsed;
  try {
    parsed = JSON.parse(trimmed);
  } catch (err) {
    process.stderr.write(`everything-search: invalid JSON input: ${err instanceof Error ? err.message : String(err)}\n`);
    return;
  }
  queue = queue.then(() => handleMessage(parsed));
});

rl.on('close', () => {
  void queue.finally(() => process.exit(0));
});
