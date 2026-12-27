<div align="center">

<img src="icon.svg" width="72" alt="logo" />

# dsh-harbor

**对话工作区整理 · DeepSeek Harness Host 插件**

每个对话一个专属文件夹 · 文件自动分类 · 归档跟随 · 随时改名 · 彻底删除对话 · 数据安全可回溯

[![DSH Plugin](https://img.shields.io/badge/DSH-Host%20Plugin-4d6bfe)](https://github.com/deepseek-ai)
[![Version](https://img.shields.io/badge/version-1.2.0-2ea44f)](package.json)
[![License](https://img.shields.io/badge/license-PolyForm%20Noncommercial%201.0.0-c0392b)](LICENSE)
[![No network](https://img.shields.io/badge/network-none-8e44ad)](#数据安全)
[![Delete with confirm](https://img.shields.io/badge/delete-confirm%20gated-16a085)](#-删除对话)
[![English](https://img.shields.io/badge/📖_English_README-README.en.md-2b7de9)](README.en.md)

</div>

**English** — A DeepSeek Harness (DSH) host plugin that gives every conversation its own dedicated folder in the workspace. Files created during a conversation are automatically collected into that folder and sorted into functional subfolders (code / docs / images / data / slides / archives / media / fonts / misc). The folder follows the conversation title, follows DSH archiving (moves between `对话/` and `对话归档/`), can be renamed on demand, and conversations can be **deleted completely** (`conv_delete`, confirmation-gated). Safety-first design: moves never overwrite, and every move/deletion is journaled — non-commercial use only (PolyForm Noncommercial 1.0.0). For the full English documentation, see **[README.en.md](README.en.md)**.

---

## 📑 目录

- [功能特性](#-功能特性)
- [效果示例](#-效果示例)
- [快速上手](#-快速上手)
- [提供的工具](#-提供的工具)
- [删除对话](#-删除对话)
- [安装](#-安装)
- [配置](#️-配置)
- [数据安全](#-数据安全)
- [工作原理](#-工作原理简版)
- [常见问题](#-常见问题)
- [开发](#-开发)
- [许可证](#-许可证)

---

## ✨ 功能特性

| | |
| --- | --- |
| 📁 **一对话一文件夹** | 每个对话在工作区自动获得专属文件夹，对话中新建的文件统一收进去，不再散落工作区顶层 |
| 🗂 **自动分类** | 按扩展名自动分入 `代码 / 文档 / 图片 / 数据 / 演示 / 压缩包 / 音视频 / 字体 / 其他` 子目录 |
| 🏷 **命名跟着用户走** | 文件夹随对话标题自动改名（`标题-MM-DD`）；标题未生成时用时间戳占位，撞名自动加序号 |
| 📦 **归档跟随** | 在 DSH 中归档对话 → 文件夹自动移入 `对话归档/`；解除归档 → 自动移回 `对话/`。以 DSH 的真实归档状态为准，绝不误搬 |
| 🗑 **彻底删除对话** | `conv_delete` 删除会话存储、工作区归属、归档/置顶记录与专属文件夹；**执行前弹出确认提示**。已打开但空闲的对话可直接删除并从内存移除，无需重启 DSH；只有当前对话与正在生成回复的对话会被拒绝 |
| ✏️ **随时改名** | `conv_rename` 工具按你的要求重命名/移动任意文件；自己动手在资源管理器里改也没问题 |
| 🔍 **随时查看** | `conv_status` 查看当前对话布局；`conv_list` 列出工作区全部对话 |
| 🧾 **全程可回溯** | 移动写入只增不删的 `.dsh-moves.jsonl`；删除写入审计日志 `deletions.jsonl` |
| 🌏 **中英双语** | 工具说明、系统提示、通知均为中英双语 |

## 📁 效果示例

安装后，工作区会变成这样：

```
工作区/
├── 对话/                              ← 进行中的对话
│   ├── 我要写插件-11-21/
│   │   ├── 代码/   (js ts py ...)
│   │   ├── 文档/   (md txt pdf ...)
│   │   ├── 图片/   (png jpg svg ...)
│   │   └── README.md                ← 插件维护：分类规则 + 整理记录
│   └── 修个bug-11-22/
│       └── ...
└── 对话归档/                          ← 已归档的对话
    └── 对话文件整理说明-11-21/
        └── ...
```

## 🚀 快速上手

1. 安装插件（见下方[安装](#-安装)）
2. 新开一个对话——文件夹自动创建，无需任何操作
3. 正常创建文件即可：每个回合结束自动收纳+分类，位置变化会以通知告知

## 🛠 提供的工具

| 工具 | 用途 |
| --- | --- |
| `conv_status` | 查看本对话专属文件夹的路径、分类规则与当前布局 |
| `conv_organize` | 手动整理：把文件夹根部散落文件分入子目录；`scope=workspace` 时同时收纳工作区顶层新增文件；`dryRun=true` 只出计划不动文件 |
| `conv_rename` | 按你的要求重命名或移动工作区内的文件/文件夹（自动防越界、防覆盖、撞名加序号） |
| `conv_list` | 列出当前工作区全部对话：会话 ID、标题、归档/置顶/运行中状态、是否有专属文件夹、是否可删除 |
| `conv_delete` | 彻底删除一个对话：会话存储、工作区归属、归档/置顶记录、专属文件夹（含全部文件）。需先预览、再由用户确认；执行前弹出确认提示。当前对话与正在生成回复的对话不能删除；已打开但空闲的对话可直接删除（无需重启 DSH） |

## 🗑 删除对话

对 Agent 说「删除对话 XXX」即可（也可先用 `conv_list` 查看全部对话），或在侧栏对话上右键选择「删除会话」。删除流程分三步，**任何一步都不会跳过**：

1. **预览**：`conv_delete` 不带 `confirm` 时只返回删除范围（会话 ID、标题、文件夹、文件数量与大小、归档状态、子代理会话数、是否已加载在内存中），不删除任何内容
2. **确认提示**：带 `confirm=true` 调用时，会弹出确认卡片（确认删除 / 仅删除对话，保留文件夹 / 取消），只有用户明确选择后才会继续
3. **彻底清理**：把会话从 DSH 内存中移除（走正常销毁流程）→ 删除会话存储目录（会话日志等全部文件）→ 撤除工作区归属 → 移除归档/置顶记录 → 删除对话专属文件夹 → 写删除审计日志

**安全限制**：

- 当前对话（正在执行删除的这个对话）**不能删除**——请先切换到其他对话再删
- 正在生成回复的对话**不能删除**——请先停止该对话的回复再删
- **仅仅打开过、已加载在内存里的对话可以直接删除**：删除后立即从会话列表和 DSH 内存中移除（刷新页面也不会再出现），会话存储被清除，**不需要重启 DSH**
- 极少数情况下会话存储被系统短暂占用：插件会自动重试，仍失败则移入 `<DSH_HOME>/conversation-organizer/trash/`，并在下次启动 DSH 时自动彻底删除（会话已从列表移除，无需你操作）
- **孤儿文件夹自动清扫**：DSH 启动时，插件会删除「标记指向的会话已彻底不存在」的散落文件夹（无论当初经何种途径删除），避免资源管理器里残留空壳文件夹
- 删除会级联清理该对话的全部子代理会话
- `keepFolder=true` 可只删会话本体、保留文件夹里的文件（确认卡片里也可直接选「仅删除对话，保留文件夹」）
- 每次删除都会写入 `<DSH_HOME>/conversation-organizer/deletions.jsonl` 审计日志（元数据，不含被删内容），可追溯

## 📦 安装

> 需要 [DeepSeek Harness](https://github.com/deepseek-ai/DeepSeek-Harness)。插件只做本机文件移动，**不需要 Node 构建步骤，不联网**。

**方式一：本地目录安装（推荐）**

```bash
git clone https://github.com/Xue080315/dsh-conversation-organizer.git
```

然后在 DSH 的插件管理中选择「从本地目录安装」，指向克隆下来的文件夹；或直接对 Agent 说：

> 用 plugin_manager 安装 link:克隆目录路径

**方式二：插件市场安装**

如果本插件已上架你配置的 DSH 插件市场索引，直接在市场里搜索 `dsh-harbor` 一键安装。

**方式三：开发模式（链接安装）**

插件源码改动即时生效，适合参与开发：

> 用 plugin_manager install_bundle 安装 link:源码目录

安装后**新开对话**（或既有对话的下一个回合）即生效；无需重启。

## ⚙️ 配置

配置在 `cordis.patch.yml` 的 `config` 段，安装前可自行修改：

> **安装后想改配置？** 编辑 `cordis.patch.yml` 的 `config` 段后重新安装本插件即可（源码/链接安装直接改目录里的文件，改动即时生效，不需要重启）。

| 键 | 默认值 | 说明 |
| --- | --- | --- |
| `rootDir` | `对话` | 进行中对话的根目录名（相对工作区根） |
| `archiveDir` | `对话归档` | 归档对话的根目录名（相对工作区根） |
| `autoCollect` | `true` | 回合结束自动收纳工作区顶层本对话新建的文件 |
| `autoOrganize` | `true` | 自动把散落文件按扩展名分入子目录 |
| `autoRename` | `true` | 标题生成/变化后自动改文件夹名 |
| `collectGraceMs` | `5000` | 防误搬保护窗口：最近几秒仍在写入的文件跳过本次整理 |
| `categories` | 内置映射 | 分类名 → 扩展名列表；覆盖后整体替换默认映射 |

## 🔒 数据安全

这是本插件最花心思的部分：

- **删除只有一条路**：`conv_delete`（且必须由用户确认）是唯一的删除入口——它受 [删除对话](#-删除对话) 的预览/确认/审计三重约束；除此之外代码中没有任何删除或清空调用，文件只会被移动。
- **绝不覆盖**：所有移动都经过「目标不存在」预检。特别说明：Node 在 Windows 上的 `rename` 底层是 `MoveFileExW(REPLACE_EXISTING)`，目标存在时会被**静默替换**——插件在**全平台**强制预检，目标已存在则拒绝或自动加 `(2)` 后缀。
- **移动可回溯**：每次移动向会话文件夹的 `.dsh-moves.jsonl` 追加一条日志（时间、原路径、新路径、原因）；日志超过约 1MB 时自动裁剪保留最近 4000 条，防止无限增长。
- **删除可审计**：每次删除向 `<DSH_HOME>/dsh-harbor/deletions.jsonl` 追加一条审计日志（会话 ID、标题、删除范围、失败项），不含被删内容（旧版本的 `conversation-organizer` 数据目录会在启动时自动迁移合并）。
- **符号链接越界防护**：`conv_rename` 会解析真实路径（realpath），源或目标只要经符号链接/目录联接（junction）落到工作区之外，一律拒绝。
- **归档跟随真实状态**：文件夹位置以 DSH 自身的持久化归档名单为准，启动时自动对账校正，已归档会话的文件夹不会被误搬回活跃区。
- **归属保护**：多个对话并行共用同一工作区时，只自动收纳**本对话工具明确创建**的文件，避免误收其它对话的文件。
- **不执行命令、无网络访问**：插件只做本机文件移动、删除与 README 写入。
- **诚实边界**：这是防误操作的护栏，不是安全沙箱——Agent 本身拥有 shell 权限，恶意行为无法由插件阻止；插件保证的是「自己不做危险操作、操作可回溯」。

## 🧭 工作原理（简版）

```
会话创建 ──► 按时间戳建文件夹「对话-MM-DD-HHmm」（撞名加随机后缀）
标题生成 ──► 文件夹改名为「标题-MM-DD」并通知 Agent
每个回合 ──► 自动收纳工作区顶层本对话新建的文件 → 按扩展名分类 → 写整理记录
归档对话 ──► 文件夹移入「对话归档」；解除归档 ──► 移回「对话」
删除对话 ──► 预览 → 用户确认 → 从 DSH 内存移除 → 删除会话存储/归属/归档记录/文件夹 → 写审计日志
插件启动 ──► 对照 DSH 归档名单校正所有文件夹位置；清理上次未删净的会话存储（隔离区）
```

会话文件夹用隐藏标记文件（`.dsh-conversation.json`）识别，插件重载或 DSH 重启后都能找回原文件夹，不会重复创建。

## ❓ 常见问题

<details>
<summary><b>会不会误收其它对话的文件？</b></summary>
不会。多个对话并行时，只自动收纳「本对话工具明确创建」的文件（write/edit/conv_rename）；只有工作区被一个对话独占时才启用兜底扫描。以 <code>.</code> 开头的文件与对话开始前就存在的文件永远不动。
</details>

<details>
<summary><b>归档对话后文件夹去哪了？</b></summary>
你在 DSH 里归档对话，文件夹自动从 <code>对话/</code> 移入 <code>对话归档/</code>；解除归档自动移回。即使插件停机期间你归档了对话，插件下次启动时也会按 DSH 的真实归档名单对账纠正。
</details>

<details>
<summary><b>文件会丢吗？</b></summary>
正常情况下不会：插件不会覆盖既有文件，每一步移动都有日志，最坏情况是某次移动因目标已存在而跳过（下回合再收）。唯一的删除入口是 <code>conv_delete</code>，它需要用户明确确认，并会把删除范围写入审计日志。
</details>

<details>
<summary><b>怎么删除一个对话？</b></summary>
直接对 Agent 说「删除对话 XXX」，或先用 <code>conv_list</code> 找到会话 ID 再删，也可以在侧栏对话上右键「删除会话」。删除前会弹出确认卡片；确认后会话存储、工作区登记、归档/置顶记录、专属文件夹都会被清理。当前对话与正在生成回复的对话不能删除；**已经打开过、只是加载在内存里的对话可以直接删除，不需要重启 DSH**，删除后刷新页面也不会再出现。
</details>

<details>
<summary><b>怎么改分类规则？</b></summary>
编辑 <code>cordis.patch.yml</code> 的 <code>categories</code>，例如把 <code>sql</code> 从代码移到数据类。无法识别的扩展名一律落入「其他」，不会丢。
</details>

<details>
<summary><b>能不能关掉自动整理？</b></summary>
能。把 <code>autoCollect</code>/<code>autoOrganize</code> 设为 <code>false</code>，需要时用 <code>conv_organize</code> 手动整理。
</details>

<details>
<summary><b>README.md 和 .dsh-moves.jsonl 是什么？</b></summary>
都是插件维护的文件：README.md 记录分类规则和整理记录（请勿修改），.dsh-moves.jsonl 是移动日志（超过约 1MB 自动裁剪保留最近记录）。两者都不参与整理。
</details>

<details>
<summary><b>删除对话后，侧栏里的子代理（Agent）怎么还在？</b></summary>
删除会清理会话存储、文件夹与登记记录，但已在内存中运行的子代理进程要等 DSH 重启后才会消失（DSH 没有公开的进程销毁接口）。这不影响删除结果，重启后即干净。
</details>

<details>
<summary><b>对话文件夹突然不被识别了怎么办？</b></summary>
极少数情况下文件夹里的隐藏标记（<code>.dsh-conversation.json</code>）丢失（如被杀毒/同步工具误删），插件会把它当作普通文件夹，不再跟随归档与改名。数据不会丢：文件都在原处。把文件手动移回 <code>对话/</code> 下，或联系插件作者协助补标记即可。
</details>

## 🧑‍💻 开发

```bash
git clone https://github.com/Xue080315/dsh-conversation-organizer.git
cd dsh-conversation-organizer
```

- 源码无依赖、无构建步骤：Host 侧逻辑与工具在 `index.js`，Web 右键菜单在 `client.js`；`cordis.patch.yml` 声明插件元信息与配置。
- 修改后语法检查：`node --check index.js`
- 回归测试（33 个用例，覆盖防覆盖/大小写改名/符号链接越界/归档跟随/启动对账/删除预览与确认/保留文件夹选项/已加载对话直接删除并从内存移除/退路通知/会话命令/跨工作区删除/上级会话保护/删除后不重建文件夹/孤儿文件夹清扫/Web 右键菜单/启动清理/数据目录迁移/日志裁剪等）：
   `node --test --test-isolation=none safety.test.mjs`
- 热加载：用 plugin_manager 对该目录 `remove_bundle` 再 `install_bundle`。

## 📄 许可证

[PolyForm Noncommercial License 1.0.0](LICENSE) —— 免费用于个人、学习、公益等**非商业**用途；**禁止商用**。详见 [LICENSE](LICENSE)。版权声明见 [NOTICE](NOTICE)。

## 🙏 致谢

- [DeepSeek Harness](https://github.com/deepseek-ai/DeepSeek-Harness) 插件体系
- [PolyForm Project](https://polyformproject.org) 许可证文本
