# NaT反代 自建更新源

一个可部署在 Linux 上的更新源后端：管理员在网页上传各平台全量安装包与更新说明，生成更新清单；NaT反代 网关读取清单后，在「软件更新」中提示升级，Linux 服务端（Docker 容器内 / systemd）可直接下载并应用更新。

不需要数据库，不使用 npm 依赖，只需要 **Node.js 20+**（用内置模块实现 HTTP、上传与 SHA-256）。

> 当前覆盖范围：**软件更新**（桌面端 / 手机端读到升级提示，Linux 服务端支持自更新）。插件目录与插件包仍走 NaT反代 官网，不受此源影响。

## 目录

- `server.mjs`：后端（上传、发布、清单、下载）
- `public/admin.html`：发布后台（打开 `/admin`）
- `public/index.html`：公开下载页（打开 `/`）
- `test/server.test.mjs`：端到端测试（`npm test`）
- `agent2api-update-source.service`：systemd 单元示例

## 快速开始

```bash
cd update-source

export UPDATE_SOURCE_TOKEN='换成足够长的随机串'
export UPDATE_SOURCE_PUBLIC_URL='https://updates.example.com'
export UPDATE_SOURCE_HOST='127.0.0.1'
export UPDATE_SOURCE_PORT='8790'
# 可选：数据目录与仓库标识
# export UPDATE_SOURCE_DATA_DIR=/var/lib/agent2api-update-source
# export UPDATE_SOURCE_REPOSITORY=self-hosted/agent2api

node server.mjs
```

打开 `https://updates.example.com/admin`，填管理令牌，然后：

1. 填版本号（如 `3.7.0`，预发布用 `3.7.0-beta.1`，自动识别为 beta 通道）和更新说明；
2. 选择一个或多个全量包（桌面安装包、APK / IPA、`agent2api-server-linux-amd64.tar.gz` / `agent2api-server-linux-arm64.tar.gz`）；
3. 点「上传并发布」。后端会流式写盘、计算 SHA-256，把版本发布到 `releases.json`；
4. 之后每次上传新版本都会提升清单中的最高版本；客户端下一次检查就能看到升级提示。

上传中断或某个文件失败时，版本会留在「草稿」里，可刷新后补传或删除，不影响已发布版本。

### 环境变量

| 变量 | 必填 | 说明 |
|---|---|---|
| `UPDATE_SOURCE_TOKEN` | 是 | 管理后台与上传接口的令牌（`X-Update-Token` / `Authorization: Bearer`）。不设置时拒绝启动 |
| `UPDATE_SOURCE_PUBLIC_URL` | 生产必填 | 客户端可访问的公开地址，写进清单里的下载链接。反向代理后要填外部 HTTPS 地址 |
| `UPDATE_SOURCE_HOST` | 否 | 监听地址，默认 `127.0.0.1`（建议只监听回环，由 Caddy / Nginx 提供 HTTPS） |
| `UPDATE_SOURCE_PORT` | 否 | 监听端口，默认 `8790` |
| `UPDATE_SOURCE_DATA_DIR` | 否 | 数据目录，默认 `update-source/data`，存放 `state.json` 与 `files/<版本>/<文件>` |
| `UPDATE_SOURCE_REPOSITORY` | 否 | 清单里的仓库标识，默认 `self-hosted/agent2api`，必须与客户端 `AGENT2API_UPDATE_SOURCE_REPOSITORY` 一致 |
| `UPDATE_SOURCE_MAX_UPLOAD_BYTES` | 否 | 单文件上传上限，默认 `600 MiB`（与客户端 `MAX_INSTALLER_BYTES` 对齐） |

数据目录是唯一状态，备份它即可（连同 `files/` 与 `state.json`）。

## 接入 NaT反代 网关

自建源是**部署级配置**：在网关所在机器设置环境变量并重启服务，不提供普通用户界面入口。

```bash
# systemd 安装：/etc/agent2api/agent2api.env
AGENT2API_UPDATE_SOURCE_URL=https://updates.example.com
AGENT2API_UPDATE_SOURCE_REPOSITORY=self-hosted/agent2api
```

- 地址必须是不带查询串、锚点与账号信息的 **HTTPS** 地址；只有本机回环（`localhost` / `127.0.0.1` / `::1`）允许 HTTP，方便本机联调。
- 仓库标识需与更新源后端的 `UPDATE_SOURCE_REPOSITORY` 一致，默认都是 `self-hosted/agent2api`。
- **systemd 一键更新**：升级程序单独读取 `/etc/agent2api/updater.env`，要把同样的两个变量也写进去，否则一键更新仍会去官网取校验值并因版本 / 仓库不匹配而失败。
- **Docker 容器**：把变量加到 Compose 的 `environment` 后重启容器；容器内「下载并更新」不需要额外配置。
- 设置后，软件版本检查、安装包下载、校验值获取都只访问自建源，不再访问官方 CDN / GitHub API；清空变量后恢复官方源。
- 若网关前面有更新代理，仍可在「更新设置」中选择代理。

客户端需要包含自建更新源支持（`AGENT2API_UPDATE_SOURCE_URL` 相关实现）。旧版本客户端不识别该变量，仍会查官网。

## 清单格式（后端自动生成）

`GET /releases.json`：

```json
{
  "schema": 1,
  "repository": "self-hosted/agent2api",
  "generatedAt": "2026-12-29T10:00:00.000Z",
  "releases": [
    {
      "tag_name": "v3.7.0",
      "name": "3.7.0",
      "body": "更新说明",
      "created_at": "...",
      "published_at": "...",
      "html_url": "https://updates.example.com/",
      "draft": false,
      "prerelease": false,
      "assets": [
        {
          "name": "agent2api-server-linux-amd64.tar.gz",
          "browser_download_url": "https://updates.example.com/downloads/self-hosted/agent2api/v3.7.0/agent2api-server-linux-amd64.tar.gz",
          "size": 12345678,
          "digest": "sha256:…"
        }
      ]
    }
  ]
}
```

`GET /app.json` 提供强制更新策略（与官网 `app.json` 同结构：`schema: 1`、`app.repo`、`app.forceUpdate.stable/beta`，规则字段 `minimumVersion` / `targetVersion` / `message`）；后台的「强制更新策略」表单可直接设置，留空即不强制。

下载地址形如 `{公开地址}/downloads/{owner}/{repo}/{tag}/{name}`，文件带 `ETag`，支持 `Range` 与 `HEAD`。

## HTTP 接口

| 方法 | 路径 | 鉴权 | 说明 |
|---|---|---|---|
| `GET` | `/releases.json`、`/app.json` | 否 | 客户端清单 / 强制更新策略 |
| `GET` | `/downloads/...` | 否 | 下载已上传的文件（支持 Range / HEAD） |
| `GET` | `/`、`/admin` | 否 | 公开下载页 / 发布后台 |
| `GET` | `/healthz` | 否 | 健康检查 |
| `GET` | `/api/admin/releases` | 是 | 列出所有版本（含草稿与校验值） |
| `POST` | `/api/admin/releases` | 是 | 创建 / 更新草稿：`{"version":"3.8.0","notes":"...","name":"..."}` |
| `PUT` | `/api/admin/releases/{tag}/assets/{name}` | 是 | 请求体为文件原始字节；流式上传并计算 SHA-256 |
| `POST` | `/api/admin/releases/{tag}/publish` | 是 | 发布（至少有一个包） |
| `POST` | `/api/admin/releases/{tag}/unpublish` | 是 | 撤回为草稿（从清单移除，保留包） |
| `DELETE` | `/api/admin/releases/{tag}` | 是 | 删除草稿及其文件 |
| `GET` / `PUT` | `/api/admin/app` | 是 | 读取 / 保存强制更新策略 |

鉴权头示例：`curl -H "X-Update-Token: $UPDATE_SOURCE_TOKEN" https://updates.example.com/api/admin/releases`。已发布的版本禁止直接替换文件或删除，必须先撤回。

脚本上传示例：

```bash
BASE=https://updates.example.com
TOKEN="$UPDATE_SOURCE_TOKEN"

curl -fsS -X POST "$BASE/api/admin/releases" \
  -H "X-Update-Token: $TOKEN" -H 'Content-Type: application/json' \
  -d '{"version":"3.8.0","notes":"## 核心更新\n\n1. 新增：…"}'

curl -fsS -X PUT "$BASE/api/admin/releases/v3.8.0/assets/agent2api-server-linux-amd64.tar.gz" \
  -H "X-Update-Token: $TOKEN" -H 'Content-Type: application/octet-stream' \
  --data-binary @agent2api-server-linux-amd64.tar.gz

curl -fsS -X POST "$BASE/api/admin/releases/v3.8.0/publish" -H "X-Update-Token: $TOKEN"
```

## 反向代理与 systemd

示例单元见 `agent2api-update-source.service`。部署步骤（以 `/opt/agent2api-update-source` 为例）：

```bash
sudo useradd --system --home /var/lib/agent2api-update-source --shell /usr/sbin/nologin agent2api-update
sudo install -d -m 0755 /opt/agent2api-update-source
sudo install -d -m 0750 -o agent2api-update -g agent2api-update /var/lib/agent2api-update-source
sudo cp -r server.mjs public package.json /opt/agent2api-update-source/
sudo install -m 0644 update-source/agent2api-update-source.service /etc/systemd/system/
sudo install -m 0600 /dev/null /etc/agent2api-update-source.env
sudoedit /etc/agent2api-update-source.env   # 写入 UPDATE_SOURCE_TOKEN、UPDATE_SOURCE_PUBLIC_URL、
                                            # UPDATE_SOURCE_DATA_DIR=/var/lib/agent2api-update-source 等
sudo systemctl daemon-reload
sudo systemctl enable --now agent2api-update-source
```

Nginx 反代要点（上传大文件，必须关闭请求体缓冲并放宽超时）：

```nginx
server {
    listen 443 ssl;
    server_name updates.example.com;
    client_max_body_size 600m;

    location / {
        proxy_pass http://127.0.0.1:8790;
        proxy_request_buffering off;
        proxy_read_timeout 600s;
        proxy_send_timeout 600s;
    }
}
```

若代理层限制请求体或超时，上传会在代理处失败；后端本身按 `UPDATE_SOURCE_MAX_UPLOAD_BYTES` 拒绝超限文件并返回 413。

## 测试

```bash
cd update-source
npm test
```

测试覆盖：未授权拒绝、草稿 / 发布 / 撤回 / 删除、上传与 SHA-256、清单字段、下载与 Range / HEAD、超限上传、非法版本号与文件名、路径穿越拒绝、强制更新策略读写。
