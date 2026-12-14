"""Shared-secret gate for the Platform -> Scanner channel (X-13).

When `SCANNER_SERVICE_TOKEN` is set, every route except `GET /api/health`
requires the identical value in `X-Scanner-Token`, compared in constant time.
Unset keeps the service exactly as it was (network isolation only), with a
one-line startup warning if it is bound to a non-loopback address. The token is
never logged.
"""

from __future__ import annotations

import hashlib
import hmac
import ipaddress
import logging
import os
import sys

from fastapi import FastAPI, Request
from fastapi.responses import JSONResponse

TOKEN_ENV = "SCANNER_SERVICE_TOKEN"
TOKEN_HEADER = "x-scanner-token"
OPEN_PATHS = frozenset({"/api/health"})

log = logging.getLogger(__name__)


def configured_token() -> str:
    return (os.environ.get(TOKEN_ENV) or "").strip()


def _digest(value: str) -> bytes:
    # Hashing first keeps the comparison constant-time regardless of length.
    return hashlib.sha256(value.encode("utf-8")).digest()


def bind_host(argv: list[str] | None = None) -> str:
    """The `--host` uvicorn was started with (its default is 127.0.0.1)."""
    args = sys.argv if argv is None else argv
    for index, arg in enumerate(args):
        if arg == "--host" and index + 1 < len(args):
            return args[index + 1]
        if arg.startswith("--host="):
            return arg.split("=", 1)[1]
    return os.environ.get("UVICORN_HOST") or "127.0.0.1"


def is_loopback(host: str) -> bool:
    if host.lower() == "localhost":
        return True
    try:
        return ipaddress.ip_address(host.strip("[]")).is_loopback
    except ValueError:
        return False  # a hostname or wildcard we cannot prove is local


def install(app: FastAPI, token: str | None = None, host: str | None = None) -> None:
    token = configured_token() if token is None else token.strip()
    if not token:
        host = bind_host() if host is None else host
        if not is_loopback(host):
            log.warning("%s is not set and the Scanner is bound to %s: its API is open to "
                        "anyone who can reach that address", TOKEN_ENV, host)
        return

    expected = _digest(token)

    @app.middleware("http")
    async def require_scanner_token(request: Request, call_next):
        if request.url.path in OPEN_PATHS:
            return await call_next(request)
        supplied = request.headers.get(TOKEN_HEADER, "")
        if not hmac.compare_digest(_digest(supplied), expected):
            return JSONResponse({"detail": "missing or invalid scanner token"}, status_code=401)
        return await call_next(request)

    log.info("Scanner API requires %s (health stays open)", TOKEN_HEADER)
