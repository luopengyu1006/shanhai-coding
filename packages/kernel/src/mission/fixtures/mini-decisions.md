# MiniHub 契约裁决记录（DECISIONS）

## 1. 契约冻结清单

| # | 契约 | 落盘位置 | 冻结方式 |
|---|---|---|---|
| 1 | SQLite DDL | `001_initial.sql` | `pytest tests/integration/test_migrations.py` |

## 3. 待确认问题（实现前必须回答）

| # | 问题 | 阻塞任务 | 我的建议 |
|---|---|---|---|
| Q1 | LLM 用哪家？默认模型名？ | T0.2 / T1.1 | OpenAI 兼容 + `base_url` 可配 |
| Q2 | Embedding 维度多少？ | T4.1 | 按模型实际维度写入 config |

## 4. 可调参数清单

| 参数 | 初始默认 | 说明 |
|---|---|---|
| `[decision] auto_threshold` | 0.95 | 冷启动宁可全升级 |
