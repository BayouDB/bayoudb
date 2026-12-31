//! Local ingestion API-key validation against the atomically loaded snapshot.

use std::sync::Arc;

use axum::Json;
use axum::extract::{Request, State};
use axum::http::{StatusCode, header};
use axum::middleware::Next;
use axum::response::{IntoResponse, Response};
use serde::Serialize;
use sha2::{Digest as _, Sha256};
use subtle::{Choice, ConstantTimeEq as _};

use crate::app::EngineState;
use crate::snapshot::RuntimeSnapshot;

pub const UNAUTHORIZED_CODE: &str = "invalid_api_key";
pub const INVALID_VALIDATION_CREDENTIAL_CODE: &str = "invalid_validation_credential";

#[derive(Clone)]
pub(crate) struct ValidationIngestToken(Arc<[u8]>);

impl ValidationIngestToken {
    pub(crate) fn new(token: String) -> Self {
        Self(Arc::from(token.into_bytes()))
    }

    fn matches(&self, presented: &str) -> bool {
        let presented = presented.as_bytes();
        self.0.len() == presented.len() && bool::from(self.0.as_ref().ct_eq(presented))
    }
}

impl std::fmt::Debug for ValidationIngestToken {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("[REDACTED]")
    }
}

/// Authenticated marker for the one credential allowed to suppress recursive
/// dogfood telemetry. A request header alone never creates this marker.
#[derive(Debug, Clone, Copy)]
pub(crate) struct DogfoodPrincipal;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct IngestionApiKeyHash([u8; 32]);

impl IngestionApiKeyHash {
    pub fn from_hex(value: &str) -> Result<Self, ApiKeyHashError> {
        if value.len() != 64 {
            return Err(ApiKeyHashError);
        }
        let mut bytes = [0_u8; 32];
        for (index, pair) in value.as_bytes().chunks_exact(2).enumerate() {
            bytes[index] = (nibble(pair[0]).ok_or(ApiKeyHashError)? << 4)
                | nibble(pair[1]).ok_or(ApiKeyHashError)?;
        }
        Ok(Self(bytes))
    }

    #[must_use]
    pub fn hash(api_key: &str) -> Self {
        Self(Sha256::digest(api_key.as_bytes()).into())
    }

    fn matches(self, presented: &Self) -> Choice {
        self.0.ct_eq(&presented.0)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, thiserror::Error)]
#[error("API key SHA-256 digest must be 64 lowercase hexadecimal characters")]
pub struct ApiKeyHashError;

fn nibble(byte: u8) -> Option<u8> {
    match byte {
        b'0'..=b'9' => Some(byte - b'0'),
        b'a'..=b'f' => Some(byte - b'a' + 10),
        _ => None,
    }
}

#[derive(Debug, Serialize)]
struct AuthRejection {
    error: AuthError,
}

#[derive(Debug, Serialize)]
struct AuthError {
    code: &'static str,
    message: &'static str,
}

pub(crate) fn authenticate(state: &EngineState, request: &mut Request) -> bool {
    let snapshot = state.snapshot_state().load();
    let presented = request
        .headers()
        .get(header::AUTHORIZATION)
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.strip_prefix("Bearer "))
        .filter(|value| !value.is_empty());
    let selected = presented.and_then(|api_key| {
        snapshot
            .tenants
            .values()
            .find(|tenant| validates(tenant, api_key))
            .cloned()
    });
    let Some(selected) = selected else {
        return false;
    };
    state.prune_sampling(&snapshot);
    if request.headers().contains_key(crate::app::DOGFOOD_HEADER) {
        let is_dogfood = presented
            .map(IngestionApiKeyHash::hash)
            .zip(
                std::env::var("BAYOU_DOGFOOD_INGEST_KEY_SHA256")
                    .ok()
                    .and_then(|value| IngestionApiKeyHash::from_hex(&value).ok()),
            )
            .is_some_and(|(presented, expected)| bool::from(expected.matches(&presented)));
        if is_dogfood {
            request.extensions_mut().insert(DogfoodPrincipal);
        }
    }
    // The handler consumes this exact Arc. A concurrent refresh cannot make a
    // request authenticate against one key set and evaluate another rule set.
    request.extensions_mut().insert(selected);
    true
}

/// Authenticate before any body extractor runs, then pin this request to the
/// same complete snapshot used for the decision.
pub(crate) async fn require_ingestion_api_key(
    State(state): State<EngineState>,
    mut request: Request,
    next: Next,
) -> Response {
    if !authenticate(&state, &mut request) {
        tracing::warn!("ingest request rejected by API-key authentication");
        return (
            StatusCode::UNAUTHORIZED,
            [(header::WWW_AUTHENTICATE, "Bearer")],
            Json(AuthRejection {
                error: AuthError {
                    code: UNAUTHORIZED_CODE,
                    message: "a valid ingestion API key is required",
                },
            }),
        )
            .into_response();
    }

    next.run(request).await
}

/// Authenticate the private validation route before extracting its body, then
/// pin the request to the snapshot current at authentication time.
pub(crate) async fn require_validation_ingest_token(
    State(state): State<EngineState>,
    mut request: Request,
    next: Next,
) -> Response {
    let snapshot = state.snapshot_state().load();
    let presented = request
        .headers()
        .get(header::AUTHORIZATION)
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.strip_prefix("Bearer "))
        .filter(|value| !value.is_empty());
    let valid = state
        .validation_ingest_token
        .as_ref()
        .zip(presented)
        .is_some_and(|(expected, presented)| expected.matches(presented));

    if !valid {
        tracing::warn!("validation ingest request rejected by credential authentication");
        return (
            StatusCode::UNAUTHORIZED,
            [(header::WWW_AUTHENTICATE, "Bearer")],
            Json(AuthRejection {
                error: AuthError {
                    code: INVALID_VALIDATION_CREDENTIAL_CODE,
                    message: "a valid validation ingestion credential is required",
                },
            }),
        )
            .into_response();
    }

    let tenant_id = request
        .headers()
        .get("x-bayou-tenant-id")
        .and_then(|v| v.to_str().ok());
    let Some(tenant) = tenant_id.and_then(|id| snapshot.tenants.get(id)).cloned() else {
        return StatusCode::FORBIDDEN.into_response();
    };
    state.prune_sampling(&snapshot);
    request.extensions_mut().insert(tenant);
    next.run(request).await
}

fn validates(snapshot: &Arc<RuntimeSnapshot>, api_key: &str) -> bool {
    let presented = IngestionApiKeyHash::hash(api_key);
    let mut matched = Choice::from(0_u8);
    for expected in snapshot.ingestion_api_keys.iter() {
        // Do not reveal which digest matched through an early return.
        matched |= expected.matches(&presented);
    }
    bool::from(matched)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn digest_parsing_is_strict_and_validation_matches_the_raw_key() {
        let raw = "byu_example";
        let hash = IngestionApiKeyHash::hash(raw);
        let snapshot = Arc::new(RuntimeSnapshot::new_indexed(
            1,
            bayou_core::DescriptorResolver::compile(&[]).unwrap(),
            bayou_core::RuntimeIndex::build(Vec::<bayou_core::DescriptorId>::new(), Vec::new())
                .unwrap(),
            vec![hash],
        ));
        assert!(validates(&snapshot, raw));
        assert!(!validates(&snapshot, "byu_wrong"));
        assert!(IngestionApiKeyHash::from_hex(&"a".repeat(64)).is_ok());
        assert!(IngestionApiKeyHash::from_hex(&"A".repeat(64)).is_err());
        assert!(IngestionApiKeyHash::from_hex("abc").is_err());
    }

    #[test]
    fn an_empty_snapshot_accepts_no_key() {
        assert!(!validates(&Arc::new(RuntimeSnapshot::empty()), "anything"));
    }

    #[test]
    fn validation_token_matches_exactly_and_debug_is_redacted() {
        let secret = "validation-secret-that-must-not-leak";
        let token = ValidationIngestToken::new(secret.to_owned());
        assert!(token.matches(secret));
        assert!(!token.matches("validation-secret-that-must-not"));
        assert!(!token.matches("validation-secret-that-must-not-leak!"));
        let rendered = format!("{token:?}");
        assert_eq!(rendered, "[REDACTED]");
        assert!(!rendered.contains(secret));
    }
}
