"""Stockage sécurisé des secrets locaux via Windows DPAPI (CryptProtectData).

Sur Windows, les jetons d'agent et clés d'enrôlement sont chiffrés via l'API
native crypt32.dll (liée au compte Windows courant, sans aucune dépendance externe).
Hors Windows (ex. exécution de tests unitaires sous Linux), le stockage refuse
tout enregistrement silencieux en clair sauf activation explicite de `allow_test_fallback`.
"""

from __future__ import annotations

import base64
import ctypes
import platform
from ctypes import wintypes

CRYPTPROTECT_UI_FORBIDDEN = 0x01
DPAPI_PREFIX = "dpapi:"
TEST_PREFIX = "test-only:"


class SecretStorageError(RuntimeError):
    """Erreur lors du chiffrement ou du déchiffrement DPAPI."""


if platform.system() == "Windows":

    class _DataBlob(ctypes.Structure):
        _fields_ = [
            ("cbData", wintypes.DWORD),
            ("pbData", ctypes.POINTER(ctypes.c_char)),
        ]

    _crypt32 = ctypes.windll.crypt32
    _kernel32 = ctypes.windll.kernel32
    _crypt32.CryptProtectData.argtypes = [
        ctypes.POINTER(_DataBlob),
        wintypes.LPCWSTR,
        ctypes.POINTER(_DataBlob),
        ctypes.c_void_p,
        ctypes.c_void_p,
        wintypes.DWORD,
        ctypes.POINTER(_DataBlob),
    ]
    _crypt32.CryptProtectData.restype = wintypes.BOOL
    _crypt32.CryptUnprotectData.argtypes = [
        ctypes.POINTER(_DataBlob),
        ctypes.POINTER(wintypes.LPWSTR),
        ctypes.POINTER(_DataBlob),
        ctypes.c_void_p,
        ctypes.c_void_p,
        wintypes.DWORD,
        ctypes.POINTER(_DataBlob),
    ]
    _crypt32.CryptUnprotectData.restype = wintypes.BOOL
    _kernel32.LocalFree.argtypes = [ctypes.c_void_p]
    _kernel32.LocalFree.restype = ctypes.c_void_p


def _dpapi_protect(plaintext: bytes) -> bytes:
    if platform.system() != "Windows":
        raise SecretStorageError("Windows DPAPI n'est disponible que sur Windows.")
    if not plaintext:
        return b""
    buf = ctypes.create_string_buffer(plaintext, len(plaintext))
    in_blob = _DataBlob(len(plaintext), buf)
    out_blob = _DataBlob()
    ok = _crypt32.CryptProtectData(
        ctypes.byref(in_blob),
        "TLMT Windows Agent",
        None,
        None,
        None,
        CRYPTPROTECT_UI_FORBIDDEN,
        ctypes.byref(out_blob),
    )
    if not ok:
        raise SecretStorageError(f"CryptProtectData a échoué (code {ctypes.GetLastError()}).")
    try:
        return ctypes.string_at(out_blob.pbData, out_blob.cbData)
    finally:
        _kernel32.LocalFree(out_blob.pbData)


def _dpapi_unprotect(ciphertext: bytes) -> bytes:
    if platform.system() != "Windows":
        raise SecretStorageError("Windows DPAPI n'est disponible que sur Windows.")
    if not ciphertext:
        return b""
    buf = ctypes.create_string_buffer(ciphertext, len(ciphertext))
    in_blob = _DataBlob(len(ciphertext), buf)
    out_blob = _DataBlob()
    ok = _crypt32.CryptUnprotectData(
        ctypes.byref(in_blob),
        None,
        None,
        None,
        None,
        CRYPTPROTECT_UI_FORBIDDEN,
        ctypes.byref(out_blob),
    )
    if not ok:
        raise SecretStorageError(f"CryptUnprotectData a échoué (code {ctypes.GetLastError()}).")
    try:
        return ctypes.string_at(out_blob.pbData, out_blob.cbData)
    finally:
        _kernel32.LocalFree(out_blob.pbData)


def protect_secret(secret: str, *, allow_test_fallback: bool = False) -> str:
    """Chiffre une chaîne sensible pour stockage local persistant."""
    if not secret:
        return ""
    if platform.system() == "Windows":
        encrypted = _dpapi_protect(secret.encode("utf-8"))
        return DPAPI_PREFIX + base64.b64encode(encrypted).decode("ascii")
    if allow_test_fallback:
        encoded = base64.b64encode(secret.encode("utf-8")).decode("ascii")
        return TEST_PREFIX + encoded
    raise SecretStorageError(
        "Stockage sécurisé impossible : Windows DPAPI est requis sur cet environnement."
    )


def unprotect_secret(blob: str, *, allow_test_fallback: bool = False) -> str:
    """Déchiffre un secret stocké par `protect_secret`."""
    if not blob:
        return ""
    if blob.startswith(DPAPI_PREFIX):
        raw = base64.b64decode(blob[len(DPAPI_PREFIX) :].encode("ascii"))
        return _dpapi_unprotect(raw).decode("utf-8")
    if blob.startswith(TEST_PREFIX):
        if not allow_test_fallback:
            raise SecretStorageError(
                "Secret de test refusé hors environnement de test explicite."
            )
        raw = base64.b64decode(blob[len(TEST_PREFIX) :].encode("ascii"))
        return raw.decode("utf-8")
    raise SecretStorageError("Format de secret local inconnu ou non protégé.")
