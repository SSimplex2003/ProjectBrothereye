"""Process resource usage for /api/health: CPU, memory, GPU.

Standard library first; psutil / pynvml are used only when installed, so the
server never fails because a monitoring extra is missing.
"""
from __future__ import annotations

import os
import time


class ResourceMonitor:
    def __init__(self) -> None:
        self._last_wall = time.monotonic()
        self._last_cpu = time.process_time()

    def cpu_percent(self) -> float:
        """Share of all CPU cores used by this process since the previous call."""
        wall, cpu = time.monotonic(), time.process_time()
        d_wall = max(1e-6, wall - self._last_wall)
        pct = (cpu - self._last_cpu) / d_wall / (os.cpu_count() or 1) * 100.0
        self._last_wall, self._last_cpu = wall, cpu
        return round(max(0.0, pct), 1)

    @staticmethod
    def memory_mb() -> float | None:
        try:
            import psutil  # optional
            return round(psutil.Process().memory_info().rss / 2**20, 1)
        except Exception:
            return None

    @staticmethod
    def gpu() -> dict | None:
        try:
            import torch
            if not torch.cuda.is_available():
                return None
            info = {
                "name": torch.cuda.get_device_name(0),
                "memory_allocated_mb": round(torch.cuda.memory_allocated(0) / 2**20, 1),
                "memory_reserved_mb": round(torch.cuda.memory_reserved(0) / 2**20, 1),
            }
            try:
                info["utilization_percent"] = torch.cuda.utilization(0)  # needs pynvml
            except Exception:
                info["utilization_percent"] = None
            return info
        except Exception:
            return None

    def snapshot(self) -> dict:
        return {"cpu_percent": self.cpu_percent(), "memory_mb": self.memory_mb(), "gpu": self.gpu()}
