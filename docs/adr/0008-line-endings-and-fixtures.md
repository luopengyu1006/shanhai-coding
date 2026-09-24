# ADR-0008 · 行尾与编码统一策略：LF 归一化 + 夹具运行时生成

- 状态：已采纳
- 日期：2026-09-23
- 裁决来源：`SPEC.md` §20.3 **Q11**（人类于 2026-09-23 授权「遇到疑问按推荐的设计走」，本 ADR 即推荐方案的正式落地）；由 ADR-0006 衍生
- 关联：`SPEC.md` §3.1、§3.3（文件编码与行尾）、§9.3.7.7、§19 `M0-02`/`M0-16`/`M2-19`；前序 ADR-0003、ADR-0007

## 背景

三个独立事实汇聚成一个必须在写第一行业务代码前解决的问题：

1. **V4A 补丁格式（ADR-0003）依赖行内容与行尾的精确性。** §9.3.7 规定上下文行以「一个标记位字符 + 原始行内容」逐字节比对，且 §9.3.7.7 明确要求单测覆盖「CRLF 文件」与「末尾无换行文件」两类样本。
2. **本项目 Windows 优先**（D25），而 Windows 上 `git` 的 `core.autocrlf` 常见默认值是 `true`，会在 checkout 时把仓库内的 LF 转成工作区的 CRLF。
3. **chunk 哈希稳定性**：§8.4 的增量索引以内容哈希判断是否需要重新 embedding。行尾在 LF/CRLF 之间摆动会使哈希变化，触发无意义的全量重嵌入。

若不加约束，后果是**静默的**：CRLF 测试夹具在 checkout 后变成 LF，测试照常通过，但 §9.3.7.7 要求的场景实际从未被覆盖。这类「测试绿灯但没测到东西」比测试失败危险得多。

## 备选项

| 方案 | 评估 |
|---|---|
| A. 不做任何配置，依赖开发者本地 git 设置 | 跨平台不可复现；Windows 贡献者大概率踩坑。**排除** |
| B. 仅 `.editorconfig` 声明 `end_of_line = lf` | 只影响编辑器新建文件，**不影响 git checkout 行为**，对已提交内容与克隆流程无效。**排除**（但保留作为编辑器侧补充） |
| C. 仅 `.gitattributes` 全局归一化 LF | 解决了主代码，但会**连带把 CRLF 测试夹具也归一化掉**，使 §9.3.7.7 的 CRLF 用例失效。**不完整** |
| **D. `.gitattributes` 全局 LF + 夹具扩展名例外 + 夹具优先由测试运行时以二进制生成**（选定） | 三层防护：主代码确定性、静态夹具（若必须提交）可豁免、运行时生成的夹具对 git 配置**完全免疫** |
| E. 在 V4A 解析器里对行尾做宽松处理 | 违背 ADR-0003 的「精确匹配、宁失败不猜测」原则，且会把行尾问题从测试层扩散到核心算法层。**排除** |

## 决策

采用 **方案 D**，三层防护：

### 第一层：`.gitattributes` 全局归一化

```
* text=auto eol=lf
```

仓库内一律存 LF，工作区一律检出 LF。这同时保证 §8.4 的 chunk 哈希稳定。

### 第二层：Windows 专属脚本与夹具的显式例外

`.cmd` / `.bat` / `.ps1` **必须**是 CRLF —— 这是 Windows 命令解释器的硬要求，LF 的批处理文件会出现无法解析的行为。故显式反向声明：

```
*.cmd text eol=crlf
*.bat text eol=crlf
*.ps1 text eol=crlf
```

需要保留特定行尾的测试夹具用扩展名标记：

```
*.crlf-fixture   text eol=crlf
*.lf-fixture     text eol=lf
*.noeol-fixture  text eol=lf
```

> `noeol`（末尾无换行）不需要特殊 git 属性：**git 从不主动增删文件末尾换行**，那是编辑器与 linter 的行为。故 `.editorconfig` 中也不得对这些夹具启用 `insert_final_newline`。

### 第三层：夹具优先运行时生成（最强约束）

**V4A 与行尾相关的测试夹具，一律由测试代码在运行时以二进制方式写入临时目录，不提交静态文件。**

```ts
await fs.writeFile(tmpFile, Buffer.from('line1\r\nline2\r\n', 'binary'));
```

理由：运行时生成的内容**完全不经过 git checkout 流程**，因此对 `core.autocrlf`、`.gitattributes`、`.editorconfig` 的任何配置都免疫。这是唯一能保证「测试确实测到了 CRLF」的方式。第二层的扩展名例外仅作为必须提交静态夹具时的兜底。

配套要求：这类测试必须在断言前**先校验夹具本身的字节**，例如

```ts
const raw = await fs.readFile(tmpFile);
expect(raw.includes(0x0d)).toBe(true);   // 确认 CR 真的存在，否则测试是空的
```

### 二进制类型显式声明

避免 git 对二进制做文本探测与 diff（探测错误会损坏文件）：

```
*.png *.jpg *.jpeg *.gif *.webp *.ico *.icns
*.onnx *.wasm *.node *.bin
*.zip *.gz *.tgz *.7z
*.ttf *.otf *.woff *.woff2
*.exe *.dll *.dylib *.so *.pdb
*.pdf *.mp3 *.wav
```

统一 `binary`（等价于 `-diff -merge -text`）。

### 不做的事

- **不设置仓库级 `core.autocrlf`**：那是本地/全局配置，写进仓库无法强制且会与 `.gitattributes` 冲突。`.gitattributes` 的优先级高于 `core.autocrlf`，因此单靠它就足够。
- **不启用 git-lfs**：§18.1 已规定本地 embedding 模型（约 120 MB）走按需下载而非入库，无 lfs 需求。
- **不对 `pnpm-lock.yaml` 设 `-diff`**：lockfile 变更需要在 review 中可见。

## 后果

### 对 `SPEC.md` 的修改

1. §3.1 目录树中 `.gitattributes` 的注释去掉「Q11 待裁决」标记，改为已裁决。
2. §3.3「文件编码与行尾」段落补入三层防护策略与 `.gitattributes` 规范内容。
3. §9.3.7.7 验收要求补入「夹具运行时生成 + 断言前校验字节」的强制约束。
4. §19 `M0-02` 交付物加入 `.gitattributes`；`M0-16` 第三条 CI 守卫断言明确豁免规则；`M2-19` 验收项对齐。
5. §20.3 移除 Q11，登记到 §20.2。

### 对实现的具体约束

- 任何读取用户项目文件的代码路径**必须显式处理 CRLF**，不得假定 LF。受影响点：`read_file` 的行号映射、§8.4 的 chunk 切分、§9.3.7 的 V4A 定位、§14.2.1 的 diff 渲染。
- 写回用户文件时必须**保留原文件的行尾风格**（探测主导行尾后原样写回），不得把用户的 CRLF 文件改成 LF。`.gitattributes` 只约束**本仓库**，不约束用户项目。
- `apply_patch` 的 `writebackEol` 行为：默认沿用目标文件既有行尾；仅当文件为新建时采用 §9.3.7 规定的默认值。

### 风险

| 风险 | 缓解 |
|---|---|
| 贡献者在 `.gitattributes` 生效前已克隆，工作区文件仍是 CRLF | 需执行 `git add --renormalize .`；在 README/CONTRIBUTING 中说明（M6-05） |
| `*.crlf-fixture` 扩展名约定被遗忘，提交了普通命名的 CRLF 夹具 | `M0-16` 的 CI 断言扫描全部受版本文本文件的行尾，非白名单扩展名出现 CRLF 即失败 |
| Windows 批处理被全局 LF 规则破坏 | 已显式声明 `*.cmd`/`*.bat`/`*.ps1` 为 `eol=crlf` |
