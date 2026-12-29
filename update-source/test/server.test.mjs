import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { configFromEnv, createUpdateServer, normalizeVersion, validateAssetName } from '../server.mjs';

async function startServer() {
  const dataDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'agent2api-update-source-'));
  const config = configFromEnv({
    UPDATE_SOURCE_TOKEN: 'test-token',
    UPDATE_SOURCE_REPOSITORY: 'self-hosted/agent2api',
    UPDATE_SOURCE_PUBLIC_URL: 'http://127.0.0.1:1',
    UPDATE_SOURCE_DATA_DIR: dataDir,
    UPDATE_SOURCE_MAX_UPLOAD_BYTES: '1048576',
  });
  const created = createUpdateServer(config);
  await new Promise((resolve, reject) => {
    created.server.once('error', reject);
    created.server.listen(0, '127.0.0.1', resolve);
  });
  const port = created.server.address().port;
  const base = `http://127.0.0.1:${port}`;
  config.publicUrl = base;
  return {
    ...created,
    base,
    async close() {
      await new Promise((resolve) => created.server.close(resolve));
      await fsp.rm(dataDir, { recursive: true, force: true });
    },
  };
}

function auth(token = 'test-token') {
  return { 'X-Update-Token': token };
}

async function readJson(response) {
  return response.json();
}

function sha256(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

test('上传、发布、清单与下载全链路', async () => {
  const app = await startServer();
  try {
    const unauthenticated = await fetch(`${app.base}/api/admin/releases`);
    assert.equal(unauthenticated.status, 401);
    const adminPage = await fetch(`${app.base}/admin`);
    assert.equal(adminPage.status, 200);
    assert.match(adminPage.headers.get('content-type'), /^text\/html/);
    const publicPage = await fetch(`${app.base}/`);
    assert.equal(publicPage.status, 200);
    assert.match(await publicPage.text(), /releases\.json/);
    const health = await readJson(await fetch(`${app.base}/healthz`));
    assert.equal(health.ok, true);

    const created = await fetch(`${app.base}/api/admin/releases`, {
      method: 'POST',
      headers: auth(),
      body: JSON.stringify({ version: '3.7.0-beta.1', notes: '## 测试更新\n\n- 内容' }),
    });
    assert.equal(created.status, 201);
    const draft = await readJson(created);
    assert.equal(draft.tag, 'v3.7.0-beta.1');
    assert.equal(draft.draft, true);

    const emptyPublish = await fetch(`${app.base}/api/admin/releases/v3.7.0-beta.1/publish`, { method: 'POST', headers: auth() });
    assert.equal(emptyPublish.status, 409);

    const payload = Buffer.from('agent2api-server-bundle-bytes');
    const name = 'agent2api-server-linux-x86_64.tar.gz';
    const uploaded = await fetch(`${app.base}/api/admin/releases/v3.7.0-beta.1/assets/${encodeURIComponent(name)}`, {
      method: 'PUT',
      headers: { ...auth(), 'Content-Type': 'application/octet-stream' },
      body: payload,
    });
    assert.equal(uploaded.status, 200);
    const uploadedBody = await readJson(uploaded);
    assert.equal(uploadedBody.assets[0].sha256, sha256(payload));
    assert.equal(uploadedBody.assets[0].size, payload.length);

    const wrongToken = await fetch(`${app.base}/api/admin/releases`, { headers: auth('wrong') });
    assert.equal(wrongToken.status, 401);

    const published = await fetch(`${app.base}/api/admin/releases/v3.7.0-beta.1/publish`, { method: 'POST', headers: auth() });
    assert.equal(published.status, 200);
    assert.equal((await readJson(published)).draft, false);

    const feedResponse = await fetch(`${app.base}/releases.json`);
    assert.equal(feedResponse.status, 200);
    assert.match(feedResponse.headers.get('content-type'), /^application\/json/);
    const feed = await readJson(feedResponse);
    assert.equal(feed.schema, 1);
    assert.equal(feed.repository, 'self-hosted/agent2api');
    assert.equal(feed.releases.length, 1);
    const release = feed.releases[0];
    assert.equal(release.tag_name, 'v3.7.0-beta.1');
    assert.equal(release.prerelease, true);
    assert.equal(release.draft, false);
    assert.equal(release.body, '## 测试更新\n\n- 内容');
    assert.equal(release.assets[0].digest, `sha256:${sha256(payload)}`);
    assert.equal(release.assets[0].size, payload.length);
    const downloadUrl = release.assets[0].browser_download_url;
    assert.ok(downloadUrl.startsWith(`${app.base}/downloads/self-hosted/agent2api/v3.7.0-beta.1/`));

    const downloaded = await fetch(downloadUrl);
    assert.equal(downloaded.status, 200);
    assert.deepEqual(Buffer.from(await downloaded.arrayBuffer()), payload);
    assert.equal(downloaded.headers.get('etag'), `"${sha256(payload)}"`);

    const ranged = await fetch(downloadUrl, { headers: { Range: 'bytes=0-4' } });
    assert.equal(ranged.status, 206);
    assert.equal(ranged.headers.get('content-range'), `bytes 0-4/${payload.length}`);
    assert.equal(await ranged.text(), 'agent');

    const suffix = await fetch(downloadUrl, { headers: { Range: 'bytes=-5' } });
    assert.equal(suffix.status, 206);
    assert.equal(await suffix.text(), 'bytes');

    const invalidRange = await fetch(downloadUrl, { headers: { Range: 'bytes=99999-' } });
    assert.equal(invalidRange.status, 416);

    const head = await fetch(downloadUrl, { method: 'HEAD' });
    assert.equal(head.status, 200);
    assert.equal(Number(head.headers.get('content-length')), payload.length);
    assert.equal(await head.text(), '');

    const appIndex = await readJson(await fetch(`${app.base}/app.json`));
    assert.equal(appIndex.schema, 1);
    assert.equal(appIndex.app.repo, 'self-hosted/agent2api');
    assert.deepEqual(appIndex.app.forceUpdate, { stable: {}, beta: {} });

    const releaseAfterPublish = await fetch(`${app.base}/api/admin/releases/v3.7.0-beta.1/assets/${name}`, {
      method: 'PUT',
      headers: { ...auth(), 'Content-Type': 'application/octet-stream' },
      body: Buffer.from('replacement'),
    });
    assert.equal(releaseAfterPublish.status, 409);

    const next = await fetch(`${app.base}/api/admin/releases`, {
      method: 'POST',
      headers: auth(),
      body: JSON.stringify({ version: '3.8.0', notes: '正式版' }),
    });
    assert.equal(next.status, 201);
    await fetch(`${app.base}/api/admin/releases/v3.8.0/assets/Agent2API_3.8.0_amd64.AppImage`, {
      method: 'PUT',
      headers: { ...auth(), 'Content-Type': 'application/octet-stream' },
      body: Buffer.from('appimage'),
    });
    const nextPublish = await fetch(`${app.base}/api/admin/releases/v3.8.0/publish`, { method: 'POST', headers: auth() });
    assert.equal(nextPublish.status, 200);
    const sortedFeed = await readJson(await fetch(`${app.base}/releases.json`));
    assert.deepEqual(sortedFeed.releases.map((item) => item.tag_name), ['v3.8.0', 'v3.7.0-beta.1']);
    assert.equal(sortedFeed.releases[0].prerelease, false);

    const unpublish = await fetch(`${app.base}/api/admin/releases/v3.8.0/unpublish`, { method: 'POST', headers: auth() });
    assert.equal(unpublish.status, 200);
    const afterUnpublish = await readJson(await fetch(`${app.base}/releases.json`));
    assert.deepEqual(afterUnpublish.releases.map((item) => item.tag_name), ['v3.7.0-beta.1']);

    const removePublished = await fetch(`${app.base}/api/admin/releases/v3.7.0-beta.1`, { method: 'DELETE', headers: auth() });
    assert.equal(removePublished.status, 409);
    const removed = await fetch(`${app.base}/api/admin/releases/v3.8.0`, { method: 'DELETE', headers: auth() });
    assert.equal(removed.status, 200);
    const gone = await fetch(`${app.base}/downloads/self-hosted/agent2api/v3.8.0/Agent2API_3.8.0_amd64.AppImage`);
    assert.equal(gone.status, 404);

    const forceSave = await fetch(`${app.base}/api/admin/app`, {
      method: 'PUT',
      headers: auth(),
      body: JSON.stringify({
        forceUpdate: {
          stable: { minimumVersion: '3.7.0', targetVersion: '3.8.0', message: '请升级' },
          beta: {},
        },
      }),
    });
    assert.equal(forceSave.status, 200);
    const forceIndex = await readJson(await fetch(`${app.base}/app.json`));
    assert.deepEqual(forceIndex.app.forceUpdate.stable, {
      minimumVersion: '3.7.0',
      targetVersion: '3.8.0',
      message: '请升级',
    });
  } finally {
    await app.close();
  }
});

test('坏版本号、坏文件名、超限上传与横穿路径会被拒绝', async () => {
  const app = await startServer();
  try {
    const badVersion = await fetch(`${app.base}/api/admin/releases`, {
      method: 'POST',
      headers: auth(),
      body: JSON.stringify({ version: '../3.7.0' }),
    });
    assert.equal(badVersion.status, 400);

    await fetch(`${app.base}/api/admin/releases`, {
      method: 'POST',
      headers: auth(),
      body: JSON.stringify({ version: '4.0.0' }),
    });
    const traversal = await fetch(`${app.base}/api/admin/releases/v4.0.0/assets/..%2Fevil.bin`, {
      method: 'PUT',
      headers: auth(),
      body: Buffer.from('x'),
    });
    assert.equal(traversal.status, 400);
    const hidden = await fetch(`${app.base}/api/admin/releases/v4.0.0/assets/.hidden`, {
      method: 'PUT',
      headers: auth(),
      body: Buffer.from('x'),
    });
    assert.equal(hidden.status, 400);

    const tooLarge = Buffer.alloc(1048577, 1);
    const rejected = await fetch(`${app.base}/api/admin/releases/v4.0.0/assets/big.tar.gz`, {
      method: 'PUT',
      headers: auth(),
      body: tooLarge,
    });
    assert.equal(rejected.status, 413);
    const list = await readJson(await fetch(`${app.base}/api/admin/releases`, { headers: auth() }));
    assert.equal(list.releases[0].assets.length, 0);

    const unknown = await fetch(`${app.base}/api/admin/releases/v9.9.9/assets/a.bin`, {
      method: 'PUT',
      headers: auth(),
      body: Buffer.from('x'),
    });
    assert.equal(unknown.status, 404);
    const badTagDownload = await fetch(`${app.base}/downloads/self-hosted/agent2api/v4.0.0/..%2Fstate.json`);
    assert.equal(badTagDownload.status, 404);
  } finally {
    await app.close();
  }
});

test('版本号与文件名纯函数', () => {
  assert.equal(normalizeVersion('3.7.0'), 'v3.7.0');
  assert.equal(normalizeVersion(' v3.7.0-beta.2 '), 'v3.7.0-beta.2');
  for (const bad of ['', '3.7', '3.7.0.1', 'v3.7.0+build', '../3.7.0', 'latest']) {
    assert.throws(() => normalizeVersion(bad), /版本号无效/);
  }
  assert.equal(validateAssetName('Agent2API_3.7.0_x64-setup.exe'), 'Agent2API_3.7.0_x64-setup.exe');
  for (const bad of ['', '.', '..', '.hidden', 'a/b', 'a\\b', 'bad\u0000name']) {
    assert.throws(() => validateAssetName(bad), /文件名无效/);
  }
});

test('配置校验', () => {
  assert.throws(() => configFromEnv({}), /UPDATE_SOURCE_TOKEN/);
  assert.throws(
    () => configFromEnv({ UPDATE_SOURCE_TOKEN: 'x', UPDATE_SOURCE_REPOSITORY: 'bad repo' }),
    /UPDATE_SOURCE_REPOSITORY/,
  );
  assert.throws(
    () => configFromEnv({ UPDATE_SOURCE_TOKEN: 'x', UPDATE_SOURCE_PUBLIC_URL: 'https://example.com/?a=1' }),
    /UPDATE_SOURCE_PUBLIC_URL/,
  );
});
