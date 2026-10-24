# MiniHub 设计文档（v1.2 基线）

> 本文件是**唯一设计真相源**。

## 3. 分层与依赖规则

存储隔离：只有 `l0_contract/repositories/` 可以访问 SQLite。

### 3.1 服务调用

高层可以调用低层或同层，但不得调用更高层。

## 4. 目录结构（锁定）

```
src/minihub/
├── config.py
└── l0_contract/
```

## 5. L0 契约：Schema

### 5.1 manifest

`entrypoint` 固定为 `agent.py`。

## 15. 任务 DAG（阶段制）

阶段内严格线性；阶段门禁全部通过才进入下一阶段。

### 阶段 A：地基与契约冻结

| ID | 依赖 | 交付 | 验收命令 |
|---|---|---|---|
| T0.1 | — | `pyproject.toml`、`errors.py` | `uv sync` 后 `python -m minihub --help` 退出码 0 |
| T0.2 | T0.1 | `config.py`、`logging_setup.py` | `pytest tests/unit/test_config.py`（缺字段 / env 覆盖） |

### 阶段 B：走路骨架

| ID | 依赖 | 交付 | 验收命令 |
|---|---|---|---|
| T1.1 | T0.2 | `ipc.py` | `pytest tests/unit/test_ipc.py`（半包 / 粘包） |
| T1.2 | T1.1, T0.1 | `static/index.html` | `pytest tests/e2e/test_dashboard.py` |
| T1.3 | T1.2 | `_template/`、`README.md` | `pytest tests/e2e/test_two_agents.py` |

### 阶段 E：学习层

| ID | 依赖 | 交付 | 验收命令 |
|---|---|---|---|
| T4.1 | T1.1 | `episodic.py` | `pytest tests/integration/test_episodic.py` |

### 15.1 计数与提交

总计 **6 个任务**（阶段 A 2 / 阶段 B 3 / 阶段 E 1）。

## 16. 编码约定与完成定义

### 16.2 每个任务的完成定义（DoD）

1. 静态门禁：`ruff check` 与 `mypy --strict` 通过。

### 16.3 分级严格度

| 级别 | 范围 | 追加要求 |
|---|---|---|
| S 严格 | 阶段 A–D 的非 UI 任务：契约、Repository、IPC | DoD 8 条全做 |
| M 标准 | 阶段 E–F：记忆、巩固、衰减 | DoD 8 条；失败路径至少 1 个 |
| L 可用 | UI、CLI 展示层、生成物模板 | DoD 第 1/3/5/6/7/8 条 |

## 17. 端到端验收（最终 gate）

`tests/e2e/test_full_loop.py` MUST 覆盖以下场景。

1. **基础回路**：提交任务 → 路由 → 完成 → trace 可回放。
2. **升级回路**：Escalate → 人工批准 → 继续 → 完成。
