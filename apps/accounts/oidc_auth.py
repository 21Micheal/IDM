"""
OIDC / Keycloak helpers for the DMS PKCE token-exchange flow.

Split-horizon:
  JWKS fetch  → KEYCLOAK_INTERNAL_URL (http://keycloak:8080)
  issuer/aud  → KEYCLOAK_URL / OIDC_OP_ISSUER (http://localhost:8080/realms/idp-dev)

Only used when AUTH_MODE=keycloak (see OIDCExchangeView).

Access to DMS is gated by the financial system (licence + launcher). DMS does
not maintain a login allowlist: a valid Keycloak identity is JIT-bound (or
created) locally, and local RBAC decides what the user can do inside DMS.
"""
from __future__ import annotations

import json
import logging
from typing import Any
from urllib.request import Request, urlopen

import jwt
from django.conf import settings
from django.core.cache import cache
from jwt.algorithms import RSAAlgorithm

logger = logging.getLogger(__name__)

_JWKS_CACHE_KEY = "oidc:keycloak:jwks"


def fetch_keycloak_jwks(*, force_refresh: bool = False) -> dict[str, Any]:
    if not force_refresh:
        cached = cache.get(_JWKS_CACHE_KEY)
        if cached is not None:
            return cached

    endpoint = settings.OIDC_OP_JWKS_ENDPOINT
    request = Request(endpoint, headers={"Accept": "application/json"})
    with urlopen(request, timeout=5) as response:
        jwks = json.loads(response.read().decode("utf-8"))
    cache.set(_JWKS_CACHE_KEY, jwks, timeout=getattr(settings, "OIDC_JWKS_CACHE_TTL", 300))
    return jwks


def _get_signing_key(raw_token: str, jwks: dict[str, Any]):
    header = jwt.get_unverified_header(raw_token)
    kid = header.get("kid")
    for key_data in jwks.get("keys", []):
        if key_data.get("kid") == kid:
            return RSAAlgorithm.from_jwk(json.dumps(key_data))
    raise jwt.exceptions.PyJWKClientError(f"No signing key found for kid={kid!r}.")


def validate_id_token(raw_token: str) -> dict[str, Any]:
    def _decode(jwks: dict) -> dict:
        signing_key = _get_signing_key(raw_token, jwks)
        return jwt.decode(
            raw_token,
            signing_key,
            algorithms=["RS256"],
            issuer=settings.OIDC_OP_ISSUER,
            audience=settings.OIDC_CLIENT_ID,
            options={"require": ["exp", "iat", "sub", "iss", "aud"]},
        )

    try:
        return _decode(fetch_keycloak_jwks())
    except jwt.exceptions.PyJWKClientError:
        logger.info("JWKS kid miss — forcing refresh and retrying.")
        return _decode(fetch_keycloak_jwks(force_refresh=True))


def _claim_email(claims: dict[str, Any]) -> str:
    return (
        claims.get("email")
        or claims.get("preferred_username")
        or claims.get("username")
        or ""
    ).strip().lower()


def _claim_names(claims: dict[str, Any]) -> tuple[str, str]:
    first = (claims.get("given_name") or "").strip()
    last = (claims.get("family_name") or "").strip()
    if first or last:
        return first or "User", last
    name = (claims.get("name") or "").strip()
    if name:
        parts = name.split(None, 1)
        return parts[0], (parts[1] if len(parts) > 1 else "")
    return "User", ""


def resolve_dms_user(claims: dict[str, Any]):
    """Map Keycloak identity to a local DMS user (JIT — no login allowlist).

    Match order:
      1. claims['sub'] → User.keycloak_id
      2. email → existing User; bind keycloak_id = sub when unbound/mismatched
      3. optional legacy dms_user_id claim → User.id (also bind sub if present)
      4. otherwise JIT-create a local viewer with unusable password
    """
    from .models import Role, User

    sub = (claims.get("sub") or "").strip()
    email = _claim_email(claims)
    user_id = claims.get("dms_user_id")

    user = None
    if sub:
        user = User.objects.filter(keycloak_id=sub).first()

    if user is None and email:
        user = User.objects.filter(email=email).first()
        if user is not None and sub and user.keycloak_id != sub:
            user.keycloak_id = sub
            user.save(update_fields=["keycloak_id"])

    if user is None and user_id:
        user = User.objects.filter(id=user_id).first()
        if user is not None and sub and not user.keycloak_id:
            user.keycloak_id = sub
            user.save(update_fields=["keycloak_id"])

    if user is None:
        if not email:
            raise ValueError("Keycloak identity is missing an email claim.")
        first_name, last_name = _claim_names(claims)
        user = User(
            email=email,
            first_name=first_name,
            last_name=last_name,
            role=Role.VIEWER,
            keycloak_id=sub or None,
            must_change_password=False,
            has_usable_password=False,
            mfa_enabled=False,
        )
        user.set_unusable_password()
        user.save()
        logger.info("JIT-created DMS user %s (keycloak_id=%s)", email, sub or "—")

    return user
