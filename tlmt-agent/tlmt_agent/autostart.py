"""Enregistrement du démarrage automatique de l'agent dans la session Windows."""

from __future__ import annotations

import subprocess
import sys
from pathlib import Path
from typing import Any

RUN_KEY = r"Software\\Microsoft\\Windows\\CurrentVersion\\Run"
VALUE_NAME = "TLMT Windows Agent"


def register_autostart(
    config_path: Path,
    *,
    executable_path: str | Path | None = None,
    winreg_module: Any = None,
    platform_name: str | None = None,
    frozen: bool | None = None,
) -> bool:
    """Enregistre l'agent GUI au démarrage de session, sans droits administrateur.

    Retourne False hors Windows ou lors d'une exécution Python non empaquetée.
    Les paramètres injectables permettent de tester la fonction sans registre réel.
    """
    current_platform = sys.platform if platform_name is None else platform_name
    is_frozen = bool(getattr(sys, "frozen", False)) if frozen is None else frozen
    if current_platform != "win32" or not is_frozen:
        return False

    if winreg_module is None:
        import winreg as winreg_module  # type: ignore[no-redef]

    executable = Path(executable_path or sys.executable)
    command = subprocess.list2cmdline([str(executable), "--config", str(config_path)])
    key = winreg_module.OpenKey(
        winreg_module.HKEY_CURRENT_USER,
        RUN_KEY,
        0,
        winreg_module.KEY_SET_VALUE,
    )
    try:
        winreg_module.SetValueEx(
            key,
            VALUE_NAME,
            0,
            winreg_module.REG_SZ,
            command,
        )
    finally:
        winreg_module.CloseKey(key)
    return True
