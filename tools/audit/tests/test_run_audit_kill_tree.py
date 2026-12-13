from __future__ import annotations

import run_audit

PARENT = 1016


def _killed(monkeypatch, procs: dict[int, tuple[int, int]]) -> list[int]:
    calls: list[list[str]] = []
    monkeypatch.setattr(run_audit, "_windows_processes", lambda: procs)
    monkeypatch.setattr(run_audit.subprocess, "run", lambda args, **_: calls.append(args))
    run_audit._kill_windows_tree(PARENT)
    for args in calls:
        assert args[0] == "taskkill"
        assert "/T" not in args
    return [int(args[-1]) for args in calls]


def test_reused_parent_pid_is_not_killed(monkeypatch):
    # 700 was started by an earlier owner of pid 1016; 1016 now names our command.
    procs = {
        PARENT: (4, 500),
        700: (PARENT, 100),
        701: (700, 101),
        2000: (PARENT, 600),
        2001: (2000, 700),
    }
    assert _killed(monkeypatch, procs) == [2001, 2000, PARENT]


def test_unreadable_process_list_stops_only_the_pid(monkeypatch):
    assert _killed(monkeypatch, {}) == [PARENT]
