import sys
import types

from brothereye.resources import ResourceMonitor


def test_cpu_and_snapshot_without_optional_extras(monkeypatch):
    monkeypatch.setitem(sys.modules, "psutil", None)          # not installed
    r = ResourceMonitor()
    sum(i * i for i in range(20000))
    snap = r.snapshot()
    assert snap["cpu_percent"] >= 0 and snap["memory_mb"] is None


def test_gpu_and_memory_when_available(monkeypatch):
    cuda = types.SimpleNamespace(is_available=lambda: True, get_device_name=lambda i: "GPU",
                                 memory_allocated=lambda i: 2**20, memory_reserved=lambda i: 2**21,
                                 utilization=lambda i: 40)
    monkeypatch.setitem(sys.modules, "torch", types.SimpleNamespace(cuda=cuda))
    proc = types.SimpleNamespace(memory_info=lambda: types.SimpleNamespace(rss=3 * 2**20))
    monkeypatch.setitem(sys.modules, "psutil", types.SimpleNamespace(Process=lambda: proc))
    assert ResourceMonitor.gpu() == {"name": "GPU", "memory_allocated_mb": 1.0,
                                     "memory_reserved_mb": 2.0, "utilization_percent": 40}
    assert ResourceMonitor.memory_mb() == 3.0

    def no_nvml(i):
        raise RuntimeError("pynvml missing")
    cuda.utilization = no_nvml
    assert ResourceMonitor.gpu()["utilization_percent"] is None
    cuda.is_available = lambda: False
    assert ResourceMonitor.gpu() is None
    monkeypatch.setitem(sys.modules, "torch", None)
    assert ResourceMonitor.gpu() is None
