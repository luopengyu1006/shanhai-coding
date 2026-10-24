# Changelog

Append one line per completed task: `T<ID> | <date> | <acceptance command> | <pass/fail> | <note>`

| Task | Date | Acceptance | Result | Note |
|---|---|---|---|---|
| T0.1 | 2026-10-23 | `uv sync` → `python -m minihub --help` | 通过（退出码 0） | 目录骨架、异常体系 |
| T0.2 | 2026-10-24 | `pytest tests/unit/test_config.py` | 失败（缺 env 覆盖用例） | 待修复 |
