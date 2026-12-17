//! Optional access token (`WEBUI_TOKEN`), server-side sessions and the auth layer.
//!
//! When `WEBUI_TOKEN` is unset or empty the whole module is inert: the layer
//! calls `next.run` for every request and the routing table behaves exactly as
//! it does without auth (trusted-LAN default).  When the variable holds a
//! non-empty string (kept verbatim, never trimmed, never logged) every request
//! must carry credentials except the public allowlist:
//!
//! | request | unauthenticated response |
//! |---|---|
//! | `GET /api/auth/status` | allowed (reports `enabled`/`authenticated`) |
//! | `POST /api/login` | allowed (validates the token, creates a session) |
//! | `GET /login` | allowed (login page, or 302 `/` when already signed in) |
//! | other `/api/*` | `401 {"ok":false,"error":"unauthorized"}` |
//! | `/ws/*` | `401` before the WebSocket upgrade (handshake fails cleanly) |
//! | `GET /` | the login page (200) |
//! | other static paths | `302 /login` for HTML navigations, `401` for assets |
//!
//! Credentials are an opaque session cookie (`webui_session`, HttpOnly,
//! SameSite=Strict, 7-day TTL, in-memory so a restart logs everyone out) or
//! `Authorization: Bearer <token>` for API clients.  Tokens in URL query
//! strings are never accepted.  Token comparison is constant-time over the
//! full byte length; cookies and session ids are never logged.

use std::collections::HashMap;
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, Instant};

use serde_json::{Value, json};
use topcoat::{
    Result,
    context::{Cx, context, try_context},
    router::{
        Body, HeaderMap, HeaderValue, LayerFuture, Next, StatusCode, header,
        request::{headers, method, uri},
        response::Response,
        route,
    },
};

/// Session cookie name and the public routes that never require credentials.
pub const SESSION_COOKIE: &str = "webui_session";
/// Opaque session lifetime (7 days) and the matching `Max-Age`.
pub const SESSION_TTL: Duration = Duration::from_secs(7 * 24 * 60 * 60);
const SESSION_MAX_AGE_SECS: u64 = 7 * 24 * 60 * 60;
/// Upper bound on live sessions; the oldest entry is evicted on overflow.
pub const MAX_SESSIONS: usize = 64;
/// Bytes of entropy in a session id (128 bits, hex encoded to 32 chars).
const SESSION_ID_BYTES: usize = 16;

/// Token + in-memory session store.  Registered on the router context (and on
/// `AppState`) so the layer and the auth handlers share one instance.
pub struct AuthConfig {
    /// `WEBUI_TOKEN`; `None` (unset or empty) disables auth completely.
    token: Option<String>,
    /// Session id -> creation time.  Pruned on every lookup and login.
    sessions: Mutex<HashMap<String, Instant>>,
}

impl AuthConfig {
    /// Builds the config from an optional token; an empty token means disabled.
    pub fn new(token: Option<String>) -> Self {
        Self {
            token: token.filter(|token| !token.is_empty()),
            sessions: Mutex::new(HashMap::new()),
        }
    }

    /// Reads `WEBUI_TOKEN` from the environment (exact value, no trimming).
    pub fn from_env() -> Self {
        Self::new(std::env::var("WEBUI_TOKEN").ok())
    }

    /// Whether requests must authenticate.
    pub fn enabled(&self) -> bool {
        self.token.is_some()
    }

    /// Constant-time token check; always false when auth is disabled.
    pub fn token_matches(&self, candidate: &str) -> bool {
        match &self.token {
            Some(token) => constant_time_eq(token.as_bytes(), candidate.as_bytes()),
            None => false,
        }
    }

    /// Whether the request may proceed: auth disabled, valid session cookie or
    /// valid bearer token.
    pub fn authorize(&self, request_headers: &HeaderMap) -> bool {
        if !self.enabled() {
            return true;
        }
        if let Some(id) = session_cookie(request_headers) {
            if self.session_valid(id) {
                return true;
            }
        }
        if let Some(token) = bearer_token(request_headers) {
            if self.token_matches(token) {
                return true;
            }
        }
        false
    }

    /// Creates a random session id, pruning expired entries and evicting the
    /// oldest session when the store is full.
    pub fn create_session(&self) -> std::result::Result<String, String> {
        let id = random_session_id()?;
        let mut sessions = self.lock();
        insert_session(&mut sessions, id.clone(), Instant::now(), SESSION_TTL);
        Ok(id)
    }

    /// Whether `id` names a live session (expired entries are pruned).
    pub fn session_valid(&self, id: &str) -> bool {
        let mut sessions = self.lock();
        lookup_session(&mut sessions, id, Instant::now(), SESSION_TTL)
    }

    /// Drops one session (logout).
    pub fn revoke_session(&self, id: &str) {
        self.lock().remove(id);
    }

    fn lock(&self) -> MutexGuard<'_, HashMap<String, Instant>> {
        self.sessions.lock().unwrap_or_else(|e| e.into_inner())
    }
}

// ---------------------------------------------------------------------------
// Pure helpers

/// Constant-time byte comparison: folds the length difference and every byte
/// XOR into one accumulator without short-circuiting on a mismatch.
pub fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    let mut diff: u8 = ((a.len().wrapping_sub(b.len())) != 0) as u8;
    let len = a.len().max(b.len());
    for i in 0..len {
        let left = a.get(i).copied().unwrap_or(0);
        let right = b.get(i).copied().unwrap_or(0);
        diff |= left ^ right;
    }
    diff == 0
}

/// Lowercase hex encoding (session ids are 32 characters).
pub fn hex_encode(bytes: &[u8]) -> String {
    const DIGITS: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(bytes.len() * 2);
    for &byte in bytes {
        out.push(DIGITS[(byte >> 4) as usize] as char);
        out.push(DIGITS[(byte & 0x0f) as usize] as char);
    }
    out
}

/// 128-bit session id from `/dev/urandom`, hex encoded.
fn random_session_id() -> std::result::Result<String, String> {
    use std::io::Read;
    let mut bytes = [0u8; SESSION_ID_BYTES];
    let mut file = std::fs::File::open("/dev/urandom")
        .map_err(|e| format!("could not open /dev/urandom: {e}"))?;
    file.read_exact(&mut bytes)
        .map_err(|e| format!("could not read /dev/urandom: {e}"))?;
    Ok(hex_encode(&bytes))
}

/// Drops sessions created more than `ttl` ago.
fn prune_sessions(sessions: &mut HashMap<String, Instant>, now: Instant, ttl: Duration) {
    sessions.retain(|_, created| now.saturating_duration_since(*created) < ttl);
}

/// Inserts `id`, pruning expired entries and evicting the oldest session when
/// `MAX_SESSIONS` live sessions would be exceeded.
fn insert_session(sessions: &mut HashMap<String, Instant>, id: String, now: Instant, ttl: Duration) {
    prune_sessions(sessions, now, ttl);
    while sessions.len() >= MAX_SESSIONS {
        let oldest = sessions
            .iter()
            .min_by_key(|(_, created)| **created)
            .map(|(id, _)| id.clone());
        match oldest {
            Some(id) => {
                sessions.remove(&id);
            }
            None => break,
        }
    }
    sessions.insert(id, now);
}

/// Looks up `id` after pruning expired entries.
fn lookup_session(
    sessions: &mut HashMap<String, Instant>,
    id: &str,
    now: Instant,
    ttl: Duration,
) -> bool {
    prune_sessions(sessions, now, ttl);
    sessions.contains_key(id)
}

/// Session id from one `Cookie` header value (`None` when absent or empty).
pub fn parse_session_cookie(cookie_header: &str) -> Option<&str> {
    for pair in cookie_header.split(';') {
        let Some((name, value)) = pair.split_once('=') else {
            continue;
        };
        if name.trim() != SESSION_COOKIE {
            continue;
        }
        let value = value.trim();
        if !value.is_empty() {
            return Some(value);
        }
    }
    None
}

/// Session id from any of the request's `Cookie` headers.
pub fn session_cookie(request_headers: &HeaderMap) -> Option<&str> {
    request_headers
        .get_all(header::COOKIE)
        .iter()
        .filter_map(|value| value.to_str().ok())
        .find_map(parse_session_cookie)
}

/// Bearer token from `Authorization: Bearer <token>` (scheme is
/// case-insensitive; URL query strings are never consulted).
pub fn bearer_token(request_headers: &HeaderMap) -> Option<&str> {
    let value = request_headers
        .get(header::AUTHORIZATION)?
        .to_str()
        .ok()?
        .trim();
    let (scheme, token) = value.split_once(' ')?;
    if !scheme.eq_ignore_ascii_case("bearer") {
        return None;
    }
    let token = token.trim();
    if token.is_empty() { None } else { Some(token) }
}

/// `Accept` includes `text/html`: the request is a browser navigation.
fn accepts_html(request_headers: &HeaderMap) -> bool {
    request_headers
        .get_all(header::ACCEPT)
        .iter()
        .filter_map(|value| value.to_str().ok())
        .any(|value| value.to_ascii_lowercase().contains("text/html"))
}

/// What the auth layer does with one request.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum AuthAction {
    /// Run the matched route (or the 404/405 terminal).
    Allow,
    /// Serve the self-contained login page with HTTP 200.
    LoginPage,
    /// `302` to `/login` (unauthenticated HTML navigation).
    RedirectLogin,
    /// `401 {"ok":false,"error":"unauthorized"}` for `/api/*`.
    ApiUnauthorized,
    /// `401` before the WebSocket upgrade for `/ws/*`.
    WsUnauthorized,
    /// `401` for unauthenticated non-HTML asset fetches.
    AssetUnauthorized,
}

/// Pure routing decision for one request when auth is enabled.
pub fn decide(method: &str, path: &str, accepts_html: bool, authenticated: bool) -> AuthAction {
    // Public allowlist: unauthenticated clients need exactly these.
    if method == "GET" && (path == "/api/auth/status" || path == "/login") {
        return AuthAction::Allow;
    }
    if method == "POST" && path == "/api/login" {
        return AuthAction::Allow;
    }
    if authenticated {
        return AuthAction::Allow;
    }
    if path == "/api" || path.starts_with("/api/") {
        return AuthAction::ApiUnauthorized;
    }
    if path == "/ws" || path.starts_with("/ws/") {
        return AuthAction::WsUnauthorized;
    }
    if path == "/" {
        return AuthAction::LoginPage;
    }
    if accepts_html {
        AuthAction::RedirectLogin
    } else {
        AuthAction::AssetUnauthorized
    }
}

// ---------------------------------------------------------------------------
// The layer

/// Pathless router layer: enforces the token when enabled, otherwise passes
/// every request through untouched.
pub fn layer<'a>(cx: &'a Cx, body: Body, next: Next<'a>) -> LayerFuture<'a> {
    Box::pin(async move {
        let Some(config) = try_context::<Arc<AuthConfig>>(cx) else {
            return next.run(cx, body).await;
        };
        if !config.enabled() {
            return next.run(cx, body).await;
        }
        let action = {
            let request_headers = headers(cx);
            decide(
                method(cx).as_str(),
                uri(cx).path(),
                accepts_html(request_headers),
                config.authorize(request_headers),
            )
        };
        match action {
            AuthAction::Allow => next.run(cx, body).await,
            AuthAction::LoginPage => Ok(html_response(StatusCode::OK, LOGIN_PAGE)),
            AuthAction::RedirectLogin => Ok(redirect_response("/login")),
            AuthAction::ApiUnauthorized | AuthAction::WsUnauthorized => Ok(json_response(
                StatusCode::UNAUTHORIZED,
                &json!({"ok": false, "error": "unauthorized"}),
            )),
            AuthAction::AssetUnauthorized => {
                let mut response = Response::new(Body::from("unauthorized"));
                *response.status_mut() = StatusCode::UNAUTHORIZED;
                response.headers_mut().insert(
                    header::CONTENT_TYPE,
                    HeaderValue::from_static("text/plain; charset=utf-8"),
                );
                response
                    .headers_mut()
                    .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
                Ok(response)
            }
        }
    })
}

// ---------------------------------------------------------------------------
// Responses

fn html_response(status: StatusCode, html: &'static str) -> Response {
    let mut response = Response::new(Body::from(html));
    *response.status_mut() = status;
    let h = response.headers_mut();
    h.insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("text/html; charset=utf-8"),
    );
    h.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    response
}

fn redirect_response(location: &'static str) -> Response {
    let mut response = Response::new(Body::empty());
    *response.status_mut() = StatusCode::FOUND;
    response
        .headers_mut()
        .insert(header::LOCATION, HeaderValue::from_static(location));
    response
        .headers_mut()
        .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    response
}

fn json_response(status: StatusCode, value: &Value) -> Response {
    let body = serde_json::to_vec(value).unwrap_or_else(|_| b"{}".to_vec());
    let mut response = Response::new(Body::from(body));
    *response.status_mut() = status;
    let h = response.headers_mut();
    h.insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("application/json"),
    );
    h.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    response
}

fn json_response_with_cookie(status: StatusCode, value: &Value, cookie: &str) -> Response {
    let mut response = json_response(status, value);
    if let Ok(value) = HeaderValue::from_str(cookie) {
        response.headers_mut().append(header::SET_COOKIE, value);
    }
    response
}

/// `Set-Cookie` for a fresh session (`Max-Age=604800`).
fn session_cookie_header(id: &str) -> String {
    format!(
        "{SESSION_COOKIE}={id}; HttpOnly; SameSite=Strict; Path=/; Max-Age={SESSION_MAX_AGE_SECS}"
    )
}

/// `Set-Cookie` that clears the session cookie (`Max-Age=0`).
fn clear_session_cookie_header() -> String {
    format!("{SESSION_COOKIE}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0")
}

// ---------------------------------------------------------------------------
// Request parsing

/// `POST /api/login` body: `{"token":"..."}`; the token is kept verbatim.
fn parse_login_body(raw: &str) -> std::result::Result<String, String> {
    let value: Value =
        serde_json::from_str(raw).map_err(|e| format!("invalid JSON body: {e}"))?;
    let token = value
        .as_object()
        .and_then(|object| object.get("token"))
        .and_then(Value::as_str)
        .ok_or_else(|| "token is required".to_string())?;
    if token.is_empty() {
        return Err("token is required".to_string());
    }
    Ok(token.to_string())
}

// ---------------------------------------------------------------------------
// Routes

#[route(GET "/login")]
async fn login_page(cx: &Cx) -> Result<Response> {
    let config: Arc<AuthConfig> = Arc::clone(context::<Arc<AuthConfig>>(cx));
    if config.enabled() && config.authorize(headers(cx)) {
        return Ok(redirect_response("/"));
    }
    Ok(html_response(StatusCode::OK, LOGIN_PAGE))
}

#[route(GET "/api/auth/status")]
async fn auth_status(cx: &Cx) -> Result<Response> {
    let config: Arc<AuthConfig> = Arc::clone(context::<Arc<AuthConfig>>(cx));
    let enabled = config.enabled();
    let authenticated = config.authorize(headers(cx));
    Ok(json_response(
        StatusCode::OK,
        &json!({"ok": true, "enabled": enabled, "authenticated": authenticated}),
    ))
}

#[route(POST "/api/login")]
async fn login(cx: &Cx, body: String) -> Result<Response> {
    let config: Arc<AuthConfig> = Arc::clone(context::<Arc<AuthConfig>>(cx));
    if !config.enabled() {
        // Nothing to log in to: auth is off.
        return Ok(json_response(StatusCode::OK, &json!({"ok": true})));
    }
    let token = match parse_login_body(&body) {
        Ok(token) => token,
        Err(message) => {
            return Ok(json_response(
                StatusCode::BAD_REQUEST,
                &json!({"ok": false, "error": message}),
            ));
        }
    };
    if !config.token_matches(&token) {
        // The submitted token is never echoed or logged.
        return Ok(json_response(
            StatusCode::UNAUTHORIZED,
            &json!({"ok": false, "error": "invalid token"}),
        ));
    }
    match config.create_session() {
        Ok(id) => Ok(json_response_with_cookie(
            StatusCode::OK,
            &json!({"ok": true}),
            &session_cookie_header(&id),
        )),
        Err(message) => Ok(json_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            &json!({"ok": false, "error": message}),
        )),
    }
}

#[route(POST "/api/logout")]
async fn logout(cx: &Cx) -> Result<Response> {
    let config: Arc<AuthConfig> = Arc::clone(context::<Arc<AuthConfig>>(cx));
    if let Some(id) = session_cookie(headers(cx)) {
        config.revoke_session(id);
    }
    Ok(json_response_with_cookie(
        StatusCode::OK,
        &json!({"ok": true}),
        &clear_session_cookie_header(),
    ))
}

// ---------------------------------------------------------------------------
// Login page

/// Self-contained login page (inline CSS/JS, no external assets) served for
/// `/login` and unauthenticated `GET /`.
const LOGIN_PAGE: &str = r##"<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="theme-color" content="#1a1f2b">
<meta name="robots" content="noindex">
<title>zynthian webui — sign in</title>
<style>
:root { --bg: #10131a; --panel: #1a1f2b; --panel-2: #222836; --line: #2e3648;
  --text: #d8dee9; --dim: #8a94a6; --accent: #5fd0c7; --danger: #e06c75; }
* { box-sizing: border-box; }
html, body { margin: 0; min-height: 100%; background: var(--bg); color: var(--text);
  font: 15px/1.45 system-ui, -apple-system, "Segoe UI", sans-serif; }
body { display: flex; align-items: center; justify-content: center;
  padding: 24px 16px calc(24px + env(safe-area-inset-bottom)); }
.card { width: 100%; max-width: 360px; background: var(--panel);
  border: 1px solid var(--line); border-radius: 12px; padding: 24px; }
h1 { margin: 0 0 4px; font-size: 18px; letter-spacing: .04em; color: var(--accent); }
.brand { font-weight: 700; }
.hint { margin: 0 0 18px; color: var(--dim); font-size: 13px; }
label { display: block; margin-bottom: 6px; font-size: 13px; color: var(--dim); }
input { width: 100%; padding: 10px 12px; font: inherit; color: var(--text);
  background: var(--panel-2); border: 1px solid var(--line); border-radius: 8px; }
input:focus { outline: 2px solid var(--accent); outline-offset: 1px; border-color: var(--accent); }
button { width: 100%; margin-top: 14px; padding: 11px 12px; font: inherit; font-weight: 600;
  color: #0b1514; background: var(--accent); border: 0; border-radius: 8px; cursor: pointer; }
button:hover { filter: brightness(1.06); }
button:disabled { opacity: .6; cursor: default; }
.error { margin: 14px 0 0; color: var(--danger); font-size: 13px; }
</style>
</head>
<body>
<main class="card">
<h1><span class="brand">zynthian</span> webui</h1>
<p class="hint">Enter access token</p>
<form id="login-form" novalidate>
<label for="token">Access token</label>
<input id="token" name="token" type="password" autocomplete="current-password"
  autocapitalize="off" spellcheck="false" autofocus required>
<button id="submit" type="submit">Unlock</button>
</form>
<p id="error" class="error" role="alert" hidden></p>
</main>
<script>
(function () {
  var form = document.getElementById("login-form");
  var input = document.getElementById("token");
  var error = document.getElementById("error");
  var submit = document.getElementById("submit");
  function fail(message) {
    error.textContent = message;
    error.hidden = false;
  }
  form.addEventListener("submit", function (event) {
    event.preventDefault();
    var token = input.value;
    if (token === "") {
      fail("Enter the access token");
      input.focus();
      return;
    }
    error.hidden = true;
    submit.disabled = true;
    fetch("/api/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ token: token })
    }).then(function (response) {
      if (response.ok) {
        location.assign("/");
        return null;
      }
      return response.json().catch(function () { return null; }).then(function (body) {
        var message = body && typeof body.error === "string" ? body.error : "";
        fail(message === "invalid token" ? "Invalid token — try again" : (message || "Sign in failed"));
        input.value = "";
        input.focus();
        submit.disabled = false;
      });
    }).catch(function () {
      fail("Could not reach the box — check the connection and try again");
      submit.disabled = false;
    });
  });
})();
</script>
</body>
</html>
"##;

// ---------------------------------------------------------------------------
// Tests

#[cfg(test)]
mod tests {
    use super::*;
    use topcoat::router::HeaderName;

    fn headers_of(pairs: &[(&'static str, &str)]) -> HeaderMap {
        let mut map = HeaderMap::new();
        for (name, value) in pairs {
            map.append(
                HeaderName::from_static(name),
                HeaderValue::from_str(value).expect("header value"),
            );
        }
        map
    }

    #[test]
    fn constant_time_eq_requires_equal_length_and_bytes() {
        assert!(constant_time_eq(b"", b""));
        assert!(constant_time_eq(b"secret", b"secret"));
        assert!(constant_time_eq("tökén".as_bytes(), "tökén".as_bytes()));
        // Same length, one differing byte.
        assert!(!constant_time_eq(b"secret", b"secrat"));
        // Prefix of a longer token (length difference must not be ignored).
        assert!(!constant_time_eq(b"secret", b"secret-2"));
        assert!(!constant_time_eq(b"secret-2", b"secret"));
        assert!(!constant_time_eq(b"", b"x"));
        assert!(!constant_time_eq(b"x", b""));
        // Differing first and last bytes both fail.
        assert!(!constant_time_eq(b"abc", b"xbc"));
        assert!(!constant_time_eq(b"abc", b"abx"));
        // Length difference of a whole multiple of 256 still differs.
        let long = vec![b'a'; 257];
        let short = vec![b'a'; 1];
        assert!(!constant_time_eq(&long, &short));
    }

    #[test]
    fn hex_encode_writes_lowercase_pairs() {
        assert_eq!(hex_encode(&[]), "");
        assert_eq!(hex_encode(&[0x00, 0x0f, 0xa5, 0xff]), "000fa5ff");
    }

    #[test]
    fn random_session_id_is_128_bit_hex() {
        let first = random_session_id().expect("urandom");
        let second = random_session_id().expect("urandom");
        assert_eq!(first.len(), SESSION_ID_BYTES * 2);
        assert!(first.chars().all(|c| c.is_ascii_hexdigit() && !c.is_ascii_uppercase()));
        assert_ne!(first, second);
    }

    #[test]
    fn disabled_config_allows_everything_and_rejects_token_checks() {
        for token in [None, Some(String::new())] {
            let config = AuthConfig::new(token);
            assert!(!config.enabled());
            assert!(config.authorize(&HeaderMap::new()));
            assert!(!config.token_matches(""));
            assert!(!config.token_matches("anything"));
        }
    }

    #[test]
    fn token_comparison_keeps_the_env_value_verbatim() {
        // WEBUI_TOKEN is used exactly as written: no trimming either side.
        let padded = AuthConfig::new(Some(" s3cret ".to_string()));
        assert!(padded.token_matches(" s3cret "));
        assert!(!padded.token_matches("s3cret"));
        assert!(!padded.token_matches(" s3cret"));
        assert!(!padded.token_matches("s3cret "));
        assert!(!padded.token_matches(""));
    }

    #[test]
    fn bearer_or_session_grants_access() {
        let config = AuthConfig::new(Some("s3cret".to_string()));
        assert!(config.enabled());
        assert!(config.token_matches("s3cret"));
        assert!(config.authorize(&headers_of(&[("authorization", "Bearer s3cret")])));
        assert!(!config.authorize(&headers_of(&[("authorization", "Bearer s3cret2")])));
        assert!(!config.authorize(&headers_of(&[("authorization", "Bearer nope")])));
        assert!(!config.authorize(&headers_of(&[("authorization", "Basic s3cret")])));
        assert!(!config.authorize(&HeaderMap::new()));
        // Tokens are never accepted from the query string.
        assert!(!config.authorize(&headers_of(&[("cookie", "other=1")])));

        let session = config.create_session().expect("session");
        let cookie = format!("other=1; {SESSION_COOKIE}={session}; theme=dark");
        assert!(config.authorize(&headers_of(&[("cookie", &cookie)])));
        // A wrong cookie value never authenticates.
        assert!(!config.authorize(&headers_of(&[("cookie", "webui_session=bogus")])));
        config.revoke_session(&session);
        assert!(!config.authorize(&headers_of(&[("cookie", &cookie)])));
    }

    #[test]
    fn bearer_token_extraction_is_scheme_case_insensitive() {
        assert_eq!(
            bearer_token(&headers_of(&[("authorization", "Bearer abc123")])),
            Some("abc123")
        );
        assert_eq!(
            bearer_token(&headers_of(&[("authorization", "bearer abc123")])),
            Some("abc123")
        );
        assert_eq!(bearer_token(&headers_of(&[("authorization", "Basic abc123")])), None);
        assert_eq!(bearer_token(&headers_of(&[("authorization", "Bearer")])), None);
        assert_eq!(bearer_token(&headers_of(&[("authorization", "Bearer   ")])), None);
        assert_eq!(bearer_token(&HeaderMap::new()), None);
    }

    #[test]
    fn session_cookie_parsing_handles_multiple_pairs_and_headers() {
        assert_eq!(parse_session_cookie("webui_session=abc"), Some("abc"));
        assert_eq!(parse_session_cookie("a=1; webui_session=abc; b=2"), Some("abc"));
        assert_eq!(parse_session_cookie(" webui_session = abc "), Some("abc"));
        assert_eq!(parse_session_cookie("webui_session="), None);
        assert_eq!(parse_session_cookie("webui_session"), None);
        assert_eq!(parse_session_cookie("other=abc"), None);
        assert_eq!(parse_session_cookie(""), None);
        let multi = headers_of(&[("cookie", "a=1"), ("cookie", "webui_session=xyz")]);
        assert_eq!(session_cookie(&multi), Some("xyz"));
        assert_eq!(session_cookie(&headers_of(&[("cookie", "a=1")])), None);
    }

    #[test]
    fn sessions_expire_prune_and_evict_the_oldest() {
        let t0 = Instant::now();
        let mut sessions: HashMap<String, Instant> = HashMap::new();
        for i in 0..MAX_SESSIONS {
            insert_session(
                &mut sessions,
                format!("s{i}"),
                t0 + Duration::from_secs(i as u64),
                SESSION_TTL,
            );
        }
        assert_eq!(sessions.len(), MAX_SESSIONS);

        // Inserting past the cap evicts the oldest session only.
        insert_session(
            &mut sessions,
            "overflow".to_string(),
            t0 + Duration::from_secs(100),
            SESSION_TTL,
        );
        assert_eq!(sessions.len(), MAX_SESSIONS);
        assert!(!sessions.contains_key("s0"));
        assert!(sessions.contains_key("s1"));
        assert!(sessions.contains_key("overflow"));

        // Valid just before the TTL boundary, expired exactly at it.
        let created = t0 + Duration::from_secs(100);
        assert!(lookup_session(
            &mut sessions,
            "overflow",
            created + SESSION_TTL - Duration::from_secs(1),
            SESSION_TTL,
        ));
        assert!(!lookup_session(
            &mut sessions,
            "overflow",
            created + SESSION_TTL,
            SESSION_TTL,
        ));
        // The lookup pruned every expired entry.
        assert!(sessions.is_empty());

        // Pruning on insert frees room before the cap applies.
        let mut sessions: HashMap<String, Instant> = HashMap::new();
        insert_session(&mut sessions, "old".to_string(), t0, SESSION_TTL);
        insert_session(
            &mut sessions,
            "fresh".to_string(),
            t0 + SESSION_TTL,
            SESSION_TTL,
        );
        assert_eq!(sessions.len(), 1);
        assert!(sessions.contains_key("fresh"));
    }

    #[test]
    fn decide_allows_the_public_list_and_blocks_everything_else() {
        // Allowlist, regardless of credentials.
        for authenticated in [false, true] {
            assert_eq!(decide("GET", "/api/auth/status", false, authenticated), AuthAction::Allow);
            assert_eq!(decide("POST", "/api/login", false, authenticated), AuthAction::Allow);
            assert_eq!(decide("GET", "/login", true, authenticated), AuthAction::Allow);
        }
        // Authenticated requests pass through everywhere.
        for (method, path) in [
            ("GET", "/"),
            ("GET", "/index.html"),
            ("GET", "/app.js"),
            ("GET", "/api/state"),
            ("POST", "/api/routes"),
            ("GET", "/ws/audio"),
            ("GET", "/ws/vnc"),
        ] {
            assert_eq!(decide(method, path, false, true), AuthAction::Allow, "{method} {path}");
        }
        // Unauthenticated /api/* is a JSON 401, /ws/* never upgrades.
        assert_eq!(decide("GET", "/api/state", false, false), AuthAction::ApiUnauthorized);
        assert_eq!(decide("POST", "/api/restore", true, false), AuthAction::ApiUnauthorized);
        assert_eq!(decide("GET", "/api/backup", false, false), AuthAction::ApiUnauthorized);
        assert_eq!(decide("POST", "/api/logout", false, false), AuthAction::ApiUnauthorized);
        assert_eq!(decide("GET", "/ws/audio", false, false), AuthAction::WsUnauthorized);
        assert_eq!(decide("GET", "/ws/vnc", true, false), AuthAction::WsUnauthorized);
        // Browser surface: `/` serves the login page, other HTML navigations
        // redirect, plain asset fetches get 401 and never leak.
        assert_eq!(decide("GET", "/", true, false), AuthAction::LoginPage);
        assert_eq!(decide("GET", "/", false, false), AuthAction::LoginPage);
        assert_eq!(decide("GET", "/index.html", true, false), AuthAction::RedirectLogin);
        assert_eq!(decide("GET", "/app.js", false, false), AuthAction::AssetUnauthorized);
        assert_eq!(decide("GET", "/style.css", false, false), AuthAction::AssetUnauthorized);
        assert_eq!(decide("GET", "/manifest.webmanifest", false, false), AuthAction::AssetUnauthorized);
    }

    #[test]
    fn login_body_parsing_keeps_the_token_verbatim() {
        assert_eq!(
            parse_login_body(r#"{"token":" s3cret "}"#).expect("token"),
            " s3cret "
        );
        assert!(parse_login_body(r#"{"token":""}"#).is_err());
        assert!(parse_login_body(r#"{"token":123}"#).is_err());
        assert!(parse_login_body(r#"{}"#).is_err());
        assert!(parse_login_body("[]").is_err());
        assert!(parse_login_body("not json").is_err());
    }

    #[test]
    fn login_page_is_self_contained_and_posts_json() {
        assert!(LOGIN_PAGE.contains("Enter access token"));
        assert!(LOGIN_PAGE.contains(r#"<input id="token" name="token" type="password""#));
        assert!(LOGIN_PAGE.contains(r#"<label for="token">"#));
        assert!(LOGIN_PAGE.contains(r#"fetch("/api/login""#));
        assert!(LOGIN_PAGE.contains(r#"location.assign("/")"#));
        assert!(LOGIN_PAGE.contains(r#"headers: { "content-type": "application/json" }"#));
        assert!(LOGIN_PAGE.contains("viewport-fit=cover"));
        // No external assets: only inline style/script.
        assert!(!LOGIN_PAGE.contains("<script src"));
        assert!(!LOGIN_PAGE.contains("<link"));
        assert!(!LOGIN_PAGE.contains("http://"));
        assert!(!LOGIN_PAGE.contains("https://"));
    }

    #[test]
    fn session_cookie_header_carries_the_documented_attributes() {
        let header = session_cookie_header("abc123");
        assert_eq!(
            header,
            "webui_session=abc123; HttpOnly; SameSite=Strict; Path=/; Max-Age=604800"
        );
        assert_eq!(
            clear_session_cookie_header(),
            "webui_session=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0"
        );
    }

    // -- router-level layer behaviour ---------------------------------------

    #[route(GET "/api/state")]
    async fn test_api_state(cx: &Cx) -> Result<&'static str> {
        let _ = cx;
        Ok("secret state")
    }

    #[route(GET "/ws/midi")]
    async fn test_ws(cx: &Cx) -> Result<&'static str> {
        let _ = cx;
        Ok("ws handler reached")
    }

    #[route(GET "/")]
    async fn test_home(cx: &Cx) -> Result<&'static str> {
        let _ = cx;
        Ok("app shell")
    }

    #[route(GET "/app.js")]
    async fn test_asset(cx: &Cx) -> Result<&'static str> {
        let _ = cx;
        Ok("console.log('app')")
    }

    fn test_router(config: Arc<AuthConfig>) -> topcoat::router::Router {
        topcoat::router::Router::builder()
            .route(test_api_state)
            .route(test_ws)
            .route(test_home)
            .route(test_asset)
            .route(login_page)
            .route(auth_status)
            .route(login)
            .route(logout)
            .layer(topcoat::router::LayerFn::new(
                None::<&topcoat::router::Path>,
                layer,
            ))
            .with(config)
            .build()
    }

    struct TestReply {
        status: StatusCode,
        headers: HeaderMap,
        body: String,
    }

    impl TestReply {
        fn header(&self, name: &'static str) -> Option<&str> {
            self.headers
                .get(HeaderName::from_static(name))
                .and_then(|value| value.to_str().ok())
        }
    }

    async fn send(
        router: &topcoat::router::Router,
        method: topcoat::router::Method,
        path: &str,
        headers: &[(&'static str, &str)],
        body: &str,
    ) -> TestReply {
        use futures_util::StreamExt;
        let mut request = topcoat::router::request::Request::new(Body::from(body.to_string()));
        *request.method_mut() = method;
        *request.uri_mut() = path.parse().expect("request uri");
        for (name, value) in headers {
            request.headers_mut().append(
                HeaderName::from_static(name),
                HeaderValue::from_str(value).expect("header value"),
            );
        }
        let response = router.handle(request).await;
        let status = response.status();
        let headers = response.headers().clone();
        let mut stream = response.into_body().into_data_stream();
        let mut bytes = Vec::new();
        while let Some(chunk) = stream.next().await {
            bytes.extend_from_slice(&chunk.expect("body chunk"));
        }
        TestReply {
            status,
            headers,
            body: String::from_utf8(bytes).expect("utf8 body"),
        }
    }

    #[tokio::test]
    async fn layer_guards_api_ws_and_static_files_behind_the_token() {
        let config = Arc::new(AuthConfig::new(Some("tok".to_string())));
        let router = test_router(Arc::clone(&config));
        let get = topcoat::router::Method::GET;
        let post = topcoat::router::Method::POST;

        // Unauthenticated API and WebSocket requests never reach a handler.
        let api = send(&router, get.clone(), "/api/state", &[], "").await;
        assert_eq!(api.status, StatusCode::UNAUTHORIZED);
        assert_eq!(api.header("content-type"), Some("application/json"));
        assert_eq!(api.body, r#"{"error":"unauthorized","ok":false}"#);
        assert!(!api.body.contains("secret"));
        let ws = send(&router, get.clone(), "/ws/midi", &[], "").await;
        assert_eq!(ws.status, StatusCode::UNAUTHORIZED);
        assert!(!ws.body.contains("ws handler"));
        // Tokens in the query string are never accepted.
        let query = send(&router, get.clone(), "/api/state?token=tok", &[], "").await;
        assert_eq!(query.status, StatusCode::UNAUTHORIZED);

        // Browser surface: `/` serves the login page, HTML navigations
        // redirect, plain asset fetches get 401 and never leak the asset.
        let home = send(&router, get.clone(), "/", &[("accept", "text/html")], "").await;
        assert_eq!(home.status, StatusCode::OK);
        assert!(home.body.contains("Enter access token"));
        assert_eq!(home.header("cache-control"), Some("no-store"));
        let nav = send(&router, get.clone(), "/index.html", &[("accept", "text/html")], "").await;
        assert_eq!(nav.status, StatusCode::FOUND);
        assert_eq!(nav.header("location"), Some("/login"));
        let asset = send(&router, get.clone(), "/app.js", &[("accept", "*/*")], "").await;
        assert_eq!(asset.status, StatusCode::UNAUTHORIZED);
        assert!(!asset.body.contains("console.log"));
        let manifest = send(&router, get.clone(), "/manifest.webmanifest", &[], "").await;
        assert_eq!(manifest.status, StatusCode::UNAUTHORIZED);

        // Status is public and reports the request's own auth state.
        let status = send(&router, get.clone(), "/api/auth/status", &[], "").await;
        assert_eq!(status.status, StatusCode::OK);
        let status_json: Value = serde_json::from_str(&status.body).expect("status json");
        assert_eq!(status_json["enabled"], true);
        assert_eq!(status_json["authenticated"], false);

        // A bad token is 401 with a fixed message and no echo of the token.
        let denied = send(&router, post.clone(), "/api/login", &[], r#"{"token":"wrong"}"#).await;
        assert_eq!(denied.status, StatusCode::UNAUTHORIZED);
        assert!(denied.body.contains("invalid token"));
        assert!(!denied.body.contains("wrong"));
        assert!(denied.header("set-cookie").is_none());

        // Logging in sets the documented cookie, which then opens the API.
        let ok = send(&router, post.clone(), "/api/login", &[], r#"{"token":"tok"}"#).await;
        assert_eq!(ok.status, StatusCode::OK);
        assert_eq!(ok.body, r#"{"ok":true}"#);
        let cookie = ok.header("set-cookie").expect("set-cookie").to_string();
        assert!(cookie.starts_with("webui_session="));
        assert!(cookie.contains("; HttpOnly; SameSite=Strict; Path=/; Max-Age=604800"));
        let session = cookie
            .split(';')
            .next()
            .and_then(|pair| pair.split_once('='))
            .map(|(_, value)| value.to_string())
            .expect("session id");
        assert_eq!(session.len(), 32);

        let cookie_header = format!("webui_session={session}");
        let authed = send(&router, get.clone(), "/api/state", &[("cookie", &cookie_header)], "").await;
        assert_eq!(authed.status, StatusCode::OK);
        assert_eq!(authed.body, "secret state");
        // Authenticated `/login` redirects to the app, and `/` serves it.
        let again = send(&router, get.clone(), "/login", &[("cookie", &cookie_header)], "").await;
        assert_eq!(again.status, StatusCode::FOUND);
        assert_eq!(again.header("location"), Some("/"));
        let shell = send(&router, get.clone(), "/", &[("cookie", &cookie_header)], "").await;
        assert_eq!(shell.status, StatusCode::OK);
        assert_eq!(shell.body, "app shell");
        // The status endpoint reports the session too.
        let status = send(&router, get.clone(), "/api/auth/status", &[("cookie", &cookie_header)], "").await;
        let status_json: Value = serde_json::from_str(&status.body).expect("status json");
        assert_eq!(status_json["authenticated"], true);

        // A bearer token opens the API without a cookie.
        let bearer = send(&router, get.clone(), "/api/state", &[("authorization", "Bearer tok")], "").await;
        assert_eq!(bearer.status, StatusCode::OK);
        assert_eq!(bearer.body, "secret state");
        // A stale cookie cannot be rescued by a wrong bearer token.
        let bad_bearer = send(
            &router,
            get.clone(),
            "/api/state",
            &[("cookie", "webui_session=bogus"), ("authorization", "Bearer nope")],
            "",
        )
        .await;
        assert_eq!(bad_bearer.status, StatusCode::UNAUTHORIZED);

        // Logout clears the cookie and revokes the session server-side.
        let out = send(&router, post.clone(), "/api/logout", &[("cookie", &cookie_header)], "").await;
        assert_eq!(out.status, StatusCode::OK);
        assert_eq!(
            out.header("set-cookie"),
            Some("webui_session=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0")
        );
        let revoked = send(&router, get.clone(), "/api/state", &[("cookie", &cookie_header)], "").await;
        assert_eq!(revoked.status, StatusCode::UNAUTHORIZED);
        // Unauthenticated logout is refused by the layer.
        let anon_out = send(&router, post, "/api/logout", &[], "").await;
        assert_eq!(anon_out.status, StatusCode::UNAUTHORIZED);
    }

    #[tokio::test]
    async fn layer_is_inert_when_the_token_is_unset_or_empty() {
        for token in [None, Some(String::new())] {
            let config = Arc::new(AuthConfig::new(token));
            let router = test_router(config);
            let get = topcoat::router::Method::GET;
            let api = send(&router, get.clone(), "/api/state", &[], "").await;
            assert_eq!(api.status, StatusCode::OK);
            assert_eq!(api.body, "secret state");
            let shell = send(&router, get.clone(), "/", &[], "").await;
            assert_eq!(shell.status, StatusCode::OK);
            assert_eq!(shell.body, "app shell");
            let ws = send(&router, get.clone(), "/ws/midi", &[], "").await;
            assert_eq!(ws.status, StatusCode::OK);
            let asset = send(&router, get.clone(), "/app.js", &[], "").await;
            assert_eq!(asset.status, StatusCode::OK);
            assert!(asset.body.contains("console.log"));
            let status = send(&router, get, "/api/auth/status", &[], "").await;
            let status_json: Value = serde_json::from_str(&status.body).expect("status json");
            assert_eq!(status_json["enabled"], false);
            assert_eq!(status_json["authenticated"], true);
        }
    }
}
