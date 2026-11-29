/**
 * 对话工作区整理（conversation-organizer）
 *
 * 每个对话自动获得一个工作区专属文件夹：
 *  - 会话开始（agent/created）时按时间戳创建，标题生成后自动改名并通知 Agent；
 *  - 每个回合结束时自动收纳工作区顶层新增文件，并按功能把散落文件分入子目录；
 *  - 提供 conv_status / conv_organize / conv_rename 三个工具；
 *  - 只处理对话期间新增的文件，绝不移动对话开始前已存在的文件或目录。
 */
import { randomUUID } from 'node:crypto'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const MARKER = '.dsh-conversation.json'
const README = 'README.md'
const LOG_HEAD = '整理记录'
const FALLBACK_CATEGORY = '其他'
const MAX_TREE = 200
const MAX_LOG_LINES = 120
const MAX_TITLE = 40
const MAX_RESULT = 12000

const DEFAULT_CATEGORIES = {
  代码: 'js ts tsx jsx mjs cjs py java c cpp h hpp cs go rs rb php sh ps1 bat cmd sql html css scss less vue svelte json yaml yml toml xml kt swift dart scala lua r pl ex exs tf sol gradle ipynb',
  文档: 'md txt doc docx pdf rtf odt log rst tex epub mobi',
  图片: 'png jpg jpeg gif webp svg bmp ico tiff psd ai',
  数据: 'csv xlsx xls db sqlite jsonl parquet dta sav',
  演示: 'pptx ppt key odp',
  压缩包: 'zip rar 7z tar gz bz2 xz tgz',
  音视频: 'mp3 wav flac aac ogg m4a mp4 mkv avi mov wmv flv webm',
  字体: 'ttf otf woff woff2',
}

/** 无扩展名但可识别的文件名 → 分类 */
const EXACT_NAMES = {
  dockerfile: '代码',
  makefile: '代码',
  rakefile: '代码',
  gemfile: '代码',
  jenkinsfile: '代码',
  vagrantfile: '代码',
  'cmakelists.txt': '代码',
}

/** Windows 保留设备名（含扩展名形式，如 CON.txt 同样拒绝） */
const RESERVED_DEVICE_RE = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.[^.]*)?$/i

function safeSegment(value) {
  const s = String(value ?? '')
    .replace(/[<>:"/\\|?*\u0000-\u001f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^[. ]+|[. ]+$/g, '')
  if (!s || s === '.' || s === '..') return undefined
  return s.slice(0, MAX_TITLE) || undefined
}

function stamp(date = new Date()) {
  const p = (n) => String(n).padStart(2, '0')
  return `${p(date.getMonth() + 1)}-${p(date.getDate())}-${p(date.getHours())}${p(date.getMinutes())}`
}

function makeUserMessage(text) {
  return {
    role: 'user',
    id: randomUUID(),
    content: [{ type: 'text', text }],
    // runtime-context：与 DSH 运行时上下文同款来源标记——
    // 消息进入模型上下文但不落盘为 user/message 事件，会话标题生成器不会把它当成首条用户提示
    source: { kind: 'runtime-context' },
  }
}

function normalizeConfig(raw = {}) {
  const config = { ...raw }
  config.rootDir = safeSegment(config.rootDir) ?? '对话'
  config.archiveDir = safeSegment(config.archiveDir) ?? '对话归档'
  if (config.rootDir === config.archiveDir) config.archiveDir = '对话归档'
  config.autoCollect = config.autoCollect !== false
  config.autoOrganize = config.autoOrganize !== false
  config.autoRename = config.autoRename !== false
  config.collectGraceMs = Number.isFinite(config.collectGraceMs) ? Math.max(0, Number(config.collectGraceMs)) : 5000
  const categories = {}
  const rawCats = config.categories && typeof config.categories === 'object' && !Array.isArray(config.categories)
    ? config.categories
    : DEFAULT_CATEGORIES
  for (const [name, spec] of Object.entries(rawCats)) {
    const seg = safeSegment(name)
    if (!seg) continue
    const exts = (Array.isArray(spec) ? spec : String(spec ?? '').split(/[\s,]+/))
      .map((e) => String(e).replace(/^\./, '').toLowerCase())
      .filter(Boolean)
    if (exts.length) categories[seg] = exts
  }
  config.categories = categories
  config.categoryNames = Object.keys(categories)
  return config
}

function categoryOf(config, name) {
  const lower = name.toLowerCase()
  const exact = EXACT_NAMES[lower]
  if (exact && config.categories[exact]) return exact
  const dot = lower.lastIndexOf('.')
  if (dot > 0 && dot < lower.length - 1) {
    const ext = lower.slice(dot + 1)
    for (const [cat, exts] of Object.entries(config.categories)) {
      if (exts.includes(ext)) return cat
    }
  }
  return FALLBACK_CATEGORY
}

async function exists(p) {
  try {
    await fs.access(p)
    return true
  } catch {
    return false
  }
}

async function uniquePath(dir, name) {
  const dot = name.lastIndexOf('.')
  const stem = dot > 0 ? name.slice(0, dot) : name
  const ext = dot > 0 ? name.slice(dot) : ''
  let candidate = path.join(dir, name)
  if (!(await exists(candidate))) return candidate
  for (let i = 2; i < 1000; i++) {
    candidate = path.join(dir, `${stem} (${i})${ext}`)
    if (!(await exists(candidate))) return candidate
  }
  return path.join(dir, `${stem}-${Date.now()}${ext}`)
}

/**
 * 安全移动：绝不覆盖已存在的目标（数据安全第一道防线）。
 * Node/libuv 在 Windows 上用 MoveFileExW(MOVEFILE_REPLACE_EXISTING|MOVEFILE_COPY_ALLOWED) 实现 rename，
 * 目标文件已存在时会被静默替换——所以 lstat 预检必须在所有平台生效，不能只做 POSIX。
 */
async function safeRename(src, dst) {
  try {
    await fs.lstat(dst)
    const err = new Error(`目标已存在，拒绝覆盖：${dst}`)
    err.code = 'EEXIST'
    throw err
  } catch (err) {
    if (err.code === 'ENOENT') { /* 目标不存在，可继续 */ } else throw err
  }
  await fs.rename(src, dst)
}

/** 追加一条移动日志到会话文件夹（只增不删，作为可回溯的搬运凭证）。 */
async function journalMove(folder, from, to, kind) {
  try {
    const line = JSON.stringify({ t: Date.now(), from, to, kind }) + '\n'
    await fs.appendFile(path.join(folder, '.dsh-moves.jsonl'), line)
  } catch { /* 日志失败不影响主流程 */ }
}

/** root 与 p 均为真实路径（realpath 结果）；判断 p 是否位于 root 之内（含相等）。 */
function isPathInside(root, p) {
  const rel = path.relative(root, p)
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))
}

/** 向上找最深的存在祖先（lstat 不跟随符号链接，悬空链接也算存在）。找不到返回 undefined。 */
async function deepestExistingAncestor(p) {
  let cur = p
  while (true) {
    try {
      await fs.lstat(cur)
      return cur
    } catch { /* 不存在，向上一层 */ }
    const parent = path.dirname(cur)
    if (parent === cur) return undefined
    cur = parent
  }
}

export const inject = ['tools']

export function apply(ctx, rawConfig) {
  const config = normalizeConfig(rawConfig)

  /** rootSessionId -> state */
  const states = new Map()
  /** sessionId -> rootSessionId（子代理会话映射到主会话） */
  const sessionRoots = new Map()
  /** sessionId -> Session */
  const sessionObjs = new Map()
  /** 正在创建中的状态，避免并发重复建夹 */
  const pendingStates = new Map()
  /** rootSessionId -> 本会话经 write/edit/conv_rename 创建的文件绝对路径（防止并发会话互相误收） */
  const knownFiles = new Map()
  /** DSH 持久化归档名单的内存镜像（启动对账与归档事件共同维护）。判断「会话是否仍处于归档」时用它，
   *  防止把已归档会话的文件夹误迁回活跃根（1636 误搬事故的根因类问题）。 */
  const archivedIds = new Set()
  let archivedLoaded = false

  const log = (msg) => {
    try {
      ctx.logger?.warn(`[conversation-organizer] ${msg}`)
    } catch { /* 忽略 */ }
  }
  const agents = () => ctx.get('agents')
  const workingDirectory = () => ctx.get('workingDirectory')

  /** 向上解析主会话；父链无法解析时返回 undefined（子代理事件宁可不处理也不误建夹）。 */
  function resolveRootId(session) {
    let cur = session
    const seen = new Set()
    while (cur && !seen.has(cur.id)) {
      seen.add(cur.id)
      const parent = cur.header?.parentSession
      if (!parent) break
      const parentSession = sessionObjs.get(parent) ?? agents()?.get(parent)?.session
      if (!parentSession) return undefined
      cur = parentSession
    }
    return cur.id
  }

  function workspaceOf(session) {
    const rootId = resolveRootId(session)
    const rootSession = (rootId && sessionObjs.get(rootId)) || session
    const wd = workingDirectory()
    const candidates = [rootSession.header?.cwd, wd?.get(rootSession), wd?.defaultDirectory, process.cwd()]
    for (const c of candidates) {
      if (typeof c === 'string' && c && path.isAbsolute(c)) return c
    }
    return process.cwd()
  }

  async function snapshotTopLevel(workspace) {
    const set = new Set()
    try {
      for (const e of await fs.readdir(workspace, { withFileTypes: true })) set.add(e.name)
    } catch { /* 工作区暂不可读，保持空基线 */ }
    return set
  }

  const categoryLine = () => Object.entries(config.categories)
    .map(([cat, exts]) => `- ${cat}：${exts.map((e) => `.${e}`).join(' ')}`)
    .join('\n')

  /** 按会话串行化 README/marker 写入，避免改名与整理并发时丢日志 */
  const enqueue = (state, op) => {
    const next = state.queue.then(op, op)
    state.queue = next.catch(() => {})
    return next
  }

  async function writeMarkerNow(state) {
    await fs.writeFile(path.join(state.folder, MARKER), JSON.stringify({
      sessionId: state.rootId,
      createdAt: state.createdAt,
      version: 3,
      titleApplied: state.titleApplied,
      appliedTitle: state.appliedTitle ?? null,
      archivedAt: state.archivedAt ?? null,
      baseline: [...state.baseline],
    }))
  }

  async function writeReadmeNow(state) {
    // 重写头部时保留既有「整理记录」段落（改名/恢复会话时不能丢日志）
    const readmePath = path.join(state.folder, README)
    const headTag = `## ${LOG_HEAD}`
    let logSection = ''
    try {
      const old = await fs.readFile(readmePath, 'utf8')
      const idx = old.indexOf(headTag)
      if (idx >= 0) logSection = old.slice(idx + headTag.length).trimEnd()
    } catch { /* 首次创建 */ }
    const head = [
      `# ${path.basename(state.folder)}`,
      '',
      `- 会话：${state.rootId}`,
      `- 创建时间：${new Date(state.createdAt).toLocaleString('zh-CN')}`,
      `- 工作区：${state.workspace}`,
      '',
      '## 分类规则',
      categoryLine(),
      `- 无法归类的文件放入「${FALLBACK_CATEGORY}」；以 . 开头的文件不会被整理`,
      '',
      '## 工具',
      '- conv_status：查看本文件夹当前布局',
      '- conv_organize：手动整理（scope=workspace 时同时收纳工作区顶层新增文件）',
      '- conv_rename：按用户要求重命名或移动文件',
      '',
    ].join('\n')
    await fs.writeFile(readmePath, `${head}\n\n${headTag}${logSection.trim() ? `\n\n${logSection.trim()}` : ''}\n`)
  }

  const writeReadme = (state) => enqueue(state, () => writeReadmeNow(state))

  async function appendLogNow(state, lines) {
    if (!lines.length) return
    const readmePath = path.join(state.folder, README)
    let old = ''
    try {
      old = await fs.readFile(readmePath, 'utf8')
    } catch { /* 首次可能不存在 */ }
    const headTag = `## ${LOG_HEAD}`
    const headIdx = old.indexOf(headTag)
    const head = (headIdx >= 0 ? old.slice(0, headIdx) : old).trimEnd()
    const prevLog = headIdx >= 0
      ? old.slice(headIdx + headTag.length).trim().split('\n').filter(Boolean)
      : []
    const now = new Date()
    const p = (n) => String(n).padStart(2, '0')
    const ts = `${p(now.getHours())}:${p(now.getMinutes())}:${p(now.getSeconds())}`
    const merged = [...prevLog, ...lines.map((l) => `- ${ts} ${l}`)].slice(-MAX_LOG_LINES)
    await fs.writeFile(readmePath, `${head}\n\n${headTag}\n\n${merged.join('\n')}\n`)
  }

  const appendLog = (state, lines) => enqueue(state, () => appendLogNow(state, lines))

  /** 读取 DSH 持久化归档名单并刷新内存镜像；读不到则保持「未知」状态。返回解析后的数据（供启动对账复用）。 */
  async function refreshArchivedIds() {
    try {
      const home = process.env.DSH_HOME ?? path.join(os.homedir(), '.dsh')
      const raw = await fs.readFile(path.join(home, 'storages', 'workspace.json'), 'utf8')
      const data = JSON.parse(raw)
      archivedIds.clear()
      for (const id of Array.isArray(data?.global?.archivedSessionIds) ? data.global.archivedSessionIds : []) {
        archivedIds.add(id)
      }
      archivedLoaded = true
      return data
    } catch { /* 读不到则维持未知状态 */ }
    return undefined
  }

  /** 会话当前是否仍被 DSH 判定为归档（未加载名单时先现场读一次）。 */
  async function isArchivedNow(sessionId) {
    if (!archivedLoaded) await refreshArchivedIds()
    return archivedIds.has(sessionId)
  }

  async function createState(rootId, session) {
    const workspace = workspaceOf(session)
    const rootDirAbs = path.resolve(workspace, config.rootDir)
    const archiveDirAbs = path.resolve(workspace, config.archiveDir)
    let folder
    let createdAt = Date.now()
    let titleApplied = false
    let appliedTitle = null
    let archivedAt = null
    let migrated = false
    let savedBaseline
    // 先尝试通过标记文件找回既有文件夹（重启/恢复后复用），并恢复存档基线；
    // 同时搜索活跃根与归档根：从归档根找回且 DSH 名单确认已不在归档状态时迁回活跃根
    for (const root of [rootDirAbs, archiveDirAbs]) {
      let entries = []
      try {
        entries = await fs.readdir(root, { withFileTypes: true })
      } catch { continue }
      for (const e of entries) {
        if (!e.isDirectory() || e.name.startsWith('.')) continue
        try {
          const data = JSON.parse(await fs.readFile(path.join(root, e.name, MARKER), 'utf8'))
          if (data && data.sessionId === rootId) {
            folder = path.join(root, e.name)
            createdAt = Number(data.createdAt) || Date.now()
            titleApplied = data.titleApplied === true
            appliedTitle = typeof data.appliedTitle === 'string' ? data.appliedTitle : null
            archivedAt = Number(data.archivedAt) || null
            if (Array.isArray(data.baseline)) savedBaseline = data.baseline
            break
          }
        } catch { /* 非本会话或标记损坏，继续找 */ }
      }
      if (folder) break
    }
    if (!folder) {
      // 同一分钟内开多个对话时名称会撞车：追加随机后缀，避免共用/覆盖标记
      let name = `对话-${stamp()}`
      let candidate = path.join(rootDirAbs, name)
      if (await exists(candidate)) {
        name = `${name}-${randomUUID().slice(0, 4)}`
        candidate = path.join(rootDirAbs, name)
      }
      folder = candidate
      await fs.mkdir(folder, { recursive: true })
    } else if (path.dirname(folder) === archiveDirAbs && !(await isArchivedNow(rootId))) {
      // 迁回活跃根：仅当 DSH 名单确认该会话已不在归档状态时（解除归档 / 旧版本遗留）。
      // 仍在归档名单中的会话保持原位——防止启动补发事件把归档文件夹误搬回活跃根。
      await fs.mkdir(rootDirAbs, { recursive: true })
      const target = await uniquePath(rootDirAbs, path.basename(folder))
      const fromFolder = folder
      try {
        await safeRename(fromFolder, target)
        await journalMove(target, fromFolder, target, 'unarchive')
        folder = target
        archivedAt = null
        migrated = true
      } catch (err) {
        log(`文件夹迁回活跃根失败：${err?.message}`)
      }
    }
    const baseline = savedBaseline ? new Set(savedBaseline) : await snapshotTopLevel(workspace)
    const state = {
      rootId,
      workspace,
      folder,
      baseline,
      titleApplied,
      appliedTitle,
      archivedAt,
      migrated,
      createdAt,
      knownFiles: knownFiles.get(rootId) ?? knownFiles.set(rootId, new Set()).get(rootId),
      queue: Promise.resolve(),
    }
    await writeMarkerNow(state)
    await writeReadme(state)
    return state
  }

  async function ensureState(session) {
    const rootId = resolveRootId(session)
    if (!rootId) return undefined
    const existing = states.get(rootId)
    if (existing) return existing
    if (pendingStates.has(rootId)) return pendingStates.get(rootId)
    const pending = createState(rootId, session)
      .then((s) => {
        states.set(rootId, s)
        return s
      })
      .finally(() => pendingStates.delete(rootId))
    pendingStates.set(rootId, pending)
    return pending
  }

  /** 本工作区是否只有当前会话一个活跃状态（用于兜底扫描的归属判断） */
  function soleOwner(state) {
    for (const other of states.values()) {
      if (other !== state && other.workspace === state.workspace) return false
    }
    return true
  }

  /** 收纳 + 分类。dry=true 只算计划不动文件。grace：跳过最近修改的文件（防写一半被搬）。 */
  async function tidy(state, { collect, organize, grace = config.collectGraceMs, dry = false } = {}) {
    const moves = []
    const now = Date.now()
    const convBasename = path.basename(state.folder)
    const rootDirBasename = path.basename(path.dirname(state.folder))
    if (collect) {
      let entries = []
      try {
        entries = await fs.readdir(state.workspace, { withFileTypes: true })
      } catch { /* 忽略 */ }
      for (const e of entries) {
        if (!e.isFile()) continue
        if (e.name.startsWith('.')) continue
        if (state.baseline.has(e.name)) continue
        if (e.name === convBasename || e.name === rootDirBasename) continue
        const source = path.join(state.workspace, e.name)
        // 归属保护：只收本会话工具明确创建的文件；兜底扫描仅在独占工作区时启用
        const known = state.knownFiles.has(source)
        if (!known && !soleOwner(state)) continue
        let st
        try {
          st = await fs.stat(source)
        } catch { continue }
        if (grace > 0 && now - st.mtimeMs < grace) continue
        const dest = await uniquePath(state.folder, e.name)
        if (dry) {
          moves.push({ from: source, to: dest, kind: 'collect' })
          continue
        }
        try {
          await safeRename(source, dest)
          await journalMove(state.folder, source, dest, 'collect')
          moves.push({ from: source, to: dest, kind: 'collect' })
        } catch (err) {
          log(`collect 失败：${source} ${err?.message}`)
        }
      }
    }
    if (organize) {
      let entries = []
      try {
        entries = await fs.readdir(state.folder, { withFileTypes: true })
      } catch { /* 忽略 */ }
      for (const e of entries) {
        if (!e.isFile()) continue
        if (e.name === README || e.name === MARKER) continue
        if (e.name.startsWith('.')) continue
        const source = path.join(state.folder, e.name)
        let st
        try {
          st = await fs.stat(source)
        } catch { continue }
        if (grace > 0 && now - st.mtimeMs < grace) continue
        const cat = categoryOf(config, e.name)
        const dir = path.join(state.folder, cat)
        const dest = await uniquePath(dir, e.name)
        if (dry) {
          moves.push({ from: source, to: dest, kind: 'classify' })
          continue
        }
        try {
          await fs.mkdir(dir, { recursive: true })
          await safeRename(source, dest)
          await journalMove(state.folder, source, dest, 'classify')
          moves.push({ from: source, to: dest, kind: 'classify' })
        } catch (err) {
          log(`classify 失败：${source} ${err?.message}`)
        }
      }
    }
    if (!dry && moves.length) {
      await appendLog(state, moves.map((m) => `${path.relative(state.workspace, m.from)} → ${path.relative(state.workspace, m.to)}`))
    }
    return moves
  }

  /** 标题变化时把文件夹改名为「标题-MM-DD」，跟随用户改名（队列内串行，同标题跳过）。 */
  function applyTitle(state, title) {
    return enqueue(state, async () => {
      if (config.autoRename === false) return undefined
      const clean = safeSegment(title)
      if (!clean) return undefined
      // 防御：插件注入通知被误当成标题时（旧版本会话），跳过改名并保留后续改正机会
      if (clean.startsWith('【对话整理】')) return undefined
      if (state.appliedTitle === clean) return undefined
      const now = new Date()
      const p2 = (n) => String(n).padStart(2, '0')
      const base = `${clean}-${p2(now.getMonth() + 1)}-${p2(now.getDate())}`
      const parent = path.dirname(state.folder)
      if (path.basename(state.folder) === base) {
        state.appliedTitle = clean
        state.titleApplied = true
        await writeMarkerNow(state)
        return undefined
      }
      let newName = base
      let target = path.join(parent, newName)
      for (let n = 2; await exists(target); n++) {
        newName = `${base}-${n}`
        target = path.join(parent, newName)
      }
      try {
        await safeRename(state.folder, target)
        await journalMove(target, state.folder, target, 'title-rename')
        state.folder = target
        state.appliedTitle = clean
        state.titleApplied = true
        await writeMarkerNow(state)
        await writeReadmeNow(state)
        return newName
      } catch (err) {
        log(`文件夹改名失败：${err?.message}`)
        return undefined
      }
    })
  }

  /** 把会话文件夹迁移到指定根目录（归档/解除归档跟随用户操作）。kind 用于移动日志：archive/unarchive。 */
  async function moveFolderBetweenRoots(state, toRootAbs, kind) {
    if (path.dirname(state.folder) === toRootAbs) return false
    await fs.mkdir(toRootAbs, { recursive: true })
    const target = await uniquePath(toRootAbs, path.basename(state.folder))
    const from = state.folder
    try {
      await safeRename(from, target)
      await journalMove(target, from, target, kind ?? 'move-root')
    } catch (err) {
      log(`文件夹迁移失败：${err?.message}`)
      return false
    }
    state.folder = target
    await enqueue(state, async () => {
      await writeMarkerNow(state)
      await writeReadmeNow(state)
    })
    return true
  }

  function notify(agentId, text) {
    try {
      const agent = agents()?.get(agentId)
      if (agent && typeof agent.inject === 'function') agent.inject(makeUserMessage(text))
    } catch { /* 忽略 */ }
  }

  async function describeTree(dir, maxDepth, prefix = '', out = [], count = { n: 0 }) {
    if (count.n >= MAX_TREE || maxDepth < 0) return out
    let entries = []
    try {
      entries = await fs.readdir(dir, { withFileTypes: true })
    } catch {
      return out
    }
    entries = entries.filter((e) => !e.name.startsWith('.') && e.name !== MARKER && e.name !== README)
    for (const e of entries) {
      if (count.n >= MAX_TREE) {
        out.push(`${prefix}…（其余省略）`)
        break
      }
      count.n++
      out.push(`${prefix}${e.name}${e.isDirectory() ? '/' : ''}`)
      if (e.isDirectory()) await describeTree(path.join(dir, e.name), maxDepth - 1, `${prefix}  `, out, count)
    }
    return out
  }

  // ---- 会话生命周期 ----

  /** 启动对账：按 DSH 持久化归档名单校正所有工作区中会话文件夹的位置（堵住停机期间归档/误搬等漏洞） */
  async function reconcileArchives() {
    try {
      const data = await refreshArchivedIds()
      if (!data) return
      const workspaces = Object.values(data?.tables?.workspaces ?? {})
      for (const ws of workspaces) {
        const wsPath = ws?.path
        if (typeof wsPath !== 'string' || !path.isAbsolute(wsPath)) continue
        try {
          if (!(await fs.stat(wsPath)).isDirectory()) continue
        } catch { continue }
        const rootDirAbs = path.resolve(wsPath, config.rootDir)
        const archiveDirAbs = path.resolve(wsPath, config.archiveDir)
        if (rootDirAbs === archiveDirAbs) continue
        for (const root of [rootDirAbs, archiveDirAbs]) {
          let entries = []
          try {
            entries = await fs.readdir(root, { withFileTypes: true })
          } catch { continue }
          for (const e of entries) {
            if (!e.isDirectory() || e.name.startsWith('.')) continue
            const folder = path.join(root, e.name)
            let marker
            try {
              marker = JSON.parse(await fs.readFile(path.join(folder, MARKER), 'utf8'))
            } catch { continue }
            if (!marker || typeof marker.sessionId !== 'string') continue
            const isArchived = archivedIds.has(marker.sessionId)
            const shouldBeIn = isArchived ? archiveDirAbs : rootDirAbs
            if (path.dirname(folder) === shouldBeIn) continue
            const target = await uniquePath(shouldBeIn, path.basename(folder))
            try {
              await fs.mkdir(shouldBeIn, { recursive: true })
              await safeRename(folder, target)
              await journalMove(target, folder, target, isArchived ? 'reconcile-archive' : 'reconcile-unarchive')
              marker.version = 3
              marker.archivedAt = isArchived ? Date.now() : null
              await fs.writeFile(path.join(target, MARKER), JSON.stringify(marker))
              log(`启动对账：${path.basename(folder)} → ${path.basename(shouldBeIn)}`)
            } catch (err) {
              log(`启动对账失败：${path.basename(folder)} ${err?.message}`)
            }
          }
        }
      }
    } catch { /* 无存储文件或不可读时跳过 */ }
  }
  reconcileArchives().catch(() => {})

  ctx.on('session/created', (session) => {
    try {
      sessionObjs.set(session.id, session)
    } catch { /* 忽略 */ }
  })

  ctx.on('session/event', (session, event) => {
    try {
      sessionObjs.set(session.id, session)
      const isRoot = session.header?.origin !== 'subagent'
      let rootId
      if (isRoot) {
        rootId = session.id
        sessionRoots.set(session.id, rootId)
        if (!states.has(rootId) && !pendingStates.has(rootId)) {
          ensureState(session).catch(() => {})
        }
      } else {
        rootId = resolveRootId(session)
        if (rootId) sessionRoots.set(session.id, rootId)
      }
      // 标题生成：改名并通知（先确保状态就绪，兼容旧会话懒建夹时序）
      if (event?.type === 'session/title' && isRoot) {
        const title = event.data?.title
        if (title) {
          const run = async () => {
            const state = states.get(session.id) ?? await ensureState(session)
            if (!state) return
            const newName = await applyTitle(state, title)
            if (newName) {
              notify(session.id, `【对话整理】本对话的专属文件夹已改名为「${newName}」：\n${state.folder}\n后续新建文件请写入该新路径（旧路径已失效），可用 conv_status 随时查看布局。`)
            }
          }
          run().catch(() => {})
        }
      }
      // 回合结束：仅主会话触发自动整理
      if (event?.type === 'turn/end' && rootId === session.id) {
        const state = states.get(rootId)
        if (state) {
          // 每回合核对一次标题（不依赖 agent/created，重启前也能跟上标题变化）
          const sessionTitle = ctx.get('sessionTitle')
          if (sessionTitle) {
            try {
              const snap = sessionTitle.get(session)
              if (snap?.title) {
                applyTitle(state, snap.title)
                  .then((newName) => {
                    if (newName) {
                      notify(session.id, `【对话整理】本对话的专属文件夹已改名为「${newName}」：\n${state.folder}\n后续新建文件请写入该新路径（旧路径已失效），可用 conv_status 随时查看布局。`)
                    }
                  })
                  .catch(() => {})
              }
            } catch { /* 忽略 */ }
          }
          tidy(state, { collect: config.autoCollect, organize: config.autoOrganize })
            .then((moves) => {
              if (!moves.length) return
              const shown = moves.slice(0, 12).map((m) => `  ${path.relative(state.workspace, m.from)} → ${path.relative(state.workspace, m.to)}`)
              const more = moves.length > 12 ? `  …共 ${moves.length} 项` : ''
              notify(rootId, `【对话整理】本回合自动整理完成，共 ${moves.length} 项：\n${shown.join('\n')}${more}`)
            })
            .catch(() => {})
        }
      }
    } catch (err) {
      log(`session/event 处理失败：${err?.message}`)
    }
  })

  ctx.on('session/disposed', (session) => {
    try {
      sessionObjs.delete(session.id)
      sessionRoots.delete(session.id)
      // 保留 states/knownFiles：主会话归档后其子代理可能仍在调用 conv_* 工具；
      // 文件夹状态在磁盘上依然有效，进程重启时自然重建。
    } catch { /* 忽略 */ }
  })

  // ---- 跟随用户归档 / 解除归档：文件夹在「对话」与「对话归档」之间迁移 ----

  async function stateForSessionId(sessionId) {
    let state = states.get(sessionId)
    if (state) return state
    const session = sessionObjs.get(sessionId) ?? agents()?.get(sessionId)?.session
    if (!session) return undefined
    return ensureState(session)
  }

  ctx.on('workspace/session-archived', async (request) => {
    try {
      const sessionId = request?.sessionId
      if (!sessionId) return
      archivedIds.add(sessionId)
      const state = await stateForSessionId(sessionId)
      if (!state) return
      state.archivedAt = Date.now()
      const moved = await moveFolderBetweenRoots(state, path.resolve(state.workspace, config.archiveDir), 'archive')
      if (!moved) await enqueue(state, () => writeMarkerNow(state))
    } catch (err) {
      log(`归档迁移处理失败：${err?.message}`)
    }
  })

  ctx.on('workspace/session-unarchiving', async (request) => {
    try {
      const sessionId = request?.sessionId
      if (!sessionId) return
      archivedIds.delete(sessionId)
      const state = await stateForSessionId(sessionId)
      if (!state) return
      state.archivedAt = null
      await moveFolderBetweenRoots(state, path.resolve(state.workspace, config.rootDir), 'unarchive')
    } catch (err) {
      // 不向外抛出：整理失败不能反过来阻止用户解除归档
      log(`解除归档迁移处理失败：${err?.message}`)
    }
  })

  // 记录本会话经 write/edit/conv_rename 创建的文件，供回合结束收纳时做归属判断
  ctx.on('tools/result', (exec) => {
    try {
      const name = exec?.name
      let relPath
      if (name === 'write' || name === 'edit') relPath = exec.arguments?.file_path
      else if (name === 'conv_rename') relPath = exec.arguments?.target
      if (typeof relPath !== 'string' || !relPath) return
      const agentId = exec?.agent?.id
      if (!agentId) return
      const session = sessionObjs.get(agentId) ?? agents()?.get(agentId)?.session
      if (!session) return
      const rootId = resolveRootId(session)
      if (!rootId) return
      const wd = workingDirectory()
      const base = wd?.get(session) ?? states.get(rootId)?.workspace ?? workspaceOf(session)
      const abs = path.resolve(base, relPath)
      const rel = path.relative(states.get(rootId)?.workspace ?? base, abs)
      if (rel.startsWith('..') || path.isAbsolute(rel)) return
      if (!knownFiles.has(rootId)) knownFiles.set(rootId, new Set())
      knownFiles.get(rootId).add(abs)
    } catch { /* 忽略 */ }
  })

  ctx.on('agent/created', async (payload) => {
    try {
      const agent = payload?.agent
      const session = agent?.session
      if (!agent?.id || !session) return
      sessionObjs.set(session.id, session)
      const rootId = resolveRootId(session)
      if (rootId) sessionRoots.set(session.id, rootId)
      const isRoot = session.header?.origin !== 'subagent'
      let state = states.get(rootId)
      if (isRoot && !state) {
        try {
          state = await ensureState(session)
        } catch (err) {
          log(`agent/created 建夹失败：${err?.message}`)
          return
        }
      }
      if (!state) return
      // 补改名：会话恢复时若已有标题而文件夹名不匹配（标题在插件停机期间生成/用户改过名），立即跟上
      const sessionTitle = ctx.get('sessionTitle')
      if (isRoot && sessionTitle) {
        try {
          const snap = sessionTitle.get(session)
          if (snap?.title) {
            const newName = await applyTitle(state, snap.title)
            if (newName) {
              notify(agent.id, `【对话整理】本对话的专属文件夹已改名为「${newName}」：\n${state.folder}\n后续新建文件请写入该新路径（旧路径已失效），可用 conv_status 随时查看布局。`)
            }
          }
        } catch { /* 忽略 */ }
      }
      const intro = isRoot ? '本对话的专属文件夹' : '你所属对话的专属文件夹'
      notify(agent.id, [
        `【对话整理】${intro}：${state.folder}${state.migrated ? '（已从归档区迁回）' : ''}`,
        `请把本对话中新建的文件写入该文件夹，并按功能放入子目录：${config.categoryNames.join('、')}；无法归类的放「${FALLBACK_CATEGORY}」。`,
        '每回合结束时插件会自动收纳工作区顶层由本对话新建的文件并分类（多个对话并行时只收本对话工具创建的文件），位置变化会以通知告知；找不到自己创建的文件时先运行 conv_status。',
        '当用户在 DSH 中归档本对话时，文件夹会自动移入「对话归档」目录；解除归档时移回。工具：conv_status（查看布局）、conv_organize（手动整理）、conv_rename（按用户要求改名/移动）。文件夹中的 README.md 由插件维护，不要修改。',
      ].join('\n'))
    } catch (err) {
      log(`agent/created 处理失败：${err?.message}`)
    }
  })

  // ---- 系统提示 ----

  const sysPrompt = ctx.get('systemPrompt')
  sysPrompt?.section({
    name: 'conversation-organizer',
    order: 100,
    text: () => [
      '【对话工作区整理规则】',
      '1. 本对话有一个专属文件夹（会话开始时已通知其路径，可随时用 conv_status 查看）。',
      `2. 本对话中新建的文件都写入该文件夹，并按功能放入子目录：${config.categoryNames.join('、')}；无法归类的放「${FALLBACK_CATEGORY}」。`,
      '3. 每回合结束时插件会自动把工作区顶层由本对话新建的文件收进该文件夹并分类（多个对话并行时只收本对话工具创建的文件），移动结果以通知告知；找不到自己创建的文件时先运行 conv_status。',
      '4. 用户要求改名或移动文件时用 conv_rename；需要手动整理时用 conv_organize。',
      '5. 用户在 DSH 中归档/解除归档本对话时，文件夹会自动移入/移出「对话归档」目录；路径变化以通知或 conv_status 为准。',
      '6. 该文件夹中的 README.md 由插件维护，不要修改或删除。',
    ].join('\n'),
  })

  // ---- 工具 ----

  const textBlock = (value) => [{
    type: 'text',
    text: typeof value === 'string' ? value.slice(0, MAX_RESULT) : JSON.stringify(value, null, 2).slice(0, MAX_RESULT),
  }]

  function sessionFor(exec) {
    const id = exec?.agent?.id
    if (!id) return undefined
    let session = sessionObjs.get(id)
    if (!session) {
      const a = agents()?.get(id)
      session = a?.session
      if (session) sessionObjs.set(id, session)
    }
    return session
  }

  ctx.effect(() => {
    const disposeStatus = ctx.tools.register({
      name: 'conv_status',
      description: '查看本对话专属文件夹的路径、分类规则与当前文件布局（对话工作区整理插件）。',
      parameters: {
        type: 'object',
        properties: {},
        additionalProperties: false,
      },
      output: {
        schema: { type: 'object', additionalProperties: true },
        render: (args, value) => textBlock(value),
      },
      timeoutMs: 15000,
      async execute(args, exec) {
        const session = sessionFor(exec)
        if (!session) throw new Error('无法定位当前会话')
        const state = await ensureState(session)
        if (!state) throw new Error('无法定位当前会话的父会话')
        return {
          folder: state.folder,
          workspace: state.workspace,
          categories: config.categoryNames,
          layout: await describeTree(state.folder, 2),
        }
      },
    })

    const disposeOrganize = ctx.tools.register({
      name: 'conv_organize',
      description: '整理本对话专属文件夹：把文件夹根部的散落文件按扩展名分入功能子目录；scope=workspace 时同时把工作区顶层本对话期间新增的文件收进该文件夹。dryRun=true 只返回计划不执行。',
      parameters: {
        type: 'object',
        properties: {
          scope: {
            type: 'string',
            enum: ['folder', 'workspace'],
            description: 'folder 只整理会话文件夹内部；workspace 同时收纳工作区顶层新增文件。默认 folder。',
          },
          dryRun: {
            type: 'boolean',
            description: '为 true 时只返回将要执行的移动计划，不实际移动。默认 false。',
          },
        },
        additionalProperties: false,
      },
      output: {
        schema: { type: 'object', additionalProperties: true },
        render: (args, value) => textBlock(value),
      },
      timeoutMs: 60000,
      async execute(args = {}, exec) {
        const session = sessionFor(exec)
        if (!session) throw new Error('无法定位当前会话')
        const state = await ensureState(session)
        if (!state) throw new Error('无法定位当前会话的父会话')
        const dry = args.dryRun === true
        const collect = args.scope === 'workspace'
        const moves = await tidy(state, { collect, organize: true, grace: 0, dry })
        return { folder: state.folder, dryRun: dry, moved: moves.length, moves }
      },
    })

    const disposeRename = ctx.tools.register({
      name: 'conv_rename',
      description: '按用户要求重命名或移动工作区内的文件/文件夹。source 与 target 均为相对工作区根目录的路径（也接受工作区内的绝对路径），不能移出工作区，也不能移动工作区根目录或归档目录本身。',
      parameters: {
        type: 'object',
        properties: {
          source: { type: 'string', description: '原路径（相对工作区根，或工作区内的绝对路径）。' },
          target: { type: 'string', description: '新路径（相对工作区根，或工作区内的绝对路径）；父目录不存在时自动创建。' },
        },
        required: ['source', 'target'],
        additionalProperties: false,
      },
      output: {
        schema: { type: 'object', additionalProperties: true },
        render: (args, value) => textBlock(value),
      },
      timeoutMs: 30000,
      async execute(args = {}, exec) {
        const session = sessionFor(exec)
        if (!session) throw new Error('无法定位当前会话')
        const state = await ensureState(session)
        if (!state) throw new Error('无法定位当前会话的父会话')
        const ws = state.workspace
        const rootDirAbs = path.resolve(ws, config.rootDir)
        const archiveDirAbs = path.resolve(ws, config.archiveDir)
        const resolve = (p) => {
          if (typeof p !== 'string' || !p.trim()) throw new Error('路径不能为空')
          const abs = path.resolve(ws, p)
          const rel = path.relative(ws, abs)
          if (rel.startsWith('..') || path.isAbsolute(rel)) throw new Error(`路径超出工作区：${p}`)
          if (process.platform === 'win32' && rel.includes(':')) throw new Error(`路径含非法字符（不允许数据流冒号）：${p}`)
          return abs
        }
        const source = resolve(args.source)
        const target = resolve(args.target)
        if (source === ws) throw new Error('不能移动工作区根目录')
        if (source === rootDirAbs || source === archiveDirAbs) throw new Error('不能移动归档目录本身')
        if (target === ws) throw new Error('不能把路径移动到工作区根目录本身')
        if (RESERVED_DEVICE_RE.test(path.basename(target))) throw new Error(`目标名是系统保留名称：${path.basename(target)}`)
        try {
          await fs.stat(source)
        } catch {
          throw new Error(`源路径不存在：${args.source}`)
        }
        // 符号链接/junction 越界防护：真实路径必须始终位于工作区真实路径之内。
        // 源只校验父目录（源本身若是链接，移动的是链接本身，安全）；
        // 目标先校验最深存在祖先（防 mkdir 顺着链接在工作区外建目录），mkdir 后再校验最终父目录。
        let wsReal
        try {
          wsReal = await fs.realpath(ws)
        } catch {
          throw new Error(`工作区不可达：${ws}`)
        }
        const ensureInside = async (p, label) => {
          let real
          try {
            real = await fs.realpath(p)
          } catch {
            throw new Error(`${label}无法解析（可能经过悬空符号链接），已拒绝：${p}`)
          }
          if (!isPathInside(wsReal, real)) throw new Error(`${label}经符号链接指向工作区之外，已拒绝：${p}`)
        }
        await ensureInside(path.dirname(source), '源路径')
        const targetParent = path.dirname(target)
        const ancestor = await deepestExistingAncestor(targetParent)
        if (ancestor && ancestor !== targetParent) await ensureInside(ancestor, '目标路径')
        await fs.mkdir(targetParent, { recursive: true })
        await ensureInside(targetParent, '目标路径')
        const sameFile = process.platform === 'win32'
          ? source.toLowerCase() === target.toLowerCase()
          : source === target
        if (sameFile) {
          // 重命名成自己（POSIX no-op）或 Windows 仅改大小写：目标就是源本身，不存在覆盖风险，
          // 不能走 safeRename（其 lstat 预检会把源自己当成「已存在目标」拒绝）。
          await fs.rename(source, target)
          return { from: source, to: target, workspaceRelative: path.relative(ws, target), adjusted: false }
        }
        let dest = target
        dest = (await exists(target)) ? await uniquePath(targetParent, path.basename(target)) : target
        await safeRename(source, dest)
        const journalFolder = source === state.folder ? dest : state.folder
        await journalMove(journalFolder, source, dest, 'user-rename')
        if (source === state.folder) {
          state.folder = dest
          state.titleApplied = true
          await enqueue(state, async () => {
            await writeMarkerNow(state)
            await writeReadmeNow(state)
          })
        }
        return { from: source, to: dest, workspaceRelative: path.relative(ws, dest), adjusted: dest !== target }
      },
    })

    return () => {
      disposeStatus()
      disposeOrganize()
      disposeRename()
    }
  })
}
