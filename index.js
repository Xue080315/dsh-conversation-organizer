/**
 * 对话工作区整理（dsh-harbor）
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

/** 移动日志上限：超过时裁剪保留最近记录，防止无限增长。 */
const MOVE_LOG_MAX_BYTES = 1024 * 1024
const MOVE_LOG_MAX_LINES = 4000

/** 追加一条移动日志到会话文件夹（超过上限自动裁剪，保留最近记录作为搬运凭证）。 */
async function journalMove(folder, from, to, kind) {
  try {
    const logPath = path.join(folder, '.dsh-moves.jsonl')
    await fs.appendFile(logPath, JSON.stringify({ t: Date.now(), from, to, kind }) + '\n')
    let st
    try { st = await fs.stat(logPath) } catch { return }
    if (st.size > MOVE_LOG_MAX_BYTES) {
      const lines = (await fs.readFile(logPath, 'utf8')).split('\n').filter(Boolean)
      if (lines.length > MOVE_LOG_MAX_LINES) {
        await fs.writeFile(logPath, lines.slice(-MOVE_LOG_MAX_LINES).join('\n') + '\n')
      }
    }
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

/** 人类可读的字节数。 */
function humanBytes(n) {
  const value = Number(n) || 0
  if (value < 1024) return `${value} B`
  const units = ['KB', 'MB', 'GB', 'TB']
  let v = value / 1024
  let i = 0
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i++ }
  return `${v >= 10 ? v.toFixed(0) : v.toFixed(1)} ${units[i]}`
}

/** 递归统计目录内文件数量与总字节数（限制数量上限，不跟随符号链接；失败按 0 计）。 */
async function countTree(dir, budget = { files: 0, bytes: 0, limit: 20000 }) {
  let entries = []
  try {
    entries = await fs.readdir(dir, { withFileTypes: true })
  } catch {
    return budget
  }
  for (const e of entries) {
    if (budget.files >= budget.limit) break
    const p = path.join(dir, e.name)
    if (e.isDirectory()) {
      await countTree(p, budget)
    } else if (e.isFile()) {
      try {
        const st = await fs.stat(p)
        budget.files++
        budget.bytes += Number(st.size) || 0
      } catch { /* 忽略 */ }
    }
  }
  return budget
}

/** DSH 主目录（会话存储与插件的审计日志都在这里）。 */
function dshHomePath() {
  return process.env.DSH_HOME ?? path.join(os.homedir(), '.dsh')
}

/** 插件在 DSH_HOME 下的数据目录名（1.3.0 起为 dsh-harbor，旧版本为 conversation-organizer）。 */
const DATA_DIR_NAME = 'dsh-harbor'
const LEGACY_DATA_DIR_NAME = 'conversation-organizer'
/** 解析结果缓存：按 DSH_HOME 区分（DSH_HOME 变更时重新解析；迁移失败回退旧目录保证日志不丢）。 */
let dataDirHome = null
let dataDirResolved = null

/** 当前数据目录（未初始化时按新名兜底）。 */
function dataDir() {
  const home = dshHomePath()
  return (dataDirResolved && dataDirHome === home) ? dataDirResolved : path.join(home, DATA_DIR_NAME)
}

/** 解析/迁移数据目录：旧目录自动改名为新目录；迁移失败则继续用旧目录。 */
async function ensureDataDir() {
  const home = dshHomePath()
  if (dataDirResolved && dataDirHome === home) return dataDirResolved
  const newDir = path.join(home, DATA_DIR_NAME)
  const oldDir = path.join(home, LEGACY_DATA_DIR_NAME)
  const oldExists = await exists(oldDir)
  if (!oldExists) {
    dataDirHome = home
    dataDirResolved = newDir
    return dataDirResolved
  }
  if (await exists(newDir)) {
    // 新旧目录并存（极罕见）：把旧审计日志并入新目录，再清理旧目录
    try {
      const oldLog = path.join(oldDir, 'deletions.jsonl')
      const merged = await fs.readFile(oldLog, 'utf8')
      await fs.appendFile(path.join(newDir, 'deletions.jsonl'), merged)
      await fs.rm(oldDir, { recursive: true, force: true })
    } catch { /* 合并失败保留旧目录，不丢数据 */ }
    dataDirHome = home
    dataDirResolved = newDir
    return dataDirResolved
  }
  try {
    await fs.rename(oldDir, newDir)
    dataDirHome = home
    dataDirResolved = newDir
  } catch {
    dataDirHome = home
    dataDirResolved = oldDir // 迁移失败继续用旧目录
  }
  return dataDirResolved
}

/** 删除审计日志路径：记录每次删除的元数据（不含被删内容），便于事后追溯。 */
function deletionLogPath() {
  return path.join(dataDir(), 'deletions.jsonl')
}

/** 路径统一比较用（Windows 大小写不敏感）。 */
function normPath(p) {
  const s = String(p ?? '')
  return process.platform === 'win32' ? s.toLowerCase() : s
}

/** 递归剥离对象/数组中的 undefined（工具返回值必须是 lossless JSON）。 */
function stripUndefined(value) {
  if (Array.isArray(value)) return value.map(stripUndefined)
  if (value && typeof value === 'object') {
    const out = {}
    for (const [k, v] of Object.entries(value)) {
      if (v === undefined) continue
      out[k] = stripUndefined(v)
    }
    return out
  }
  return value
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
      ctx.logger?.warn(`[dsh-harbor] ${msg}`)
    } catch { /* 忽略 */ }
  }
  const agents = () => ctx.get('agents')
  const workingDirectory = () => ctx.get('workingDirectory')
  const workspaceRegistry = () => ctx.get('workspaceRegistry')

  /** 注册实体的主目录：0.4.0+ 走 environments.mainDirectory(defaultEnvironmentId)；旧版回退 entity.path。 */
  function entityMainDir(registry, entity) {
    if (!registry || !entity) return undefined
    const envId = entity.defaultEnvironmentId
    const envs = registry.environments
    if (envId && typeof envs?.mainDirectory === 'function') {
      try { return envs.mainDirectory(envId) } catch { /* 退回旧版字段 */ }
    }
    if (typeof entity.path === 'string') return entity.path
    return undefined
  }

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
      '- conv_list：列出当前工作区的对话（ID、标题、归档状态）',
      '- conv_delete：彻底删除某个对话（需用户确认）',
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

  /** 本进程内已被删除的会话：阻止并发的事件处理把刚删掉的文件夹重新建出来。 */
  const deletedRoots = new Set()

  async function createState(rootId, session) {
    if (deletedRoots.has(rootId)) return undefined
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
        if (s) states.set(rootId, s)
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
      const registry = workspaceRegistry()
      const wsPaths = (registry?.list?.() ?? [])
        .map((entity) => entityMainDir(registry, entity))
        .filter((p) => typeof p === 'string' && path.isAbsolute(p))
      if (wsPaths.length === 0) {
        // 兜底：直接读存储文件（v2 记录带 path；v3 从 environments 表取主目录）
        const tables = data?.tables ?? {}
        for (const ws of Object.values(tables?.workspaces ?? {})) {
          let p = ws?.path
          if (typeof p !== 'string' && typeof ws?.defaultEnvironmentId === 'string') {
            p = tables?.environments?.[ws.defaultEnvironmentId]?.resources?.[0]?.path
          }
          if (typeof p === 'string' && path.isAbsolute(p) && !wsPaths.includes(p)) wsPaths.push(p)
        }
      }
      for (const wsPath of wsPaths) {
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
  // 数据目录解析/迁移（旧名 conversation-organizer → dsh-harbor），完成后再清理
  ensureDataDir()
    .then(() => cleanupPendingDeletions())
    .catch(() => {})
  // 延迟清扫孤儿文件夹：等 sessionPersistence 就绪后再跑，避免在服务未挂载时误删
  {
    let attempts = 0
    const trySweep = () => {
      attempts += 1
      const persistence = ctx.get('sessionPersistence')
      if (persistence?.list) {
        sweepOrphanFolders().catch(() => {})
        return
      }
      if (attempts < 4) {
        const timer = setTimeout(trySweep, 3000)
        timer?.unref?.()
      }
    }
    const timer = setTimeout(trySweep, 3000)
    timer?.unref?.()
  }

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
        '当用户在 DSH 中归档本对话时，文件夹会自动移入「对话归档」目录；解除归档时移回。工具：conv_status（查看布局）、conv_organize（手动整理）、conv_rename（按用户要求改名/移动）、conv_list（列出工作区对话）、conv_delete（彻底删除某个对话，需用户确认）。文件夹中的 README.md 由插件维护，不要修改。',
      ].join('\n'))
    } catch (err) {
      log(`agent/created 处理失败：${err?.message}`)
    }
  })

  // ---- 删除对话（彻底清理：会话存储 + 工作区归属 + 归档/置顶记录 + 专属文件夹） ----

  /** 找到当前工作区对应的注册实体（workspace.json 里的记录）。 */
  async function workspaceEntityFor(workspace) {
    const registry = workspaceRegistry()
    if (!registry) return undefined
    let real
    try {
      real = await fs.realpath(workspace)
    } catch {
      real = workspace
    }
    const entities = registry.list()
    return entities.find((e) => normPath(entityMainDir(registry, e)) === normPath(real))
      ?? entities.find((e) => normPath(entityMainDir(registry, e)) === normPath(workspace))
  }

  /** 收集所有已知会话头（持久化快照 + 活跃会话），id -> header。 */
  async function knownSessionHeaders() {
    const map = new Map()
    try {
      const persistence = ctx.get('sessionPersistence')
      for (const snap of await persistence?.list?.() ?? []) {
        if (snap?.header?.id) map.set(snap.header.id, snap.header)
      }
    } catch { /* 忽略 */ }
    try {
      for (const session of ctx.get('sessions')?.list?.() ?? []) {
        if (session?.header?.id) map.set(session.header.id, session.header)
      }
    } catch { /* 忽略 */ }
    return map
  }

  /** 目标会话及其全部子代理后代（按 parentSession 闭包），返回 id 数组（目标在前）。 */
  function sessionLineage(headers, targetId) {
    const children = new Map()
    for (const header of headers.values()) {
      const parent = header.parentSession
      if (!parent) continue
      if (!children.has(parent)) children.set(parent, [])
      children.get(parent).push(header.id)
    }
    const ids = []
    const seen = new Set()
    const stack = [targetId]
    while (stack.length) {
      const id = stack.pop()
      if (seen.has(id)) continue
      seen.add(id)
      ids.push(id)
      for (const child of children.get(id) ?? []) stack.push(child)
    }
    return ids
  }

  /** 读取会话标题（活跃会话优先走 sessionTitle，冷会话走 sessionQuery）。读不到返回 undefined。 */
  async function readSessionTitle(sessionId) {
    try {
      const live = sessionObjs.get(sessionId) ?? agents()?.get(sessionId)?.session
      if (live) {
        const snap = ctx.get('sessionTitle')?.get(live)
        if (snap?.title) return snap.title
      }
    } catch { /* 忽略 */ }
    try {
      const snap = await ctx.get('sessionQuery')?.readTitle?.(sessionId)
      return snap?.title
    } catch {
      return undefined
    }
  }

  /** 在工作区两个根目录中查找标记属于任一给定会话的所有文件夹（含重复/残留下标副本）。 */
  async function findConversationFolders(workspace, sessionIds) {
    const idSet = new Set(sessionIds)
    const found = []
    const roots = [path.resolve(workspace, config.rootDir), path.resolve(workspace, config.archiveDir)]
    for (const root of roots) {
      let entries = []
      try {
        entries = await fs.readdir(root, { withFileTypes: true })
      } catch {
        continue
      }
      for (const e of entries) {
        if (!e.isDirectory() || e.name.startsWith('.')) continue
        const folder = path.join(root, e.name)
        try {
          const marker = JSON.parse(await fs.readFile(path.join(folder, MARKER), 'utf8'))
          if (idSet.has(marker?.sessionId)) found.push(folder)
        } catch { /* 继续找 */ }
      }
    }
    return found
  }

  /** 在工作区两个根目录中按标记文件查找会话文件夹（返回第一个匹配）。 */
  async function findConversationFolder(workspace, sessionId) {
    const found = await findConversationFolders(workspace, [sessionId])
    return found[0]
  }

  /** 解析删除目标：完整 ID、唯一 ID 前缀，或标题/文件夹名中的文字。返回 { sessionId, title }。 */
  async function resolveDeleteTarget(workspace, entity, headers, raw) {
    const text = String(raw ?? '').trim()
    if (!text) throw new Error('请提供要删除的对话：会话 ID、唯一 ID 前缀，或标题中的文字')
    const candidates = new Set()
    try {
      for (const id of entity?.sessionIds ?? []) candidates.add(id)
    } catch { /* 忽略 */ }
    for (const header of headers.values()) {
      if (header.cwd && normPath(path.resolve(header.cwd)) === normPath(workspace)) candidates.add(header.id)
    }
    if (candidates.size === 0) throw new Error('当前工作区没有可删除的对话')
    // 1) 完整 ID 精确命中
    if (candidates.has(text)) return { sessionId: text }
    // 2) 唯一 ID 前缀（至少 8 个字符，避免误匹配）
    const prefix = text.length >= 8 ? [...candidates].filter((id) => id.startsWith(text)) : []
    if (prefix.length === 1) return { sessionId: prefix[0] }
    // 3) 标题 / 文件夹名包含匹配
    const lower = text.toLowerCase()
    const matched = []
    for (const id of candidates) {
      const title = await readSessionTitle(id)
      const folder = await findConversationFolder(workspace, id)
      const folderName = folder ? path.basename(folder) : ''
      const hit = (title && title.toLowerCase().includes(lower))
        || (folderName && folderName.toLowerCase().includes(lower))
      if (hit) matched.push({ id, title: title ?? folderName })
    }
    const combined = [...new Map([...prefix.map((id) => ({ id })), ...matched].map((m) => [m.id, m])).values()]
    if (combined.length === 1) return { sessionId: combined[0].id }
    if (combined.length === 0) throw new Error(`未找到与「${text}」匹配的对话；可先用 conv_list 查看全部对话`)
    const list = combined.map((m) => `${m.id}${m.title ? `（${m.title}）` : ''}`).join('\n')
    throw new Error(`「${text}」匹配到多个对话，请给出完整会话 ID：\n${list}`)
  }

  /**
   * 弹出删除确认提示：优先使用用户提问卡片，其次审批弹窗；都没有则拒绝删除（宁可不删）。
   * @returns 'delete'（连同文件夹删除）| 'keep'（只删会话，保留文件夹）| 'cancel'
   * @param allowKeep - 是否允许用户选择「保留文件夹」（工具已指定 keepFolder=true 时不再提供）
   */
  async function askDeletionConfirmation(exec, preview, allowKeep = true) {
    const name = preview.title ? `「${preview.title}」` : preview.sessionId
    const question = `确认永久删除对话${name}？`
    const keepLabel = '仅删除对话，保留文件夹'
    const detailParts = [
      `会话：${preview.sessionId}`,
      preview.createdAt ? `创建时间：${new Date(preview.createdAt).toLocaleString('zh-CN')}` : '',
      preview.folder ? `专属文件夹：${preview.folder}` : '专属文件夹：无',
      preview.folder
        ? `其中 ${preview.folderFiles} 个文件（${humanBytes(preview.folderBytes)}）将随文件夹一并删除（可选择保留）`
        : '',
      preview.descendants > 0 ? `同时删除 ${preview.descendants} 个子代理会话` : '',
      preview.archived ? '该对话当前处于归档状态' : '',
      preview.liveSessions?.length
        ? '该对话当前已加载在内存中（打开过）；删除后会立即从列表与内存中移除，无需重启 DSH'
        : '',
      '此操作不可恢复。',
    ].filter(Boolean)
    const detail = detailParts.join('\n')
    const userQuestions = ctx.get('userQuestions')
    if (userQuestions?.ask) {
      try {
        const answer = await userQuestions.ask({
          questions: [{
            id: 'conv-delete-confirm',
            header: '删除对话',
            question,
            detail,
            options: [
              {
                label: '确认删除',
                description: allowKeep ? '永久删除会话记录与文件夹中的全部文件，不可恢复' : '永久删除会话记录（保留文件夹及其文件）',
              },
              ...(allowKeep ? [{ label: keepLabel, description: '只删除会话记录与工作区归属，保留文件夹及其文件' }] : []),
              { label: '取消', description: '不删除任何内容' },
            ],
            multiSelect: false,
          }],
          ...(exec?.agent ? { agent: exec.agent } : {}),
          ...(exec?.signal ? { signal: exec.signal } : {}),
        })
        const item = answer?.answers?.find((a) => a.id === 'conv-delete-confirm')
        if (!item) return 'cancel'
        const selected = Array.isArray(item.selected) ? item.selected : []
        const chosen = selected[0] ?? (typeof item.custom === 'string' ? item.custom : '')
        if (chosen === '确认删除') return 'delete'
        if (allowKeep && chosen === keepLabel) return 'keep'
        return 'cancel'
      } catch (err) {
        log(`删除确认提问失败：${err?.message}`)
      }
    }
    const approval = ctx.get('approval')
    if (approval?.request && exec?.agent) {
      try {
        const outcome = await approval.request({
          agent: exec.agent,
          toolName: 'conv_delete',
          ...(exec.callId ? { callId: exec.callId } : {}),
          reason: `${question}\n${detail}`,
          displayReason: {
            en: 'Permanently delete this conversation and all of its files. This cannot be undone.',
            zh: `${question}\n${detail}`,
          },
          ...(exec?.signal ? { signal: exec.signal } : {}),
        })
        return outcome === 'allowed-once' ? 'delete' : 'cancel'
      } catch (err) {
        log(`删除确认审批失败：${err?.message}`)
      }
    }
    throw new Error('当前环境没有可用的确认界面（userQuestions/approval 均不可用），已拒绝删除（安全优先）')
  }

  /** 追加一条删除审计日志（元数据，不含被删内容）。 */
  async function journalDeletion(record) {
    try {
      await fs.mkdir(path.dirname(deletionLogPath()), { recursive: true })
      await fs.appendFile(deletionLogPath(), JSON.stringify(record) + '\n')
    } catch { /* 日志失败不影响删除结果 */ }
  }

  /** 当前进程中已加载（打开过）的会话 id 集合。 */
  function loadedSessionIdSet(ids) {
    const set = new Set()
    const store = ctx.get('sessions')
    const agentSvc = agents()
    for (const id of ids) {
      try {
        if (store?.get?.(id) || agentSvc?.get?.(id)?.session) set.add(id)
      } catch { /* 忽略 */ }
    }
    return set
  }

  /** 正在生成回复（turn 尚未结束）的会话 id 集合；无法判断时按「运行中」处理（安全优先）。 */
  function generatingSessionIdSet(ids) {
    const set = new Set()
    const agentSvc = agents()
    const store = ctx.get('sessions')
    if (typeof agentSvc?.turnBoundaryOf !== 'function') return set
    for (const id of ids) {
      try {
        const session = store?.get?.(id) ?? agentSvc.get?.(id)?.session
        if (!session) continue
        const open = agentSvc.turnBoundaryOf(session)?.openTurnStartSeq
        if (open !== null && open !== undefined) set.add(id)
      } catch {
        // 读不到 turn 状态时宁可不删：按运行中处理，避免误删正在写入的会话
        set.add(id)
      }
    }
    return set
  }

  /**
   * 删除单个会话存储目录：直接删除 → 被短暂占用时重试 → 仍失败则移入隔离区。
   * 隔离区位于 DSH_HOME 下，由下次启动的 cleanupPendingDeletions 彻底清理。
   * 返回 { removed } / { pending: 待清理路径 } / { error }。
   */
  async function removeSessionDir(dir) {
    let lastError
    for (let attempt = 0; attempt < 4; attempt++) {
      try {
        await fs.rm(dir, { recursive: true, force: true })
        return { removed: true }
      } catch (err) {
        lastError = err
        if (err?.code === 'ENOENT') return { removed: true }
        const retryable = err?.code === 'EBUSY' || err?.code === 'EPERM' || err?.code === 'EACCES' || err?.code === 'ENOTEMPTY'
        if (!retryable) return { error: err }
        if (attempt < 3) await new Promise((resolve) => setTimeout(resolve, 120 * (attempt + 1)))
      }
    }
    const trashDir = path.join(dataDir(), 'trash', `${Date.now()}-${path.basename(dir)}`)
    try {
      await fs.mkdir(path.dirname(trashDir), { recursive: true })
      await fs.rename(dir, trashDir)
    } catch (err) {
      return { pending: dir, error: lastError ?? err }
    }
    try {
      await fs.rm(trashDir, { recursive: true, force: true })
      return { removed: true }
    } catch (err) {
      return { pending: trashDir, error: err }
    }
  }

  /**
   * 启动时清理上次运行中未能彻底删除的会话存储（此时会话尚未加载）。
   * 只处理审计日志里登记的 pendingDirs 与插件自有的隔离区；仍被本进程加载的会话跳过。
   */
  async function cleanupPendingDeletions() {
    let records = []
    try {
      const raw = await fs.readFile(deletionLogPath(), 'utf8')
      records = raw.split('\n').filter(Boolean).map((line) => {
        try { return JSON.parse(line) } catch { return undefined }
      }).filter(Boolean)
    } catch { /* 没有审计日志也要清理隔离区 */ }
    const cleaned = new Set()
    for (const record of records) {
      if (record?.action === 'cleanup-deletion' && Array.isArray(record.paths)) {
        for (const p of record.paths) cleaned.add(normPath(p))
      }
    }
    // Windows 大小写不敏感：用 normPath 作为去重/查找键，避免同一路径因大小写写成两条
    /** normPath -> { path, sessionId } */
    const pending = new Map()
    const addPending = (p, sessionId) => {
      if (typeof p !== 'string' || !p) return
      const key = normPath(p)
      if (cleaned.has(key) || pending.has(key)) return
      pending.set(key, { path: p, sessionId })
    }
    for (const record of records) {
      if (record?.action !== 'delete-conversation' || !Array.isArray(record.pendingDirs)) continue
      for (const item of record.pendingDirs) {
        const p = typeof item === 'string' ? item : item?.path
        const sessionId = typeof item === 'string' ? record.sessionId : item?.sessionId
        addPending(p, sessionId ?? record.sessionId)
      }
    }
    // 隔离区里的内容全部属于待删除数据（只由本插件写入）
    const trashRoot = path.join(dataDir(), 'trash')
    try {
      for (const entry of await fs.readdir(trashRoot, { withFileTypes: true })) {
        addPending(path.join(trashRoot, entry.name), undefined)
      }
    } catch { /* 无隔离区 */ }
    if (pending.size === 0) return
    const sessionIds = [...new Set([...pending.values()].map((item) => item.sessionId).filter(Boolean))]
    const loaded = loadedSessionIdSet(sessionIds)
    const done = []
    const failed = []
    for (const { path: p, sessionId } of pending.values()) {
      if (sessionId && loaded.has(sessionId)) { failed.push(p); continue }
      try {
        await fs.rm(p, { recursive: true, force: true })
        done.push(p)
      } catch { failed.push(p) }
    }
    if (done.length) {
      await journalDeletion({
        t: Date.now(),
        action: 'cleanup-deletion',
        paths: done,
        ...(failed.length ? { failed } : {}),
      })
    }
  }

  /**
   * 清扫孤儿文件夹：遍历所有工作区的「对话」/「对话归档」，删除那些标记指向的会话
   * 已彻底不存在（不在持久化、不在工作区登记、也不在内存）的文件夹。用于兜底：
   * 无论会话当初是经由本插件删除，还是被其它途径删掉，都不会留下散落文件夹。
   * 安全门：persistence.list() 必须成功且已知会话集合非空；列表读取失败或全空时绝不删除。
   */
  async function sweepOrphanFolders() {
    const persistence = ctx.get('sessionPersistence')
    if (!persistence?.list) return
    let persisted
    try {
      persisted = await persistence.list()
    } catch { return }
    const known = new Set()
    for (const snap of persisted) if (snap?.header?.id) known.add(snap.header.id)
    try {
      const registry = workspaceRegistry()
      for (const entity of registry?.list?.() ?? []) {
        for (const id of entity?.sessionIds ?? []) known.add(id)
      }
    } catch { /* 忽略 */ }
    try {
      for (const session of ctx.get('sessions')?.list?.() ?? []) {
        if (session?.id) known.add(session.id)
      }
    } catch { /* 忽略 */ }
    if (known.size === 0) return
    // 工作区集合：registry 优先，读不到用存储文件的 tables（v2 path / v3 environments）
    const workspaces = new Set()
    try {
      const registry = workspaceRegistry()
      for (const entity of registry?.list?.() ?? []) {
        const p = entityMainDir(registry, entity)
        if (typeof p === 'string' && path.isAbsolute(p)) workspaces.add(p)
      }
    } catch { /* 忽略 */ }
    if (workspaces.size === 0) {
      const data = await refreshArchivedIds()
      const tables = data?.tables ?? {}
      for (const ws of Object.values(tables?.workspaces ?? {})) {
        let p = ws?.path
        if (typeof p !== 'string' && typeof ws?.defaultEnvironmentId === 'string') {
          p = tables?.environments?.[ws.defaultEnvironmentId]?.resources?.[0]?.path
        }
        if (typeof p === 'string' && path.isAbsolute(p)) workspaces.add(p)
      }
    }
    let removed = 0
    for (const wsPath of workspaces) {
      for (const root of [path.resolve(wsPath, config.rootDir), path.resolve(wsPath, config.archiveDir)]) {
        let entries = []
        try {
          entries = await fs.readdir(root, { withFileTypes: true })
        } catch { continue }
        for (const e of entries) {
          if (!e.isDirectory() || e.name.startsWith('.')) continue
          const folder = path.join(root, e.name)
          let sessionId
          try {
            const marker = JSON.parse(await fs.readFile(path.join(folder, MARKER), 'utf8'))
            sessionId = marker?.sessionId
          } catch { continue }
          if (typeof sessionId !== 'string' || known.has(sessionId)) continue
          try {
            await fs.rm(folder, { recursive: true, force: true })
            removed += 1
            await journalDeletion({
              t: Date.now(),
              action: 'cleanup-orphan-folder',
              sessionId,
              folder,
              workspace: wsPath,
            })
            log(`清理孤儿文件夹：${folder}（会话 ${sessionId} 已不存在）`)
          } catch (err) {
            log(`清理孤儿文件夹失败：${folder} ${err?.message}`)
          }
        }
      }
    }
    return removed
  }

  /** 生成删除预览（不含任何删除动作）。 */
  async function buildDeletionPreview(workspace, registry, headers, targetId) {
    const header = headers.get(targetId)
    const title = await readSessionTitle(targetId)
    const folder = await findConversationFolder(workspace, targetId)
    const folderStats = folder ? await countTree(folder) : { files: 0, bytes: 0 }
    const persistence = ctx.get('sessionPersistence')
    const storageDirs = new Set()
    const storageSessions = []
    const lineage = sessionLineage(headers, targetId)
    for (const id of lineage) {
      let snap
      try {
        snap = await persistence?.stat?.(id)
      } catch { snap = undefined }
      if (!snap) continue
      storageSessions.push(id)
      if (typeof snap.location?.path === 'string') storageDirs.add(path.dirname(snap.location.path))
    }
    const archived = !!registry?.archivedSessionIds?.includes?.(targetId)
    const pinned = !!registry?.pinnedSessionIds?.includes?.(targetId)
    return {
      sessionId: targetId,
      title: title ?? undefined,
      createdAt: header?.createdAt,
      archived,
      pinned,
      descendants: lineage.length - 1,
      lineage,
      liveSessions: [...loadedSessionIdSet(lineage)],
      runningSessions: [...generatingSessionIdSet(lineage)],
      folder: folder ?? undefined,
      folderFiles: folderStats.files,
      folderBytes: folderStats.bytes,
      storageDirs: [...storageDirs],
      storageSessions,
    }
  }

  /** 执行彻底删除（调用前必须已由用户确认）。单步失败不中断其余清理，最后汇总错误。 */
  async function performDeletion(exec, workspace, registry, headers, preview, keepFolder) {
    const removed = {
      sessions: [],
      storageDirs: [],
      folder: undefined,
      files: 0,
      bytes: 0,
      unarchived: [],
      unpinned: [],
      detached: [],
      pending: [],
      memoryDetached: [],
      memoryFailed: [],
      errors: [],
    }
    // 0) 先立墓碑：阻止本进程内并发的事件处理（标题生成、回合结束整理等）把文件夹重新建出来
    for (const id of preview.lineage) deletedRoots.add(id)
    // 1) 先撤登记：解除归档/置顶，删除工作区归属（走注册服务，UI 会即时更新）
    for (const id of preview.lineage) {
      try {
        if (registry.archivedSessionIds.includes(id)) {
          await registry.unarchiveSession(id)
          removed.unarchived.push(id)
          archivedIds.delete(id)
        }
        if (registry.pinnedSessionIds.includes(id)) {
          await registry.unpinSession(id)
          removed.unpinned.push(id)
        }
        for (const entity of registry.list()) {
          if (entity.sessionIds.includes(id)) {
            await entity.detachSession(id)
            removed.detached.push(id)
          }
        }
      } catch (err) {
        log(`撤除会话登记失败：${id} ${err?.message}`)
        removed.errors.push(`撤除会话登记失败：${id} ${err?.message}`)
      }
    }
    // 2) 尽力把会话从 DSH 的内存存储中移除：走与正常 agent 销毁相同的 session/disposed 生命周期
    //    （持久化关闭写句柄、客户端收到 api-session/removed），这样刷新/重连后不会再列出已删除会话。
    //    拿不到内部存储时退回为只通知客户端移除（本进程内不再显示，重启 DSH 后彻底消失）。
    //    必须先于删除存储执行：关闭写句柄时会把缓冲区里的最后事件冲刷到磁盘，之后删除才是干净的。
    for (const id of preview.lineage) {
      let detachedInStore = false
      try {
        const entry = ctx.get('sessions')?.store?.get?.(id)
        // 防御：entry 必须确实属于这个会话 id，避免误用陈旧/错位的内部记录
        if (entry && entry.session?.id === id && typeof entry.detach === 'function') {
          entry.detach()
          detachedInStore = true
          removed.memoryDetached.push(id)
        }
      } catch (err) {
        log(`从内存移除会话失败：${id} ${err?.message}`)
      }
      if (!detachedInStore) {
        // 只有原本已加载的会话才算「内存移除失败」；冷会话本来就不在内存里
        if (preview.liveSessions.includes(id)) removed.memoryFailed.push(id)
        try {
          if (typeof ctx.emit === 'function') ctx.emit('api-session/removed', id)
        } catch { /* 忽略 */ }
      }
    }
    // 3) 删除会话存储目录（会话日志、锁文件等全部内容）。被短暂占用时重试；仍失败则移入隔离区，
    //    并登记为 pendingDirs，由下次启动的 cleanupPendingDeletions 彻底删除。
    const persistence = ctx.get('sessionPersistence')
    const pendingDirs = []
    for (const id of preview.lineage) {
      let snap
      try {
        snap = await persistence?.stat?.(id)
      } catch { snap = undefined }
      const location = snap?.location?.path
      const dir = typeof location === 'string' ? path.dirname(location) : undefined
      if (!dir) continue
      const outcome = await removeSessionDir(dir)
      if (outcome.removed) {
        removed.storageDirs.push(dir)
        removed.sessions.push(id)
      } else if (outcome.pending) {
        pendingDirs.push({ sessionId: id, path: outcome.pending })
        removed.pending.push(id)
        log(`会话存储暂无法彻底删除，已排队到下次启动清理：${id} → ${outcome.pending}`)
      } else {
        log(`删除会话存储失败：${id} ${outcome.error?.message}`)
        removed.errors.push(`删除会话存储失败：${id} ${outcome.error?.message}`)
      }
    }
    // 4) 删除对话专属文件夹（解除归档可能触发本插件把文件夹移回活跃根，因此重新定位）。
    //    按 lineage 扫描两个根目录，删除所有匹配标记的文件夹（含重复/残留下标副本）。
    if (!keepFolder) {
      const folders = await findConversationFolders(workspace, preview.lineage)
      for (const folderNow of folders) {
        const stats = await countTree(folderNow)
        let folderError
        for (let attempt = 0; attempt < 3; attempt++) {
          try {
            await fs.rm(folderNow, { recursive: true, force: true })
            folderError = undefined
            break
          } catch (err) {
            folderError = err?.code === 'ENOENT' ? undefined : err
            if (folderError === undefined) break
            if (attempt < 2) await new Promise((resolve) => setTimeout(resolve, 100 * (attempt + 1)))
          }
        }
        if (folderError === undefined) {
          if (removed.folder === undefined) removed.folder = folderNow
          removed.files += stats.files
          removed.bytes += stats.bytes
        } else {
          log(`删除对话文件夹失败：${folderNow} ${folderError?.message}`)
          removed.errors.push(`删除对话文件夹失败：${folderNow} ${folderError?.message}`)
        }
      }
    }
    // 5) 清理插件内存状态
    for (const id of preview.lineage) {
      states.delete(id)
      knownFiles.delete(id)
      sessionObjs.delete(id)
      sessionRoots.delete(id)
      pendingStates.delete(id)
    }
    // 6) 审计日志
    await journalDeletion({
      t: Date.now(),
      action: 'delete-conversation',
      sessionId: preview.sessionId,
      title: preview.title,
      workspace,
      keepFolder: !!keepFolder,
      lineage: preview.lineage,
      storageDirs: removed.storageDirs,
      pendingDirs: pendingDirs.length ? pendingDirs : undefined,
      folder: removed.folder,
      files: removed.files,
      bytes: removed.bytes,
      detached: removed.detached,
      memoryDetached: removed.memoryDetached,
      memoryFailed: removed.memoryFailed.length ? removed.memoryFailed : undefined,
      unarchived: removed.unarchived,
      unpinned: removed.unpinned,
      errors: removed.errors,
    })
    // 7) 有排队清理项时在后台重试（不阻塞本次返回）：短暂占用通常几秒内释放
    if (pendingDirs.length > 0) {
      for (const delay of [3000, 20000]) {
        const timer = setTimeout(() => { cleanupPendingDeletions().catch(() => {}) }, delay)
        if (typeof timer?.unref === 'function') timer.unref()
      }
    }
    return removed
  }

  /** 由 Agent 定位其会话（兼容 mock/测试传入仅有 id 的 agent 对象）。 */
  function agentSession(agent) {
    if (!agent) return undefined
    if (agent.session) return agent.session
    const id = agent.id
    if (!id) return undefined
    return sessionObjs.get(id) ?? agents()?.get(id)?.session
  }

  /**
   * 删除主体：工具（conv_delete）与会话命令（/delete-session）共用。
   * @param agent - 发起操作的活跃 Agent（用于定位工作区与弹出确认提示）
   * @param targetText - 目标对话：完整 ID、唯一前缀或标题/文件夹名文字
   * @param opts - { confirm, keepFolder, signal, callId }
   */
  async function runDeletion(agent, targetText, opts = {}) {
    const session = agentSession(agent)
    if (!session) throw new Error('无法定位当前会话')
    const registry = workspaceRegistry()
    if (!registry) throw new Error('当前环境不支持工作区服务（workspaceRegistry 不可用）')
    // 当前工作区：目标没有可用 cwd 时的兜底（不在此处建夹，避免为当前对话产生副作用）
    const currentWorkspace = workspaceOf(session)
    const headers = await knownSessionHeaders()
    const text = String(targetText ?? '').trim()
    // 右键菜单/会话命令传入的是完整会话 ID，可能来自其他工作区：先按完整 ID（或全局唯一前缀）
    // 在全部会话头中定位，随后用目标自己的 cwd 解析它所属的工作区。
    let targetId = headers.has(text) ? text : undefined
    if (!targetId && text.length >= 8) {
      const prefixed = [...headers.keys()].filter((id) => id.startsWith(text))
      if (prefixed.length === 1) targetId = prefixed[0]
    }
    const targetHeader = targetId ? headers.get(targetId) : undefined
    const targetWorkspace = typeof targetHeader?.cwd === 'string' && path.isAbsolute(targetHeader.cwd)
      ? targetHeader.cwd
      : currentWorkspace
    const targetEntity = await workspaceEntityFor(targetWorkspace)
    const target = targetId
      ? { sessionId: targetId }
      : await resolveDeleteTarget(currentWorkspace, targetEntity, headers, text)
    const rootId = resolveRootId(session) ?? session.id
    if (target.sessionId === session.id || target.sessionId === rootId) {
      throw new Error('不能删除当前正在使用的对话；请先切换到其他对话再删除。')
    }
    const preview = await buildDeletionPreview(targetWorkspace, registry, headers, target.sessionId)
    // 目标若包含当前对话（例如删除当前子代理的上级），会把正在执行删除的会话一起删掉——必须拒绝。
    if (preview.lineage.includes(session.id) || preview.lineage.includes(rootId)) {
      throw new Error('不能删除当前对话的上级对话（会连带删除当前对话）；请先切换到其他对话再删除。')
    }
    // 只拒绝「正在生成回复」的对话：turn 未结束时删除存储会让进行中的写入失败。
    // 仅仅被打开过（已加载在内存中）的对话可以直接删除——删除后立即从列表移除，无需重启 DSH。
    if (preview.runningSessions.length) {
      throw new Error(
        `不能删除该对话（${preview.runningSessions.join('、')}）：它正在生成回复。`
        + '请先在 DSH 中停止该对话的回复，再回来删除。',
      )
    }
    if (opts.confirm !== true) {
      return stripUndefined({
        deleted: false,
        needConfirm: true,
        preview: {
          sessionId: preview.sessionId,
          title: preview.title,
          createdAt: preview.createdAt,
          archived: preview.archived,
          pinned: preview.pinned,
          live: preview.liveSessions.length > 0,
          running: false,
          descendants: preview.descendants,
          folder: preview.folder,
          folderFiles: preview.folderFiles,
          folderBytes: preview.folderBytes,
          folderSize: humanBytes(preview.folderBytes),
          storageDirs: preview.storageDirs,
          storageSessions: preview.storageSessions.length,
        },
        message: '这是删除预览，尚未删除任何内容。请向用户展示删除范围并确认后，以 confirm=true 再次调用；删除前还会弹出确认提示。',
      })
    }
    const decision = await askDeletionConfirmation(
      { agent, callId: opts.callId, signal: opts.signal },
      preview,
      opts.keepFolder !== true,
    )
    if (decision === 'cancel') {
      return { deleted: false, cancelled: true, message: '用户取消了删除，未删除任何内容。' }
    }
    const keepFolder = decision === 'keep' || opts.keepFolder === true
    if (opts.signal?.aborted) throw new Error('操作已取消，未删除任何内容')
    const removed = await performDeletion(agent, targetWorkspace, registry, headers, preview, keepFolder)
    const ok = removed.errors.length === 0
    const liveCount = preview.liveSessions.length
    const memoryNote = liveCount === 0
      ? ''
      : removed.memoryFailed.length === 0
        ? '；该对话当时仍加载在内存中，已同时从内存移除（刷新页面也不会再出现），无需重启 DSH'
        : '；该对话仍在 DSH 内存中，已从列表移除；刷新页面可能短暂重现，重启 DSH 后彻底消失'
    const pendingNote = removed.pending.length
      ? `；${removed.pending.length} 个存储目录被 DSH 占用，已加入待清理队列，将在下次启动 DSH 时自动删除`
      : ''
    const cleanedNote = keepFolder
      ? '会话存储、工作区归属记录、归档/置顶记录均已清理；专属文件夹及其文件已保留'
      : `会话存储、工作区归属记录、归档/置顶记录、专属文件夹（${removed.files} 个文件，${humanBytes(removed.bytes)}）均已清理`
    return stripUndefined({
      deleted: true,
      sessionId: preview.sessionId,
      title: preview.title,
      keepFolder,
      deletedSessions: removed.sessions,
      deletedStorageDirs: removed.storageDirs,
      deletedFolder: removed.folder,
      deletedFiles: removed.files,
      deletedBytes: removed.bytes,
      deletedSize: humanBytes(removed.bytes),
      unarchived: removed.unarchived,
      unpinned: removed.unpinned,
      detached: removed.detached,
      memoryDetached: removed.memoryDetached.length ? removed.memoryDetached : undefined,
      memoryFailed: removed.memoryFailed.length ? removed.memoryFailed : undefined,
      pendingCleanup: removed.pending.length ? removed.pending : undefined,
      journal: deletionLogPath(),
      errors: removed.errors.length ? removed.errors : undefined,
      message: ok
        ? `已彻底删除对话${preview.title ? `「${preview.title}」` : ` ${preview.sessionId}`}：${cleanedNote}${memoryNote}${pendingNote}。`
        : `对话${preview.title ? `「${preview.title}」` : ` ${preview.sessionId}`} 已删除，但有 ${removed.errors.length} 项清理失败，详见 errors；可重试调用。`,
    })
  }

  /** conv_list 工具主体：列出当前工作区的对话。 */
  async function listConversations(exec) {
    const session = sessionFor(exec)
    if (!session) throw new Error('无法定位当前会话')
    const state = await ensureState(session)
    if (!state) throw new Error('无法定位当前会话的父会话')
    const workspace = state.workspace
    const registry = workspaceRegistry()
    const entity = await workspaceEntityFor(workspace)
    const headers = await knownSessionHeaders()
    const ids = new Set()
    try {
      for (const id of entity?.sessionIds ?? []) ids.add(id)
    } catch { /* 忽略 */ }
    for (const header of headers.values()) {
      if (header.cwd && normPath(path.resolve(header.cwd)) === normPath(workspace)) ids.add(header.id)
    }
    const archived = new Set(registry?.archivedSessionIds ?? [])
    const pinned = new Set(registry?.pinnedSessionIds ?? [])
    const live = new Set()
    try {
      for (const s of ctx.get('sessions')?.list?.() ?? []) live.add(s.id)
    } catch { /* 忽略 */ }
    const generating = generatingSessionIdSet([...ids])
    const items = []
    for (const id of ids) {
      const header = headers.get(id)
      const title = await readSessionTitle(id)
      const folder = await findConversationFolder(workspace, id)
      const isLive = live.has(id)
      const isGenerating = generating.has(id)
      items.push({
        sessionId: id,
        title: title ?? undefined,
        createdAt: header?.createdAt,
        archived: archived.has(id),
        pinned: pinned.has(id),
        live: isLive,
        running: isGenerating,
        current: id === session.id,
        folder: folder ?? undefined,
        // 仅当前对话与正在生成回复的对话不可删除；已打开但空闲的对话可直接删除（无需重启）
        deletable: !isGenerating && id !== session.id,
      })
    }
    items.sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0))
    return stripUndefined({
      workspace,
      count: items.length,
      conversations: items,
      message: items.length ? '用 conv_delete 删除某个对话（先预览，再 confirm=true）。' : '当前工作区没有对话。',
    })
  }



  const sysPrompt = ctx.get('systemPrompt')
  sysPrompt?.section({
    name: 'dsh-harbor',
    order: 100,
    text: () => [
      '【对话工作区整理规则】',
      '1. 本对话有一个专属文件夹（会话开始时已通知其路径，可随时用 conv_status 查看）。',
      `2. 本对话中新建的文件都写入该文件夹，并按功能放入子目录：${config.categoryNames.join('、')}；无法归类的放「${FALLBACK_CATEGORY}」。`,
      '3. 每回合结束时插件会自动把工作区顶层由本对话新建的文件收进该文件夹并分类（多个对话并行时只收本对话工具创建的文件），移动结果以通知告知；找不到自己创建的文件时先运行 conv_status。',
      '4. 用户要求改名或移动文件时用 conv_rename；需要手动整理时用 conv_organize。',
      '5. 用户在 DSH 中归档/解除归档本对话时，文件夹会自动移入/移出「对话归档」目录；路径变化以通知或 conv_status 为准。',
      '6. 该文件夹中的 README.md 由插件维护，不要修改或删除。',
      '7. 用户要求查看或删除某个对话时：先用 conv_list 列出对话，再用 conv_delete 预览删除范围；删除必须经用户确认（执行前会弹出确认提示）。当前对话与正在生成回复的对话不能删除；仅仅打开过、已加载在内存中的对话可以直接删除，无需重启 DSH。',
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

    const disposeList = ctx.tools.register({
      name: 'conv_list',
      description: '列出当前工作区的所有对话：会话 ID、标题、是否归档/置顶/运行中、是否有专属文件夹、是否可删除。用于查找要删除或操作的对话。',
      parameters: {
        type: 'object',
        properties: {},
        additionalProperties: false,
      },
      output: {
        schema: { type: 'object', additionalProperties: true },
        render: (args, value) => textBlock(value),
      },
      timeoutMs: 60000,
      async execute(args = {}, exec) {
        return listConversations(exec)
      },
    })

    const disposeDelete = ctx.tools.register({
      name: 'conv_delete',
      description: '彻底删除一个对话：会话存储文件、工作区归属记录、归档/置顶记录，以及该对话的专属文件夹（含其中全部文件）。必须先用 target 预览删除范围，向用户确认后以 confirm=true 再次调用；执行前还会弹出确认提示。当前对话与正在生成回复的对话不能删除；已打开但空闲的对话可以直接删除（无需重启 DSH）。',
      parameters: {
        type: 'object',
        properties: {
          target: {
            type: 'string',
            description: '要删除的对话：完整会话 ID、唯一 ID 前缀，或标题/文件夹名中包含的文字。',
          },
          confirm: {
            type: 'boolean',
            description: '必须显式传 true 才会进入确认与删除流程；省略或 false 只返回删除预览，不删除任何内容。',
          },
          keepFolder: {
            type: 'boolean',
            description: '为 true 时保留对话文件夹中的文件，只删除会话本体。默认 false（文件夹一起删除）。',
          },
        },
        required: ['target'],
        additionalProperties: false,
      },
      output: {
        schema: { type: 'object', additionalProperties: true },
        render: (args, value) => textBlock(value),
      },
      timeoutMs: 600000,
      async execute(args = {}, exec) {
        const agent = exec?.agent
        if (!agent) throw new Error('无法定位当前会话')
        return runDeletion(agent, args.target, {
          confirm: args.confirm === true,
          keepFolder: args.keepFolder === true,
          signal: exec?.signal,
          callId: exec?.callId,
        })
      },
    })

    return () => {
      disposeStatus()
      disposeOrganize()
      disposeRename()
      disposeList()
      disposeDelete()
    }
  })

  // ---- 会话命令：供 Web UI 右键菜单「删除会话」调用（客户端 → remote.commands.execute → Host） ----
  ctx.effect(() => {
    const commands = ctx.get('commands')
    if (!commands?.register) return undefined
    try {
      return commands.register({
        name: 'delete-session',
        description: '彻底删除一个对话（会话存储、工作区归属、归档/置顶记录、专属文件夹），执行前会弹出确认提示。当前对话与正在生成回复的对话不能删除；已打开但空闲的对话可直接删除。',
        input: { hint: '会话 ID 或标题' },
        recordInput: true,
        handler: async (invocation) => {
          const targetText = String(invocation?.rawInput ?? '').trim()
          if (!targetText) return { kind: 'error', text: '缺少要删除的对话（会话 ID 或标题）' }
          try {
            const result = await runDeletion(invocation.agent, targetText, {
              confirm: true,
              keepFolder: false,
              signal: invocation.signal,
            })
            if (result?.deleted) return { kind: 'success', text: result.message }
            if (result?.cancelled) return { kind: 'success', text: '已取消删除，未删除任何内容。' }
            return { kind: 'error', text: result?.message ?? '未删除任何内容' }
          } catch (error) {
            return { kind: 'error', text: error?.message ?? String(error) }
          }
        },
      })
    } catch (err) {
      log(`会话命令注册失败：${err?.message}`)
      return undefined
    }
  })
}
