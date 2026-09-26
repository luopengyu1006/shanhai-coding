# ADR-0016 · 显式关闭 `useLiteralKeys`，中期以具名 Row 类型渐进消除下标访问（QQ-0007 裁决：(a)+(c) 组合）

- 状态：已采纳
- 日期：2026-09-26
- 关联：`SPEC.md` §3.3（tsconfig / biome.json 规范块）、`docs/QUESTIONS.md` QQ-0007、ADR-0009（九个严格开关）

## 背景

`SPEC.md` §3.3 的两个规范性代码块对同一代码形态的要求互斥：

1. tsconfig 模板 `"noPropertyAccessFromIndexSignature": true`（ADR-0009 九开关之一）：`Record<string, unknown>` 等索引签名对象的属性访问**必须**写 `obj['prop']`，点号访问报 TS4111。
2. biome.json 模板 `"preset": "recommended"`：含 `lint/complexity/useLiteralKeys`，要求能写 `obj.prop` 的**不得**写 `obj['prop']`。

FIX-06 按 tsc 一侧执行（403 处 `obj.prop` → `obj['prop']`，TS4111 清零、typecheck 走向全绿），副产物是 404 条 `useLiteralKeys` 诊断（FIX-15 后余 378 条，info 级，实测 `biome ci` 下亦不升级、不阻断门禁）。但 info 长期堆积会淹没真实信号，重演「退出码 0 ≠ 没问题」。

## 备选项

| 方案 | 评估 |
|---|---|
| (a) biome.json 显式 `"useLiteralKeys": "off"` | 一次消除全部噪声；括号访问正式成为全库约定；需改 §3.3 规范块 + 本 ADR |
| (b) tsconfig 去掉 `noPropertyAccessFromIndexSignature` | 削弱 ADR-0009 的类型安全防线（防索引签名对象被当具名类型误用），降低的是**安全下限**，不推荐 |
| (c) 把高频 `Record<string, unknown>` 行对象替换为具名 Row 类型 | 最彻底：具名类型不受索引签名约束，可还原点号访问且类型更安全；但需逐文件定义类型、预算大 |

## 决策

人类裁决采 **(a) + (c) 组合**（2026-09-26）：

1. **短期 (a)**：`biome.json` 的 `linter.rules.complexity` 显式声明 `"useLiteralKeys": "off"`，§3.3 规范块同步修改（规范块与磁盘文件保持逐字一致的既有纪律）。378 条 info 清零（实测 `Checked 332 files`，0 errors / 12 warnings / 0 条 useLiteralKeys）。
2. **中期 (c) 棘轮化**：对下标访问密集文件（当前 top2：`tools-builtin/src/fs-tools.ts` 56 处、`storage/src/repos/memory-repository.ts` 44 处）渐进替换为具名 Row 类型（如 `MemoryRow`、`EventRow`，storage 已有先例）；FIX-15 中 kernel 的 `LoosePart` 具名类型已示范单文件修法与成本。每还原一个文件即消除一批括号访问，**不回退**；此项列入 B 线（stub 接真）之后的技术债清单，不设硬期限。
3. **明确不采 (b)**：`noPropertyAccessFromIndexSignature` 保持开启，ADR-0009 九开关完整保留。

## 后果

- 正面：lint 输出恢复信噪比（0 errors / 12 warnings，无 info 噪声）；两条规范不再互斥——括号访问是索引签名对象的**唯一**合法形态；(c) 提供了一条类型安全性单调递增的演进路径。
- 负面：对 `Record<string, unknown>` 的括号访问会长期存在，可读性略差于点号；`useLiteralKeys` 关闭后，新代码里「本该用具名类型却偷懒用 Record + 下标」不再被工具提示，只能靠 review 与 (c) 棘轮约束。
- 约束：若未来 Biome 升级或 preset 变动导致 `useLiteralKeys` 默认级别变化，须重新验证本配置仍生效（§0.1 硬规则 10：改配置必须实证 + 反向验证——探针文件写 `obj['prop']` 与 `obj.prop` 各一，确认前者零诊断、后者在索引签名场景由 tsc 报 TS4111）。
