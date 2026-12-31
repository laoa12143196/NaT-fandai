//! 桌面壳的本机管理会话，与网页管理员登录和模型 Key 相互独立。
//!
//! 本机会话凭证保存在进程内；应用启动时先恢复 7 天内的“记住登录”状态，
//! 否则处于锁定状态，必须通过登录页校验管理员账号并调用 `unlock`。
//! 发送管理请求前校验服务端的会话状态，缺失、过期或被撤销时自动重建。

use std::sync::{atomic::{AtomicBool, AtomicU64, Ordering}, Mutex, OnceLock};

use serde_json::Value;
use tauri::{AppHandle, Emitter};

use crate::server::access::{self, local_session::Session};
use crate::settings::{self, PanelSession};

static SESSION: Mutex<Option<Session>> = Mutex::new(None);
static UNLOCKED: AtomicBool = AtomicBool::new(false);
static REVISION: AtomicU64 = AtomicU64::new(0);
static APP: OnceLock<AppHandle> = OnceLock::new();
const RENEW_AHEAD_MS: i64 = 2 * 60 * 1000;
/// 记住登录的有效期：7 天。
const REMEMBER_TTL_MS: i64 = 7 * 24 * 60 * 60 * 1000;

pub(crate) fn revision() -> u64 {
    REVISION.load(Ordering::Acquire)
}

/// 登录闸门：只有当前进程通过登录页验证后才为 true。
pub fn is_unlocked() -> bool {
    UNLOCKED.load(Ordering::Acquire)
}

pub(crate) fn initialize(app: &AppHandle) {
    let _ = APP.set(app.clone());
}

fn changed() {
    REVISION.fetch_add(1, Ordering::AcqRel);
    if let Some(app) = APP.get() {
        let _ = app.emit("management-session-changed", ());
    }
}

fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|duration| duration.as_millis() as i64)
        .unwrap_or(0)
}

fn ensure_session() -> Result<Session, String> {
    if !is_unlocked() {
        return Err("请先登录管理面板".to_string());
    }
    let mut current = SESSION.lock().map_err(|_| "本机管理会话状态不可用".to_string())?;
    if crate::startup::phase() == "stopped" {
        return Err("本地网关正在退出，无法建立管理会话".to_string());
    }
    if let Some(session) = current.as_ref() {
        if session.expires_at > now_ms().saturating_add(RENEW_AHEAD_MS)
            && access::local_session::valid(&session.access_token)
        {
            return Ok(session.clone());
        }
    }
    // 并发请求共用这把锁，只有一个调用负责重新签发。
    let issued = access::local_session::issue()?;
    if let Some(previous) = current.replace(issued.clone()) {
        access::local_session::revoke(&previous.access_token);
    }
    drop(current);
    changed();
    Ok(issued)
}

/// 登录验证通过后解锁本机管理会话，并立即签发/复用它。
pub fn unlock() -> Result<(), String> {
    let was_unlocked = UNLOCKED.swap(true, Ordering::AcqRel);
    match ensure_session() {
        Ok(_) => {
            if !was_unlocked {
                changed();
            }
            Ok(())
        }
        Err(error) => {
            if !was_unlocked {
                UNLOCKED.store(false, Ordering::Release);
            }
            Err(error)
        }
    }
}

/// 只清当前进程内的本机会话（退出程序 / 重启后端时调用）。
///
/// 不碰设置里的“记住登录”密文：正常关闭后 7 天内再次打开仍应免登录。
pub fn clear() {
    let was_unlocked = UNLOCKED.swap(false, Ordering::AcqRel);
    let cleared = if let Ok(mut current) = SESSION.lock() {
        if let Some(session) = current.take() {
            access::local_session::revoke(&session.access_token);
            true
        } else { false }
    } else { false };
    if cleared || was_unlocked { changed(); }
}

// ── 7 天记住登录 ────────────────────────────────────────────

fn seal_token(plain: &str) -> Result<String, String> {
    if plain.is_empty() {
        return Ok(String::new());
    }
    agent2api_server::server::core::crypto::seal(
        plain.as_bytes(),
        agent2api_server::server::core::crypto::SecretScope::DesktopConnections,
    )
}

fn open_token(stored: &str) -> String {
    if stored.is_empty() {
        return String::new();
    }
    agent2api_server::server::core::crypto::open(
        stored,
        agent2api_server::server::core::crypto::SecretScope::DesktopConnections,
    )
    .ok()
    .and_then(|bytes| String::from_utf8(bytes).ok())
    .unwrap_or_default()
}

fn expiry_from_ttl(expires_in: i64) -> i64 {
    if expires_in <= 0 {
        0
    } else {
        now_ms().saturating_add(expires_in.saturating_mul(1000))
    }
}

fn write_remembered(
    access_token: &str,
    refresh_token: &str,
    expires_in: i64,
    remember_until: i64,
) -> Result<(), String> {
    let mut current = settings::load();
    current.panel_session = PanelSession {
        access: seal_token(access_token)?,
        refresh: seal_token(refresh_token)?,
        expires_at: expiry_from_ttl(expires_in),
        remember_until,
    };
    settings::save(&current)
}

/// 登录成功后写入 7 天记住登录状态（令牌加密落盘）。
pub fn remember(access_token: &str, refresh_token: &str, expires_in: i64) -> Result<(), String> {
    if access_token.is_empty() || refresh_token.is_empty() {
        return Err("登录会话令牌为空".to_string());
    }
    let remember_until = now_ms().saturating_add(REMEMBER_TTL_MS);
    write_remembered(access_token, refresh_token, expires_in, remember_until)
}

fn clear_persisted() -> Result<(), String> {
    let mut current = settings::load();
    if current.panel_session == PanelSession::default() {
        return Ok(());
    }
    current.panel_session = PanelSession::default();
    settings::save(&current)
}

/// 启动时尝试恢复 7 天内的记住登录状态。
///
/// 先在服务端会话表里确认已保存的 access；过期则用 refresh 轮换一组新令牌并
/// 重新加密保存。只有服务端确认仍然有效才解锁，撤销 / 重置 / 过期都会回登录页。
pub fn restore_remembered() -> bool {
    let stored = settings::load().panel_session;
    if !stored.is_present() {
        return false;
    }
    if stored.remember_until <= now_ms() {
        let _ = clear_persisted();
        return false;
    }
    let access_token = open_token(&stored.access);
    let refresh_token = open_token(&stored.refresh);
    if !access_token.is_empty() && access::session_token_valid(&access_token) {
        return unlock().is_ok();
    }
    if refresh_token.is_empty() {
        let _ = clear_persisted();
        return false;
    }
    let Some(issued) = access::rotate_session_token(&refresh_token) else {
        let _ = clear_persisted();
        return false;
    };
    if write_remembered(
        &issued.access_token,
        &issued.refresh_token,
        issued.expires_in,
        stored.remember_until,
    )
    .is_err()
    {
        // 旧 refresh 已被服务端标记轮换；保存不了新令牌就清掉，避免下次重放。
        let _ = clear_persisted();
        return false;
    }
    // 解锁失败可能只是启动收尾中的瞬态，不清理刚保存的新令牌。
    unlock().is_ok()
}

/// 显式退出登录：锁定界面、撤销服务端会话，并清除 7 天记住登录状态。
pub fn logout() {
    let stored = settings::load().panel_session;
    let access_token = open_token(&stored.access);
    let refresh_token = open_token(&stored.refresh);
    clear();
    if !access_token.is_empty() || !refresh_token.is_empty() {
        access::revoke_session_tokens(&access_token, &refresh_token);
    }
    if let Err(error) = clear_persisted() {
        crate::server::logging::log(
            "[Security]",
            &format!("⚠️  退出登录时清除记住登录状态失败: {error}"),
        );
    }
}

pub fn ensure_local_access() -> Result<(), String> {
    ensure_session().map(|_| ())
}

pub fn attach(builder: reqwest::RequestBuilder) -> Result<reqwest::RequestBuilder, String> {
    let session = ensure_session()?;
    Ok(builder.header("x-panel-token", session.access_token))
}

pub fn credential_headers() -> Result<serde_json::Map<String, Value>, String> {
    let session = ensure_session()?;
    let mut headers = serde_json::Map::new();
    headers.insert("x-panel-token".to_string(), Value::String(session.access_token));
    Ok(headers)
}

/// 只在明确的管理鉴权失败后调用；不轮换模型 Key 或网页用户的会话。
pub fn recover_rejected(headers: &reqwest::header::HeaderMap) -> Result<bool, String> {
    if !is_unlocked() {
        return Ok(false);
    }
    let rejected = headers.get("x-panel-token").and_then(|value| value.to_str().ok());
    let Some(rejected) = rejected else { return Ok(false) };
    let mut current = SESSION.lock().map_err(|_| "本机管理会话状态不可用".to_string())?;
    if crate::startup::phase() == "stopped" {
        return Err("本地网关正在退出，无法恢复管理会话".to_string());
    }
    if current.as_ref().is_some_and(|session| session.access_token != rejected) {
        return Ok(true);
    }
    if access::local_session::valid(rejected) {
        return Ok(false);
    }
    *current = Some(access::local_session::issue()?);
    drop(current);
    changed();
    Ok(true)
}
