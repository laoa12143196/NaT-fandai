#!/usr/bin/env node
// NaT反代 自建更新源：上传全量发布包、生成更新清单、提供文件下载。
// 只使用 Node.js 内置模块，部署时不需要 npm install。

import http from 'node:http';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(HERE, 'public');

export class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function requiredEnv(env, name) {
  const value = String(env[name] ?? '').trim();
  if (!value) throw new Error(`缺少环境变量 ${name}`);
  return value;
}

export function normalizeVersion(input) {
  const raw = String(input ?? '').trim();
  const core = raw.replace(/^v/i, '');
  if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z][0-9A-Za-z.-]*)?$/.test(core)) {
    throw new HttpError(400, `版本号无效：${raw || '(空)'}，应形如 3.7.0 或 3.7.0-beta.1`);
  }
  return `v${core}`;
}

export function validateAssetName(input) {
  const name = String(input ?? '');
  if (
    !name ||
    name.length > 255 ||
    name === '.' ||
    name === '..' ||
    name.startsWith('.') ||
    /[\\/\0]/.test(name) ||
    !/^[A-Za-z0-9][A-Za-z0-9._+() -]*$/.test(name)
  ) {
    throw new HttpError(400, `文件名无效：${name || '(空)'}`);
  }
  return name;
}

function parsePublicUrl(raw) {
  let url;
  try {
    url = new URL(String(raw).trim());
  } catch {
    throw new Error(`UPDATE_SOURCE_PUBLIC_URL 不是合法 URL：${raw}`);
  }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new Error('UPDATE_SOURCE_PUBLIC_URL 必须是不带查询串、锚点或账号信息的 http(s) 地址');
  }
  return url.toString().replace(/\/+$/, '');
}

export function configFromEnv(env = process.env) {
  const host = String(env.UPDATE_SOURCE_HOST ?? '127.0.0.1').trim() || '127.0.0.1';
  const port = Number.parseInt(String(env.UPDATE_SOURCE_PORT ?? '8790'), 10);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('UPDATE_SOURCE_PORT 无效');
  const repository = String(env.UPDATE_SOURCE_REPOSITORY ?? 'self-hosted/agent2api').trim();
  if (!/^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/.test(repository) || repository.split('/').some((p) => p === '.' || p === '..')) {
    throw new Error('UPDATE_SOURCE_REPOSITORY 应形如 owner/repo');
  }
  const maxUploadBytes = Number.parseInt(String(env.UPDATE_SOURCE_MAX_UPLOAD_BYTES ?? String(600 * 1024 * 1024)), 10);
  if (!Number.isInteger(maxUploadBytes) || maxUploadBytes <= 0) throw new Error('UPDATE_SOURCE_MAX_UPLOAD_BYTES 无效');
  return {
    host,
    port,
    repository,
    token: requiredEnv(env, 'UPDATE_SOURCE_TOKEN'),
    publicUrl: parsePublicUrl(env.UPDATE_SOURCE_PUBLIC_URL || `http://127.0.0.1:${port}`),
    dataDir: path.resolve(String(env.UPDATE_SOURCE_DATA_DIR ?? path.join(HERE, 'data'))),
    maxUploadBytes,
  };
}

function emptyState() {
  return { schema: 1, releases: {}, app: { forceUpdate: { stable: {}, beta: {} } } };
}

function loadState(config) {
  fs.mkdirSync(config.dataDir, { recursive: true });
  const file = path.join(config.dataDir, 'state.json');
  if (!fs.existsSync(file)) return emptyState();
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    throw new Error(`无法读取 ${file}：${error.message}`);
  }
  if (!parsed || typeof parsed !== 'object' || !parsed.releases || typeof parsed.releases !== 'object') {
    throw new Error(`${file} 内容无效`);
  }
  parsed.schema = 1;
  parsed.app ??= {};
  parsed.app.forceUpdate ??= {};
  parsed.app.forceUpdate.stable ??= {};
  parsed.app.forceUpdate.beta ??= {};
  return parsed;
}

function releaseDir(config, tag) {
  const dir = path.join(config.dataDir, 'files', tag);
  if (!dir.startsWith(path.join(config.dataDir, 'files') + path.sep)) throw new HttpError(400, '版本路径无效');
  return dir;
}

function assetPath(config, tag, name) {
  return path.join(releaseDir(config, tag), name);
}

function assetUrl(config, tag, name) {
  const [owner, repo] = config.repository.split('/');
  return `${config.publicUrl}/downloads/${owner}/${repo}/${encodeURIComponent(tag)}/${encodeURIComponent(name)}`;
}

function compareVersions(a, b) {
  const parse = (tag) => {
    const [core, pre] = tag.replace(/^v/, '').split('-', 2);
    return { nums: core.split('.').map(Number), pre: pre ?? '' };
  };
  const left = parse(a);
  const right = parse(b);
  for (let i = 0; i < 3; i += 1) {
    if (left.nums[i] !== right.nums[i]) return left.nums[i] - right.nums[i];
  }
  if (left.pre === right.pre) return 0;
  if (!left.pre) return 1;
  if (!right.pre) return -1;
  return left.pre.localeCompare(right.pre, 'en', { numeric: true });
}

export function buildFeed(config, state) {
  const releases = Object.values(state.releases)
    .filter((release) => !release.draft && release.publishedAt)
    .sort((a, b) => compareVersions(b.tag, a.tag))
    .map((release) => ({
      tag_name: release.tag,
      name: release.name || release.tag,
      body: release.notes || '',
      created_at: release.createdAt,
      published_at: release.publishedAt,
      html_url: `${config.publicUrl}/`,
      draft: false,
      prerelease: release.tag.includes('-'),
      assets: (release.assets ?? []).map((asset) => ({
        name: asset.name,
        browser_download_url: assetUrl(config, release.tag, asset.name),
        size: asset.size,
        digest: `sha256:${asset.sha256}`,
        content_type: 'application/octet-stream',
      })),
    }));
  return {
    schema: 1,
    repository: config.repository,
    generatedAt: new Date().toISOString(),
    releases,
  };
}

export function buildAppIndex(config, state) {
  const force = state.app?.forceUpdate ?? {};
  return {
    schema: 1,
    generatedAt: new Date().toISOString(),
    app: {
      repo: config.repository,
      forceUpdate: { stable: force.stable ?? {}, beta: force.beta ?? {} },
    },
  };
}

function releaseView(config, release) {
  return {
    tag: release.tag,
    version: release.tag.replace(/^v/, ''),
    name: release.name,
    notes: release.notes,
    draft: Boolean(release.draft),
    prerelease: release.tag.includes('-'),
    createdAt: release.createdAt,
    publishedAt: release.publishedAt ?? null,
    assets: (release.assets ?? []).map((asset) => ({
      name: asset.name,
      size: asset.size,
      sha256: asset.sha256,
      uploadedAt: asset.uploadedAt,
      url: assetUrl(config, release.tag, asset.name),
    })),
  };
}

function sendJson(res, status, value) {
  const body = Buffer.from(JSON.stringify(value));
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': body.length,
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

async function readBody(req, limit) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > limit) throw new HttpError(413, '请求体过大');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

async function readJson(req, limit = 1024 * 1024) {
  const buffer = await readBody(req, limit);
  try {
    const value = JSON.parse(buffer.toString('utf8') || '{}');
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('not an object');
    return value;
  } catch {
    throw new HttpError(400, '请求体必须是 JSON 对象');
  }
}

function safeEqual(left, right) {
  const a = crypto.createHash('sha256').update(String(left)).digest();
  const b = crypto.createHash('sha256').update(String(right)).digest();
  return crypto.timingSafeEqual(a, b);
}

function isAuthorized(req, token) {
  const header = String(req.headers.authorization ?? '');
  const bearer = header.toLowerCase().startsWith('bearer ') ? header.slice(7).trim() : '';
  const supplied = bearer || String(req.headers['x-update-token'] ?? '');
  return supplied.length > 0 && safeEqual(supplied, token);
}

function sanitizeForceRule(input, label) {
  if (input == null) return {};
  if (typeof input !== 'object' || Array.isArray(input)) throw new HttpError(400, `${label} 必须是对象`);
  const rule = {};
  for (const key of ['minimumVersion', 'targetVersion', 'message']) {
    const value = input[key];
    if (value == null || value === '') continue;
    if (typeof value !== 'string') throw new HttpError(400, `${label}.${key} 必须是字符串`);
    if (value.length > 2000) throw new HttpError(400, `${label}.${key} 过长`);
    rule[key] = value.trim();
  }
  return rule;
}

async function saveStateFile(config, state) {
  const file = path.join(config.dataDir, 'state.json');
  const temp = `${file}.${process.pid}.${Date.now()}.tmp`;
  await fsp.writeFile(temp, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
  await fsp.rename(temp, file);
}

async function serveFile(res, file, contentType) {
  const body = await fsp.readFile(path.join(PUBLIC_DIR, file));
  res.writeHead(200, {
    'Content-Type': contentType,
    'Content-Length': body.length,
    'Cache-Control': 'no-cache',
  });
  res.end(body);
}

function parseRange(header, size) {
  if (!header) return null;
  const match = /^bytes=(\d*)-(\d*)$/.exec(String(header).trim());
  if (!match) return { invalid: true };
  const [, startText, endText] = match;
  if (!startText && !endText) return { invalid: true };
  let start;
  let end;
  if (!startText) {
    const suffix = Number.parseInt(endText, 10);
    if (!Number.isInteger(suffix) || suffix <= 0) return { invalid: true };
    start = Math.max(size - suffix, 0);
    end = size - 1;
  } else {
    start = Number.parseInt(startText, 10);
    end = endText ? Number.parseInt(endText, 10) : size - 1;
  }
  if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || start >= size || end < start) {
    return { invalid: true };
  }
  return { start, end: Math.min(end, size - 1) };
}

async function serveDownload(req, res, config, state, parts) {
  if (parts.length !== 5 || parts[0] !== 'downloads') throw new HttpError(404, '文件不存在');
  const [, owner, repo, tag, name] = parts;
  if (`${owner}/${repo}` !== config.repository) throw new HttpError(404, '文件不存在');
  const release = state.releases[tag];
  if (!release) throw new HttpError(404, '版本不存在');
  const asset = (release.assets ?? []).find((item) => item.name === name);
  if (!asset) throw new HttpError(404, '文件不存在');
  const file = assetPath(config, tag, name);
  let stat;
  try {
    stat = await fsp.stat(file);
  } catch {
    throw new HttpError(404, '文件不存在');
  }
  if (!stat.isFile()) throw new HttpError(404, '文件不存在');

  const etag = `"${asset.sha256}"`;
  res.setHeader('Accept-Ranges', 'bytes');
  res.setHeader('ETag', etag);
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Content-Type', 'application/octet-stream');
  res.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(name)}`);
  if (String(req.headers['if-none-match'] ?? '') === etag) {
    res.writeHead(304);
    res.end();
    return;
  }
  const range = parseRange(req.headers.range, stat.size);
  if (range?.invalid) {
    res.writeHead(416, { 'Content-Range': `bytes */${stat.size}` });
    res.end();
    return;
  }
  const start = range ? range.start : 0;
  const end = range ? range.end : stat.size - 1;
  const length = stat.size === 0 ? 0 : end - start + 1;
  const status = range ? 206 : 200;
  const headers = { 'Content-Length': length };
  if (range) headers['Content-Range'] = `bytes ${start}-${end}/${stat.size}`;
  res.writeHead(status, headers);
  if (req.method === 'HEAD' || length === 0) {
    res.end();
    return;
  }
  fs.createReadStream(file, { start, end }).pipe(res);
}

async function uploadAsset(req, config, state, tag, name, save) {
  const release = state.releases[tag];
  if (!release) throw new HttpError(404, '版本不存在，请先创建发布');
  if (!release.draft) throw new HttpError(409, '已发布的版本不能修改包，请先撤回发布');
  const dir = releaseDir(config, tag);
  await fsp.mkdir(dir, { recursive: true });
  const target = assetPath(config, tag, name);
  const temp = path.join(dir, `.upload-${process.pid}-${crypto.randomBytes(8).toString('hex')}.part`);
  const hash = crypto.createHash('sha256');
  let size = 0;
  const meter = new Transform({
    transform(chunk, _encoding, callback) {
      size += chunk.length;
      if (size > config.maxUploadBytes) {
        callback(new HttpError(413, `文件超过上传上限（${config.maxUploadBytes} 字节）`));
        return;
      }
      hash.update(chunk);
      callback(null, chunk);
    },
  });
  try {
    await pipeline(req, meter, fs.createWriteStream(temp, { flags: 'wx' }));
    if (size === 0) throw new HttpError(400, '文件不能为空');
    await fsp.rename(temp, target);
  } catch (error) {
    await fsp.rm(temp, { force: true }).catch(() => {});
    throw error;
  }
  const digest = hash.digest('hex');
  const asset = { name, size, sha256: digest, uploadedAt: new Date().toISOString() };
  release.assets = (release.assets ?? []).filter((item) => item.name !== name);
  release.assets.push(asset);
  release.assets.sort((a, b) => a.name.localeCompare(b.name));
  await save();
  return releaseView(config, release);
}

export function createUpdateServer(config) {
  fs.mkdirSync(config.dataDir, { recursive: true });
  const state = loadState(config);
  let saveChain = Promise.resolve();
  const save = () => {
    saveChain = saveChain.then(() => saveStateFile(config, state));
    return saveChain;
  };

  async function handleAdmin(req, res, method, parts) {
    if (!isAuthorized(req, config.token)) throw new HttpError(401, '管理令牌无效');
    if (method === 'GET' && parts.length === 1 && parts[0] === 'releases') {
      return sendJson(res, 200, {
        repository: config.repository,
        publicUrl: config.publicUrl,
        releases: Object.values(state.releases)
          .sort((a, b) => compareVersions(b.tag, a.tag))
          .map((release) => releaseView(config, release)),
      });
    }
    if (method === 'GET' && parts.length === 1 && parts[0] === 'app') {
      return sendJson(res, 200, buildAppIndex(config, state));
    }
    if (method === 'PUT' && parts.length === 1 && parts[0] === 'app') {
      const body = await readJson(req);
      const force = body.forceUpdate ?? body.app?.forceUpdate ?? body;
      state.app = {
        forceUpdate: {
          stable: sanitizeForceRule(force.stable, 'stable'),
          beta: sanitizeForceRule(force.beta, 'beta'),
        },
      };
      await save();
      return sendJson(res, 200, buildAppIndex(config, state));
    }
    if (method === 'POST' && parts.length === 1 && parts[0] === 'releases') {
      const body = await readJson(req);
      const tag = normalizeVersion(body.version);
      const notes = typeof body.notes === 'string' ? body.notes.slice(0, 20000) : '';
      const name = typeof body.name === 'string' && body.name.trim() ? body.name.trim().slice(0, 200) : tag;
      const existing = state.releases[tag];
      if (existing) {
        if (typeof body.notes === 'string') existing.notes = notes;
        if (typeof body.name === 'string' && body.name.trim()) existing.name = name;
        await save();
        return sendJson(res, 200, releaseView(config, existing));
      }
      const release = {
        tag,
        name,
        notes,
        draft: true,
        createdAt: new Date().toISOString(),
        publishedAt: null,
        assets: [],
      };
      state.releases[tag] = release;
      await save();
      return sendJson(res, 201, releaseView(config, release));
    }
    if (method === 'DELETE' && parts.length === 2 && parts[0] === 'releases') {
      const release = state.releases[parts[1]];
      if (!release) throw new HttpError(404, '版本不存在');
      if (!release.draft) throw new HttpError(409, '请先撤回发布再删除版本');
      for (const asset of release.assets ?? []) {
        await fsp.rm(assetPath(config, release.tag, asset.name), { force: true });
      }
      await fsp.rm(releaseDir(config, release.tag), { recursive: true, force: true });
      delete state.releases[release.tag];
      await save();
      return sendJson(res, 200, { deleted: true, tag: release.tag });
    }
    if (method === 'PUT' && parts.length === 4 && parts[0] === 'releases' && parts[2] === 'assets') {
      const tag = normalizeVersion(parts[1]);
      const name = validateAssetName(parts[3]);
      const view = await uploadAsset(req, config, state, tag, name, save);
      return sendJson(res, 200, view);
    }
    if (method === 'POST' && parts.length === 3 && parts[0] === 'releases' && parts[2] === 'publish') {
      const release = state.releases[parts[1]];
      if (!release) throw new HttpError(404, '版本不存在');
      if ((release.assets ?? []).length === 0) throw new HttpError(409, '还没有上传任何安装包，不能发布');
      if (release.draft) {
        release.draft = false;
        release.publishedAt = new Date().toISOString();
        await save();
      }
      return sendJson(res, 200, releaseView(config, release));
    }
    if (method === 'POST' && parts.length === 3 && parts[0] === 'releases' && parts[2] === 'unpublish') {
      const release = state.releases[parts[1]];
      if (!release) throw new HttpError(404, '版本不存在');
      release.draft = true;
      release.publishedAt = null;
      await save();
      return sendJson(res, 200, releaseView(config, release));
    }
    throw new HttpError(404, '接口不存在');
  }

  async function handle(req, res) {
    const method = req.method ?? 'GET';
    let url;
    let parts;
    try {
      url = new URL(req.url ?? '/', 'http://update-source.local');
      parts = url.pathname.split('/').filter(Boolean).map((part) => decodeURIComponent(part));
    } catch {
      throw new HttpError(400, '请求路径无效');
    }
    if (method === 'GET' && parts.length === 1 && parts[0] === 'healthz') {
      return sendJson(res, 200, { ok: true, service: 'agent2api-update-source' });
    }
    if (method === 'GET' && url.pathname === '/releases.json') {
      return sendJson(res, 200, buildFeed(config, state));
    }
    if (method === 'GET' && url.pathname === '/app.json') {
      return sendJson(res, 200, buildAppIndex(config, state));
    }
    if ((method === 'GET' || method === 'HEAD') && (url.pathname === '/' || url.pathname === '/downloads')) {
      return serveFile(res, 'index.html', 'text/html; charset=utf-8');
    }
    if (method === 'GET' && url.pathname === '/admin') {
      return serveFile(res, 'admin.html', 'text/html; charset=utf-8');
    }
    if (parts[0] === 'downloads') {
      if (method !== 'GET' && method !== 'HEAD') throw new HttpError(405, '仅支持 GET/HEAD');
      return serveDownload(req, res, config, state, parts);
    }
    if (parts[0] === 'api' && parts[1] === 'admin') {
      return handleAdmin(req, res, method, parts.slice(2));
    }
    throw new HttpError(404, '接口不存在');
  }

  const server = http.createServer((req, res) => {
    handle(req, res).catch((error) => {
      if (res.headersSent) {
        res.destroy();
        return;
      }
      const status = error instanceof HttpError ? error.status : 500;
      if (status >= 500) console.error('[update-source]', error);
      if (res.writableEnded || res.destroyed) return;
      sendJson(res, status, { error: error instanceof HttpError ? error.message : '服务器内部错误' });
    });
  });
  return { server, state, config };
}

async function main() {
  const config = configFromEnv();
  const { server } = createUpdateServer(config);
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(config.port, config.host, resolve);
  });
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : config.port;
  console.log(`[update-source] listening on http://${config.host}:${port}`);
  console.log(`[update-source] public URL: ${config.publicUrl}`);
  console.log(`[update-source] repository: ${config.repository}`);
  console.log(`[update-source] admin page: ${config.publicUrl}/admin`);
  if (!process.env.UPDATE_SOURCE_PUBLIC_URL) {
    console.warn('[update-source] 未设置 UPDATE_SOURCE_PUBLIC_URL，清单里的下载地址只适用于本机访问');
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  main().catch((error) => {
    console.error(`[update-source] 启动失败：${error.message}`);
    process.exitCode = 1;
  });
}
