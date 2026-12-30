use std::time::Duration;

use serde_json::Value;

use crate::server::core::egress;

use super::{client, UpdateError};

pub const ORIGIN: &str = "https://agent2api.dev";
pub const GITHUB_ORIGIN: &str = "https://github.com";
pub const GITHUB_API_ORIGIN: &str = "https://api.github.com";
pub const RELEASE_REPOSITORY: &str = "laoa12143196/NaT-fandai";
pub const API_BASE: &str = "https://api.github.com";
pub const PLUGIN_BASE: &str = "https://agent2api.dev/api/plugins";
pub const CDN_ORIGIN: &str = "https://cdn.agent2api.dev";
pub const CDN_FEEDS_BASE: &str = "https://cdn.agent2api.dev/agent2api/feeds";
pub const CDN_APP_INDEX_URL: &str = "https://cdn.agent2api.dev/agent2api/feeds/updates/app.json";
pub const CDN_RELEASES_URL: &str = "https://cdn.agent2api.dev/agent2api/feeds/updates/releases.json";
pub const CDN_PLUGIN_CATALOG_URL: &str = "https://cdn.agent2api.dev/agent2api/feeds/plugins/catalog.json";
pub const CDN_COMMUNITY_WASM_CATALOG_URL: &str = "https://cdn.agent2api.dev/agent2api/feeds/plugins/community-wasm.json";
pub const API_COMMUNITY_WASM_CATALOG_URL: &str = "https://agent2api.dev/api/plugins/community-wasm/catalog";
pub const CDN_COMMUNITY_PLUGINS_CATALOG_URL: &str = "https://cdn.agent2api.dev/agent2api/feeds/plugins/community-plugins.json";
pub const API_COMMUNITY_PLUGINS_CATALOG_URL: &str = "https://agent2api.dev/api/plugins/community-plugins/catalog";
pub const CDN_COMMUNITY_CATALOG_URL: &str = "https://cdn.agent2api.dev/agent2api/feeds/community/catalog.json";
pub const CDN_COMMUNITY_DISTRIBUTION_URL: &str = "https://cdn.agent2api.dev/agent2api/feeds/community/distribution.json";
pub const CDN_COMMUNITY_REGISTRY_URL: &str = "https://cdn.agent2api.dev/agent2api/feeds/community/registry.json";
pub const CDN_UPSTREAM_VERSIONS_URL: &str = "https://cdn.agent2api.dev/agent2api/feeds/providers/upstream-versions.json";
pub const API_UPSTREAM_VERSIONS_URL: &str = "https://agent2api.dev/api/providers/upstream-versions";
pub const CDN_MODELS_METADATA_URL: &str = "https://cdn.agent2api.dev/agent2api/feeds/providers/models-metadata.json";
pub const API_MODELS_METADATA_URL: &str = "https://agent2api.dev/api/providers/models-metadata";
pub const CDN_MODELS_CATALOG_URL: &str = "https://cdn.agent2api.dev/agent2api/feeds/providers/models-catalog.json";
pub const API_MODELS_CATALOG_URL: &str = "https://agent2api.dev/api/providers/models-catalog";

/// 自建更新源未设置仓库标识时的默认值，需与 update-source 后端的默认配置一致。
const DEFAULT_CUSTOM_REPOSITORY: &str = "self-hosted/agent2api";

pub struct JsonResponse {
    pub value: Value,
    pub status: reqwest::StatusCode,
}

fn is_sha256_hex(value: &str) -> bool {
    value.len() == 64 && value.bytes().all(|byte| byte.is_ascii_hexdigit())
}

fn decoded_segments(url: &url::Url) -> Option<Vec<String>> {
    url.path_segments().map(|segments| {
        segments
            .map(|part| percent_decode_segment(part))
            .collect::<Option<Vec<_>>>()
    })?
}

fn percent_decode_segment(value: &str) -> Option<String> {
    let bytes = value.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut idx = 0;
    while idx < bytes.len() {
        if bytes[idx] == b'%' {
            let hi = (*bytes.get(idx + 1)? as char).to_digit(16)?;
            let lo = (*bytes.get(idx + 2)? as char).to_digit(16)?;
            out.push((hi * 16 + lo) as u8);
            idx += 3;
        } else {
            out.push(bytes[idx]);
            idx += 1;
        }
    }
    String::from_utf8(out).ok()
}

fn is_loopback_host(host: &url::Host<&str>) -> bool {
    match host {
        url::Host::Domain(name) => *name == "localhost",
        url::Host::Ipv4(ip) => ip.is_loopback(),
        url::Host::Ipv6(ip) => ip.is_loopback(),
    }
}

/// 部署级自建更新源根地址（`AGENT2API_UPDATE_SOURCE_URL`）；空或未设置表示继续使用官方源。
/// 公网必须 https；只有本机回环地址允许 http（便于测试 / 本机反代）。
pub fn custom_source_base() -> Option<String> {
    let raw = std::env::var("AGENT2API_UPDATE_SOURCE_URL").ok()?;
    let trimmed = raw.trim().trim_end_matches('/');
    if trimmed.is_empty() {
        return None;
    }
    let url = url::Url::parse(trimmed).ok()?;
    let https = url.scheme() == "https";
    let loopback_http = url.scheme() == "http" && url.host().is_some_and(|host| is_loopback_host(&host));
    if !(https || loopback_http)
        || !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return None;
    }
    Some(trimmed.to_string())
}

/// 是否显式配置了自建更新源（即便地址写错也算，调用方应报错而不是悄悄回退官网）。
pub fn custom_source_configured() -> bool {
    std::env::var("AGENT2API_UPDATE_SOURCE_URL")
        .ok()
        .is_some_and(|value| !value.trim().is_empty())
}

fn valid_repo_slug(value: &str) -> bool {
    let mut parts = value.split('/');
    let (Some(owner), Some(repo), None) = (parts.next(), parts.next(), parts.next()) else {
        return false;
    };
    [owner, repo].iter().all(|part| {
        !part.is_empty()
            && *part != "."
            && *part != ".."
            && part
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-' | b'.'))
    })
}

/// 自建源清单里的 `repository`（与 `AGENT2API_UPDATE_SOURCE_REPOSITORY` 对齐）。
pub fn custom_source_repository() -> String {
    std::env::var("AGENT2API_UPDATE_SOURCE_REPOSITORY")
        .ok()
        .map(|value| value.trim().to_string())
        .filter(|value| valid_repo_slug(value))
        .unwrap_or_else(|| DEFAULT_CUSTOM_REPOSITORY.to_string())
}

pub fn custom_source_url(file: &str) -> Option<String> {
    custom_source_base().map(|base| format!("{base}/{file}"))
}

/// 供界面与状态缓存标识「更新来自哪里」。
pub fn update_source_key() -> &'static str {
    if custom_source_configured() { "self-hosted" } else { "website" }
}

pub fn app_index_url() -> String {
    custom_source_url("app.json").unwrap_or_else(|| CDN_APP_INDEX_URL.to_string())
}

/// 若 `value` 位于自建源 `base` 之下，返回去掉 base 后的路径（以 `/` 开头）。
fn custom_relative_path(value: &str, base: &str) -> Option<String> {
    let url = url::Url::parse(value).ok()?;
    let base_url = url::Url::parse(base).ok()?;
    if url.origin() != base_url.origin()
        || !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return None;
    }
    let base_path = base_url.path().trim_end_matches('/');
    if base_path.is_empty() {
        return Some(url.path().to_string());
    }
    if url.path() == base_path {
        return Some("/".to_string());
    }
    let rest = url.path().strip_prefix(base_path)?;
    rest.starts_with('/').then(|| rest.to_string())
}

fn custom_path_segments(value: &str, base: &str) -> Option<Vec<String>> {
    let relative = custom_relative_path(value, base)?;
    relative
        .split('/')
        .filter(|part| !part.is_empty())
        .map(percent_decode_segment)
        .collect()
}

/// 解析自建源下载地址：`{base}/downloads/{owner}/{repo}/{tag}/{name}`。
pub fn parse_custom_installer_url(value: &str, base: &str) -> Option<InstallerTarget> {
    let parts = custom_path_segments(value, base)?;
    let parts: Vec<&str> = parts.iter().map(String::as_str).collect();
    let [downloads, owner, repo, tag, name] = parts.as_slice() else {
        return None;
    };
    if *downloads != "downloads"
        || !valid_repo_part(owner)
        || !valid_repo_part(repo)
        || !valid_path_component(tag)
        || !valid_path_component(name)
    {
        return None;
    }
    Some(InstallerTarget {
        repository: format!("{owner}/{repo}"),
        tag: tag.to_string(),
        name: name.to_string(),
        cdn_sha256: None,
    })
}

fn is_github_release_repo(owner: &str, repo: &str) -> bool {
    format!("{owner}/{repo}") == RELEASE_REPOSITORY
}

fn is_github_repo_path(path: &str, prefix: &str) -> bool {
    path == prefix || path.starts_with(&format!("{prefix}/"))
}

pub fn trusted_url(value: &str) -> bool {
    if let Some(base) = custom_source_base() {
        if custom_relative_path(value, &base).is_some() {
            return true;
        }
    }
    url::Url::parse(value).is_ok_and(|url| {
        let origin = url.origin().ascii_serialization();
        let github_path = if origin == GITHUB_ORIGIN {
            format!("/{RELEASE_REPOSITORY}/releases")
        } else if origin == GITHUB_API_ORIGIN {
            format!("/repos/{RELEASE_REPOSITORY}/releases")
        } else {
            String::new()
        };
        let github_allowed = !github_path.is_empty() && is_github_repo_path(url.path(), &github_path);
        let allowed_origin = github_allowed || origin == ORIGIN
            || (origin == CDN_ORIGIN && (url.path().starts_with("/agent2api/") || url.path().starts_with("/advertisements/")));
        allowed_origin
            && url.username().is_empty()
            && url.password().is_none()
            && url.fragment().is_none()
    })
}

pub fn api_url(value: &str) -> bool {
    if let Some(base) = custom_source_base() {
        if let Some(relative) = custom_relative_path(value, &base) {
            return relative == "/app.json" || relative == "/releases.json";
        }
    }
    trusted_url(value) && url::Url::parse(value).is_ok_and(|url| {
        let origin = url.origin().ascii_serialization();
        if origin == GITHUB_API_ORIGIN {
            let prefix = format!("/repos/{RELEASE_REPOSITORY}/releases");
            is_github_repo_path(url.path(), &prefix)
                && (url.query().is_none() || url.query() == Some("per_page=30"))
        } else if origin == ORIGIN {
            url.path().starts_with("/api/updates/")
                || url.path().starts_with("/api/plugins/")
                || url.path().starts_with("/api/providers/")
        } else if origin == CDN_ORIGIN {
            url.path().starts_with("/agent2api/feeds/") && url.query().is_none()
        } else {
            false
        }
    })
}

fn github_release_download_url(url: &url::Url) -> bool {
    let origin = url.origin().ascii_serialization();
    if origin == GITHUB_ORIGIN {
        let Some(parts) = decoded_segments(url) else { return false; };
        let list = parts.iter().map(String::as_str).collect::<Vec<_>>();
        return matches!(list.as_slice(), [owner, repo, "releases", "download", tag, name]
            if is_github_release_repo(*owner, *repo) && valid_path_component(tag) && valid_path_component(name))
            && url.query().is_none();
    }
    if origin == "https://release-assets.githubusercontent.com" || origin == "https://objects.githubusercontent.com" {
        return url.scheme() == "https" && url.username().is_empty() && url.password().is_none() && url.fragment().is_none();
    }
    false
}

pub fn download_url(value: &str) -> bool {
    if let Some(base) = custom_source_base() {
        if parse_custom_installer_url(value, &base).is_some() {
            return true;
        }
    }
    if let Ok(url) = url::Url::parse(value) {
        if github_release_download_url(&url) { return true; }
    }
    trusted_url(value) && url::Url::parse(value).is_ok_and(|url| {
        let origin = url.origin().ascii_serialization();
        let valid_path = if origin == ORIGIN {
            url.path().starts_with("/downloads/")
        } else if origin == CDN_ORIGIN {
            url.path().starts_with("/agent2api/installers/") || url.path().starts_with("/agent2api/plugins/")
        } else {
            false
        };
        valid_path && url.query().is_none()
    })
}

pub fn plugin_download_url(value: &str) -> bool {
    trusted_url(value) && url::Url::parse(value).is_ok_and(|url| {
        let origin = url.origin().ascii_serialization();
        let valid_path = (origin == ORIGIN && url.path().starts_with("/downloads/plugins/"))
            || (origin == CDN_ORIGIN && url.path().starts_with("/agent2api/plugins/"));
        valid_path && url.query().is_none()
    })
}

pub fn community_wasm_download_url(value: &str) -> bool {
    trusted_url(value) && url::Url::parse(value).is_ok_and(|url| {
        url.origin().ascii_serialization() == ORIGIN
            && url.path() == "/api/plugins/community-wasm/download"
    })
}

pub fn community_plugins_download_url(value: &str) -> bool {
    trusted_url(value) && url::Url::parse(value).is_ok_and(|url| {
        url.origin().ascii_serialization() == ORIGIN
            && matches!(
                url.path(),
                "/api/plugins/community-plugins/download" | "/api/plugins/community-wasm/download"
            )
    })
}

pub fn release_page(value: &str) -> String {
    if let Some(base) = custom_source_base() {
        if custom_relative_path(value, &base).is_some() {
            return value.to_string();
        }
    }
    if url::Url::parse(value).is_ok_and(|url| {
        let origin = url.origin().ascii_serialization();
        let github_release = origin == GITHUB_ORIGIN
            && url.path().starts_with(&format!("/{RELEASE_REPOSITORY}/releases/"))
            && url.username().is_empty() && url.password().is_none() && url.fragment().is_none();
        (origin == ORIGIN && url.username().is_empty() && url.password().is_none() && url.fragment().is_none()) || github_release
    }) { value.to_string() }
    else if let Some(base) = custom_source_base() { format!("{base}/") }
    else { format!("{ORIGIN}/downloads") }
}

pub fn plugin_url(value: &str, id: &str, tag: &str, name: &str) -> bool {
    if !download_url(value) || id.is_empty() || name.is_empty() { return false; }
    let Ok(url) = url::Url::parse(value) else { return false; };
    if url.origin().ascii_serialization() == CDN_ORIGIN {
        let Some(parts) = decoded_segments(&url) else { return false; };
        return matches!(
            parts.iter().map(String::as_str).collect::<Vec<_>>().as_slice(),
            ["agent2api", "plugins", pid, ptag, hash, pname]
                if *pid == id && *ptag == tag && is_sha256_hex(hash) && *pname == name
        );
    }
    let component = |text: &str| url::form_urlencoded::byte_serialize(text.as_bytes()).collect::<String>();
    url.path() == format!("/downloads/plugins/{}/{}/{}", component(id), component(tag), component(name))
}

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub struct InstallerTarget {
    pub repository: String,
    pub tag: String,
    pub name: String,
    pub cdn_sha256: Option<String>,
}

fn valid_repo_part(part: &str) -> bool {
    !part.is_empty()
        && part != "."
        && part != ".."
        && part.bytes().all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-' | b'.'))
}

fn valid_path_component(part: &str) -> bool {
    !part.is_empty() && part != "." && part != ".." && !part.contains('/') && !part.contains('\\')
}

pub fn parse_installer_url(value: &str) -> Option<InstallerTarget> {
    if let Some(base) = custom_source_base() {
        if let Some(target) = parse_custom_installer_url(value, &base) {
            return Some(target);
        }
    }
    if !download_url(value) {
        return None;
    }
    let url = url::Url::parse(value).ok()?;
    let origin = url.origin().ascii_serialization();
    let parts = decoded_segments(&url)?;
    let (owner, repo, tag, name, cdn_sha256) = if origin == GITHUB_ORIGIN {
        match parts.iter().map(String::as_str).collect::<Vec<_>>().as_slice() {
            [owner, repo, "releases", "download", ptag, pname] if is_github_release_repo(*owner, *repo) => {
                (*owner, *repo, *ptag, *pname, None)
            }
            _ => return None,
        }
    } else if origin == CDN_ORIGIN {
        match parts.iter().map(String::as_str).collect::<Vec<_>>().as_slice() {
            ["agent2api", "installers", owner, repo, ptag, hash, pname] if is_sha256_hex(hash) => {
                (*owner, *repo, *ptag, *pname, Some(hash.to_ascii_lowercase()))
            }
            _ => return None,
        }
    } else if origin == ORIGIN {
        match parts.iter().map(String::as_str).collect::<Vec<_>>().as_slice() {
            ["downloads", owner, repo, ptag, pname] => (*owner, *repo, *ptag, *pname, None),
            _ => return None,
        }
    } else {
        return None;
    };
    if !valid_repo_part(owner) || !valid_repo_part(repo)
        || !valid_path_component(tag) || !valid_path_component(name)
    {
        return None;
    }
    Some(InstallerTarget {
        repository: format!("{owner}/{repo}"),
        tag: tag.to_string(),
        name: name.to_string(),
        cdn_sha256,
    })
}

pub fn release_tag_api_url(repository: &str, tag: &str) -> String {
    let encoded_tag: String = url::form_urlencoded::byte_serialize(tag.as_bytes()).collect();
    format!("{API_BASE}/repos/{repository}/releases/tags/{encoded_tag}")
}

pub fn installer_url(value: &str, repository: &str, tag: &str, name: &str) -> bool {
    parse_installer_url(value).is_some_and(|target| {
        target.repository == repository && target.tag == tag && target.name == name
    })
}

/// 每次跳转均检查官网与资源类型，避免由可信入口跳到外部下载站。
pub async fn request(
    value: &str,
    headers: &[(String, String)],
    timeout_ms: Option<u64>,
) -> Result<reqwest::Response, UpdateError> {
    if !trusted_url(value) { return Err(UpdateError::new("更新只允许访问 NaT反代 官网")); }
    let download = download_url(value);
    let valid: fn(&str) -> bool = if api_url(value) { api_url }
        else if plugin_download_url(value) { plugin_download_url }
        else if download_url(value) { download_url }
        else { trusted_url };
    let mut last_error = "无法连接官网更新服务".to_string();
    for (_, target) in client::resolve_egress_candidates().map_err(UpdateError::new)? {
        let http = egress::resolved_client(target.proxy(), target.system_proxy(), "", &[]).map_err(UpdateError::new)?;
        let attempt = async {
            let mut target = url::Url::parse(value).map_err(|_| UpdateError::new("官网更新地址无效"))?;
            for _ in 0..10 {
                let mut builder = http.get(target.clone())
                    .header(reqwest::header::USER_AGENT, super::USER_AGENT);
                if download { builder = builder.header(reqwest::header::ACCEPT_ENCODING, "identity"); }
                if let Some(ms) = timeout_ms { builder = builder.timeout(Duration::from_millis(ms)); }
                for (name, value) in headers {
                    if !name.eq_ignore_ascii_case("authorization") {
                        builder = builder.header(name.as_str(), value.as_str());
                    }
                }
                let response = tokio::time::timeout(Duration::from_secs(12), builder.send()).await
                    .map_err(|_| UpdateError::new("连接官网更新服务超时"))?
                    .map_err(|error| UpdateError::new(format!("无法连接官网更新服务：{}", egress::describe_error_detail(&error))))?;
                if !response.status().is_redirection() { return Ok(response); }
                let location = response.headers().get(reqwest::header::LOCATION).and_then(|value| value.to_str().ok())
                    .ok_or_else(|| UpdateError::new("官网更新跳转缺少地址"))?;
                let next = target.join(location).map_err(|_| UpdateError::new("官网更新跳转地址无效"))?;
                if !valid(next.as_str()) { return Err(UpdateError::new("官网更新请求跳转到未允许的地址")); }
                target = next;
            }
            Err(UpdateError::new("官网更新跳转次数过多"))
        };
        let result = tokio::time::timeout(Duration::from_millis(timeout_ms.unwrap_or(120_000)), attempt).await
            .unwrap_or_else(|_| Err(UpdateError::new("连接官网更新服务超时")));
        match result {
            Ok(response) if !response.status().is_server_error() => return Ok(response),
            Ok(response) => last_error = format!("官网更新服务返回 HTTP {}", response.status().as_u16()),
            Err(error) => last_error = error.message,
        }
    }
    Err(UpdateError::new(last_error))
}

pub async fn fetch_bytes(value: &str, limit: usize) -> Result<Vec<u8>, UpdateError> {
    if !trusted_url(value) || !url::Url::parse(value).is_ok_and(|url| {
        let origin = url.origin().ascii_serialization();
        if origin == ORIGIN {
            url.path().starts_with("/plugin-assets/") || url.path().starts_with("/api/media/")
        } else if origin == CDN_ORIGIN {
            (url.path().starts_with("/advertisements/") || url.path().starts_with("/agent2api/community-icons/"))
                && url.query().is_none()
        } else {
            false
        }
    }) { return Err(UpdateError::new("官网插件图标地址无效")); }
    let response = request(value, &[], Some(8_000)).await?;
    if !response.status().is_success() { return Err(UpdateError::new("官网插件图标不可用")); }
    read_bytes(response, limit, 8_000).await
}

async fn read_bytes(mut response: reqwest::Response, limit: usize, timeout_ms: u64) -> Result<Vec<u8>, UpdateError> {
    tokio::time::timeout(Duration::from_millis(timeout_ms), async {
        if response.content_length().is_some_and(|size| size > limit as u64) {
            return Err(UpdateError::new("官网更新信息过大"));
        }
        let mut bytes = Vec::new();
        while let Some(chunk) = response.chunk().await.map_err(|_| UpdateError::new("读取官网更新信息失败"))? {
            if bytes.len().saturating_add(chunk.len()) > limit { return Err(UpdateError::new("官网更新信息过大")); }
            bytes.extend_from_slice(&chunk);
        }
        Ok(bytes)
    }).await.map_err(|_| UpdateError::new("读取官网更新信息超时"))?
}

pub async fn fetch_json_limit(value: &str, timeout_ms: u64, limit: usize) -> Result<JsonResponse, UpdateError> {
    if !api_url(value) { return Err(UpdateError::new("官网更新地址无效")); }
    let headers = vec![("Accept".to_string(), "application/json".to_string())];
    let response = request(value, &headers, Some(timeout_ms)).await?;
    let status = response.status();
    if !status.is_success() { return Ok(JsonResponse { status, value: Value::Null }); }
    if !response.headers().get(reqwest::header::CONTENT_TYPE).and_then(|value| value.to_str().ok())
        .is_some_and(|value| value.starts_with("application/json")) {
        return Err(UpdateError::new("官网更新信息不是 JSON"));
    }
    let bytes = read_bytes(response, limit, timeout_ms).await?;
    let value = serde_json::from_slice(&bytes).map_err(|_| UpdateError::new("官网更新信息格式无效"))?;
    Ok(JsonResponse { value, status })
}

pub async fn fetch_json(value: &str, timeout_ms: u64) -> Result<JsonResponse, UpdateError> {
    fetch_json_limit(value, timeout_ms, 4 * 1024 * 1024).await
}

pub async fn fetch_json_with_fallback(
    primary_cdn_url: &str,
    fallback_api_url: &str,
    timeout_ms: u64,
) -> Result<JsonResponse, UpdateError> {
    if let Ok(response) = fetch_json(primary_cdn_url, timeout_ms).await {
        if response.status.is_success() {
            return Ok(response);
        }
    }
    fetch_json(fallback_api_url, timeout_ms).await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn plugin_download_url_matches_official_and_cdn_plugin_paths_only() {
        assert!(plugin_download_url(
            "https://cdn.agent2api.dev/agent2api/plugins/agent2api-task-newapi-login-checkin/task-newapi-login-checkin-v1.0.0-beta.1/0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef/agent2api-task-newapi-login-checkin-1.0.0-beta.1-task-script.zip"
        ));
        assert!(plugin_download_url(
            "https://agent2api.dev/downloads/plugins/agent2api-task-newapi-login-checkin/task-newapi-login-checkin-v1.0.0-beta.1/agent2api-task-newapi-login-checkin-1.0.0-beta.1-task-script.zip"
        ));
        assert!(!plugin_download_url(
            "https://cdn.agent2api.dev/agent2api/installers/aimod-cc/Agent2API/v3.6.0/abc/app.dmg"
        ));
        assert!(!plugin_download_url(
            "https://agent2api.dev/plugin-assets/demo.png"
        ));
        assert!(!plugin_download_url(
            "https://cdn.agent2api.dev/advertisements/banner.png"
        ));
        assert!(!plugin_download_url(
            "https://agent2api.dev/downloads/plugins/demo/v1/demo.zip?foo=1"
        ));
        assert!(!plugin_download_url(
            "https://example.com/downloads/plugins/demo/v1/demo.zip"
        ));
    }

    #[test]
    fn parse_installer_url_supports_cdn_and_website_downloads_uniformly() {
        let hash = "b3992422bdf545d629f9cb43ea943b605f87eb12e0185375de946ec58bf5d26f";
        let cdn = format!(
            "https://cdn.agent2api.dev/agent2api/installers/Agent2Builder/agent2api-releases/v3.6.10/{hash}/Agent2API_3.6.10_x64-setup.exe"
        );
        let site = "https://agent2api.dev/downloads/Agent2Builder/agent2api-releases/v3.6.10/Agent2API_3.6.10_x64-setup.exe";

        let cdn_target = parse_installer_url(&cdn).expect("cdn url should parse");
        assert_eq!(cdn_target.repository, "Agent2Builder/agent2api-releases");
        assert_eq!(cdn_target.tag, "v3.6.10");
        assert_eq!(cdn_target.name, "Agent2API_3.6.10_x64-setup.exe");
        assert_eq!(cdn_target.cdn_sha256.as_deref(), Some(hash));

        let site_target = parse_installer_url(site).expect("website download url should parse");
        assert_eq!(site_target.repository, cdn_target.repository);
        assert_eq!(site_target.tag, cdn_target.tag);
        assert_eq!(site_target.name, cdn_target.name);
        assert_eq!(site_target.cdn_sha256, None);

        assert!(installer_url(
            "https://agent2api.dev/downloads/Agent2Builder/agent2api-releases/v3.6.10%2Bbuild1/Agent2API_3.6.10_x64-setup.exe",
            "Agent2Builder/agent2api-releases",
            "v3.6.10+build1",
            "Agent2API_3.6.10_x64-setup.exe",
        ));
        assert!(parse_installer_url(
            "https://agent2api.dev/downloads/Agent2Builder/agent2api-releases/v3.6.10/file%2Fevil.exe"
        ).is_none());
        assert!(parse_installer_url(
            "https://agent2api.dev/downloads/Agent2Builder/agent2api-releases/..%2F/file.exe"
        ).is_none());
    }

    #[test]
    fn parse_custom_installer_url_accepts_base_path_and_rejects_escape() {
        let base = "https://updates.example.com/agent2api";
        let url = "https://updates.example.com/agent2api/downloads/self-hosted/agent2api/v3.7.0/agent2api-server-linux-x86_64.tar.gz";
        let target = parse_custom_installer_url(url, base).expect("custom url should parse");
        assert_eq!(target.repository, "self-hosted/agent2api");
        assert_eq!(target.tag, "v3.7.0");
        assert_eq!(target.name, "agent2api-server-linux-x86_64.tar.gz");
        assert_eq!(target.cdn_sha256, None);
        assert_eq!(
            custom_relative_path(url, base).as_deref(),
            Some("/downloads/self-hosted/agent2api/v3.7.0/agent2api-server-linux-x86_64.tar.gz")
        );

        // 不同源 / 不同前缀 / 不存在下载路径段 / 编码斜杠都必须拒绝
        assert!(parse_custom_installer_url(
            "https://evil.example.com/agent2api/downloads/a/b/v1/x",
            base
        )
        .is_none());
        assert!(parse_custom_installer_url(
            "https://updates.example.com/agent2api2/downloads/a/b/v1/x",
            base
        )
        .is_none());
        assert!(parse_custom_installer_url(
            "https://updates.example.com/agent2api/files/a/b/v1/x",
            base
        )
        .is_none());
        assert!(parse_custom_installer_url(
            "https://updates.example.com/agent2api/downloads/self-hosted/agent2api/v3.7.0/..%2Fevil",
            base
        )
        .is_none());
        assert!(parse_custom_installer_url(
            "https://updates.example.com/agent2api/downloads/self-hosted/agent2api/v3.7.0/x?cache=1",
            base
        )
        .is_none());
    }

    #[test]
    fn github_release_urls_and_api_are_trusted_for_nat_fandai_repository() {
        let asset = "https://github.com/laoa12143196/NaT-fandai/releases/download/v3.7.8/NaT._3.7.8_x64-setup.exe";
        let target = parse_installer_url(asset).expect("github release asset should parse");
        assert_eq!(target.repository, "laoa12143196/NaT-fandai");
        assert_eq!(target.tag, "v3.7.8");
        assert_eq!(target.name, "NaT._3.7.8_x64-setup.exe");
        assert!(installer_url(
            asset,
            "laoa12143196/NaT-fandai",
            "v3.7.8",
            "NaT._3.7.8_x64-setup.exe",
        ));
        assert!(download_url("https://release-assets.githubusercontent.com/github-production-release-asset/x?sig=1"));
        assert!(!download_url("https://github.com/other/repo/releases/download/v1.0.0/app.exe"));

        assert!(api_url("https://api.github.com/repos/laoa12143196/NaT-fandai/releases/latest"));
        assert!(api_url("https://api.github.com/repos/laoa12143196/NaT-fandai/releases?per_page=30"));
        assert!(api_url("https://api.github.com/repos/laoa12143196/NaT-fandai/releases/tags/v3.7.8"));
        assert!(!api_url("https://api.github.com/repos/laoa12143196/NaT-fandai/releases?per_page=30&page=2"));
        assert_eq!(
            release_page("https://github.com/laoa12143196/NaT-fandai/releases/tag/v3.7.8"),
            "https://github.com/laoa12143196/NaT-fandai/releases/tag/v3.7.8"
        );
    }
}
