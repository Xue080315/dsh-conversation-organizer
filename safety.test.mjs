/**
 * dsh-harbor 数据安全回归测试
 * 覆盖：safeRename 防覆盖、移动日志、同文件/大小写改名、符号链接越界拒绝、
 *       归档状态跟随 DSH 名单、启动对账、自动收纳+分类。
 * 运行：node --test 本文件（或 node 本文件）
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import { existsSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const PLUGIN = path.join(path.dirname(fileURLToPath(import.meta.url)), 'index.js')
const CLIENT = path.join(path.dirname(fileURLToPath(import.meta.url)), 'client.js')
const { apply } = await import(`file://${PLUGIN.replace(/\\/g, '/')}`)

const tmpRoot = path.join(os.tmpdir(), `dsh-corg-test-${Date.now()}-${Math.floor(Math.random() * 1e6)}`)
const sessionId = 'test-session-0001'

let tmpSeq = 0

function makeCtx(ws, home, services = {}) {
  const handlers = new Map()
  const agentsMap = new Map()
  const tools = new Map()
  const logs = []
  const emitted = []
  const ctx = {
    logger: { warn: (m) => logs.push(m), info() {}, error() {} },
    handlers,
    emitted,
    get(name) {
      if (services[name] !== undefined) return services[name]
      if (name === 'agents') {
        return {
          get: (id) => agentsMap.get(id),
          turnBoundaryOf: (s) => agentsMap.get(s?.id)?.boundary
            ?? { openTurnStartSeq: null, lastStepStartSeq: null, lastStepBoundary: null, lastTurn: 0 },
        }
      }
      if (name === 'workingDirectory') return { get: () => undefined, defaultDirectory: undefined }
      return undefined // sessionTitle / systemPrompt 等返回 undefined 即可
    },
    on(name, fn) {
      if (!handlers.has(name)) handlers.set(name, [])
      handlers.get(name).push(fn)
    },
    emit(name, ...args) { emitted.push([name, ...args]) },
    effect(fn) { fn() },
    tools: {
      register(def) {
        tools.set(def.name, def)
        return () => tools.delete(def.name)
      },
    },
  }
  return { ctx, handlers, tools, agentsMap, logs, emitted, services }
}

/** 工作区注册服务 mock（workspace.json 的内存版）。 */
function makeRegistry(pathValue, sessionIds = [], archived = [], pinned = []) {
  const dirs = new Map([['env-1', pathValue]])
  const entity = {
    id: 'w1',
    defaultEnvironmentId: 'env-1',
    title: 'test-ws',
    sessionIds: [...sessionIds],
    async detachSession(id) {
      const i = this.sessionIds.indexOf(id)
      if (i >= 0) this.sessionIds.splice(i, 1)
    },
  }
  return {
    entities: [entity],
    list: () => [entity],
    environments: {
      mainDirectory: (id) => dirs.get(id),
      setDirectory: (id, path) => { dirs.set(id, path) },
    },
    archivedSessionIds: [...archived],
    pinnedSessionIds: [...pinned],
    async unarchiveSession(id) {
      const i = this.archivedSessionIds.indexOf(id)
      if (i >= 0) this.archivedSessionIds.splice(i, 1)
    },
    async unpinSession(id) {
      const i = this.pinnedSessionIds.indexOf(id)
      if (i >= 0) this.pinnedSessionIds.splice(i, 1)
    },
  }
}

/** 会话持久化服务 mock：id -> { header, location }。 */
function makePersistence(sessions = []) {
  const map = new Map(sessions.map((s) => [s.header.id, s]))
  return {
    map,
    async list() { return [...map.values()] },
    async stat(id) {
      const entry = map.get(id)
      if (!entry) return undefined
      return { header: entry.header, location: entry.location ? { path: entry.location } : undefined }
    },
  }
}

/** 用户提问服务 mock：返回固定答案。 */
function makeUserQuestions(answer) {
  const asked = []
  return {
    asked,
    async ask(request) {
      asked.push(request)
      return answer
    },
  }
}

function fire(ctx, name, ...args) {
  for (const fn of ctx.handlers.get(name) ?? []) {
    const r = fn(...args)
    if (r?.catch) r.catch(() => {})
  }
}

async function wait(ms) { return new Promise((r) => setTimeout(r, ms)) }

async function exists(p) {
  try {
    await fs.stat(p)
    return true
  } catch {
    return false
  }
}

async function listDirs(dir) {
  const out = []
  try {
    for (const e of await fs.readdir(dir, { withFileTypes: true })) {
      if (e.isDirectory() && !e.name.startsWith('.')) out.push(e.name)
    }
  } catch { /* ignore */ }
  return out
}

async function findConvFolder(root) {
  for (const name of await listDirs(root)) {
    const p = path.join(root, name)
    try {
      const m = JSON.parse(await fs.readFile(path.join(p, '.dsh-conversation.json'), 'utf8'))
      if (m.sessionId === sessionId) return p
    } catch { /* not ours */ }
  }
  return undefined
}

async function readJournal(folder) {
  try {
    const raw = await fs.readFile(path.join(folder, '.dsh-moves.jsonl'), 'utf8')
    return raw.trim().split('\n').filter(Boolean).map((l) => JSON.parse(l))
  } catch { return [] }
}

const rootSession = { id: sessionId, header: { cwd: null, origin: 'session' } }

async function setup(archived = false, folderInArchive = false, services = {}) {
  const tmpRoot = path.join(os.tmpdir(), `dsh-corg-test-${process.pid}-${++tmpSeq}`)
  const ws = path.join(tmpRoot, 'ws')
  const home = path.join(tmpRoot, 'home')
  const activeRoot = path.join(ws, '对话')
  const archiveRoot = path.join(ws, '对话归档')
  await fs.mkdir(path.join(home, 'storages'), { recursive: true })
  await fs.mkdir(ws, { recursive: true })
  const workspaceJson = {
    global: { archivedSessionIds: archived ? [sessionId] : [] },
    tables: { workspaces: { w1: { path: ws } } },
  }
  await fs.writeFile(path.join(home, 'storages', 'workspace.json'), JSON.stringify(workspaceJson))
  if (folderInArchive) {
    await fs.mkdir(archiveRoot, { recursive: true })
    await fs.mkdir(path.join(archiveRoot, '测试会话'), { recursive: true })
    await fs.writeFile(path.join(archiveRoot, '测试会话', '.dsh-conversation.json'), JSON.stringify({
      sessionId, createdAt: Date.now(), version: 3, titleApplied: false, appliedTitle: null, archivedAt: null, baseline: [],
    }))
  }
  process.env.DSH_HOME = home
  rootSession.header.cwd = ws
  const { ctx, handlers, tools, agentsMap, logs, emitted } = makeCtx(ws, home, services)
  apply(ctx, {})
  await wait(120) // 等启动对账完成
  fire(ctx, 'session/created', rootSession)
  const agent = { id: sessionId, session: rootSession, inject() {} }
  agentsMap.set(sessionId, agent)
  return { tmpRoot, ws, home, activeRoot, archiveRoot, ctx, handlers, tools, agentsMap, logs, emitted, services }
}

/** 为删除测试准备：目标对话文件夹 + 会话存储目录 + 持久化/注册 mock。 */
async function setupDeleteFixture({ archived = false, live = [], running = [], answer = null, exposeStore = true } = {}) {
  const targetId = 'session-target-0002'
  const userQuestions = makeUserQuestions(answer ?? { answers: [{ id: 'conv-delete-confirm', selected: ['确认删除'] }] })
  const registeredCommands = []
  const services = {
    userQuestions,
    commands: { register(def) { registeredCommands.push(def); return () => {} } },
  }
  const s = await setup(false, false, services)
  // 目标会话文件夹（带标记文件）
  const folder = path.join(s.activeRoot, '目标对话-11-21')
  await fs.mkdir(folder, { recursive: true })
  await fs.writeFile(path.join(folder, '.dsh-conversation.json'), JSON.stringify({
    sessionId: targetId, createdAt: Date.now(), version: 3, titleApplied: true, appliedTitle: '目标对话', archivedAt: null, baseline: [],
  }))
  await fs.writeFile(path.join(folder, 'report.md'), 'hello')
  await fs.mkdir(path.join(folder, '文档'), { recursive: true })
  await fs.writeFile(path.join(folder, '文档', 'notes.txt'), 'world')
  // 会话存储目录（模拟 ~/.dsh/sessions/.../session.v4.jsonl.zstd）
  const storageDir = path.join(s.home, 'sessions', '--test-ws--', targetId)
  await fs.mkdir(storageDir, { recursive: true })
  const storageFile = path.join(storageDir, 'session.v4.jsonl.zstd')
  await fs.writeFile(storageFile, 'ZSTD')
  // 服务 mock
  const persistence = makePersistence([
    { header: { id: targetId, cwd: s.ws, createdAt: Date.now() }, location: storageFile },
    { header: { id: sessionId, cwd: s.ws, createdAt: Date.now() } },
  ])
  const registry = makeRegistry(s.ws, [targetId, sessionId], archived ? [targetId] : [], [])
  // 已加载会话：模拟 DSH 的 sessions（get/list）与内部 store（entry.detach）
  const loadedSessions = new Map(live.map((id) => [id, { id, header: { id, cwd: s.ws } }]))
  const detachedIds = []
  const storageExistedAtDetach = []
  const storeMap = new Map()
  for (const [id, session] of loadedSessions) {
    storeMap.set(id, {
      session,
      detach() {
        detachedIds.push(id)
        // 记录“从内存移除时存储是否仍存在”，用于验证先关写句柄再删存储的顺序
        storageExistedAtDetach.push({ id, existed: existsSync(storageFile) })
        storeMap.delete(id)
        loadedSessions.delete(id)
      },
    })
  }
  const sessionsService = {
    list: () => [...loadedSessions.values()],
    get: (id) => loadedSessions.get(id),
    ...(exposeStore ? { store: storeMap } : {}),
  }
  const sessionQuery = { async readTitle(id) { return id === targetId ? { title: '目标对话' } : undefined } }
  s.services.workspaceRegistry = registry
  s.services.sessionPersistence = persistence
  s.services.sessions = sessionsService
  s.services.sessionQuery = sessionQuery
  // 正在生成回复的会话：turn 边界 openTurnStartSeq 非 null
  for (const id of running) {
    s.agentsMap.set(id, {
      id,
      boundary: { openTurnStartSeq: 3, lastStepStartSeq: null, lastStepBoundary: null, lastTurn: 1 },
    })
  }
  return { ...s, targetId, folder, storageDir, storageFile, registry, persistence, userQuestions, detachedIds, storageExistedAtDetach, registeredCommands }
}

test('safeRename 拒绝覆盖已存在目标（conv_rename 撞名自动加后缀，原文件不动）', async () => {
  const s = await setup()
  await fs.writeFile(path.join(s.ws, 'a.txt'), 'AAA')
  await fs.writeFile(path.join(s.ws, 'b.txt'), 'BBB')
  const rename = s.tools.get('conv_rename')
  const r = await rename.execute({ source: 'a.txt', target: 'b.txt' }, { agent: { id: sessionId } })
  assert.equal(r.adjusted, true)
  assert.equal(await fs.readFile(path.join(s.ws, 'b.txt'), 'utf8'), 'BBB', '目标文件内容未被覆盖')
  assert.equal(await fs.readFile(path.join(s.ws, r.workspaceRelative), 'utf8'), 'AAA')
})

test('conv_rename 同文件 no-op 与 Windows 大小写改名可用', async () => {
  const s = await setup()
  await fs.writeFile(path.join(s.ws, 'x.txt'), 'X')
  const rename = s.tools.get('conv_rename')
  const r1 = await rename.execute({ source: 'x.txt', target: 'x.txt' }, { agent: { id: sessionId } })
  assert.equal(r1.adjusted, false)
  if (process.platform === 'win32') {
    const r2 = await rename.execute({ source: 'x.txt', target: 'X.TXT' }, { agent: { id: sessionId } })
    assert.equal(r2.adjusted, false, '仅大小写变化应直接 rename 成功')
    assert.equal(await fs.readFile(path.join(s.ws, 'X.TXT'), 'utf8'), 'X')
  }
})

test('conv_rename 拒绝经 junction/符号链接逃出工作区（目标侧）', async (t) => {
  if (process.platform !== 'win32') return t.skip('本用例需要 Windows junction')
  const s = await setup()
  const outside = path.join(s.tmpRoot, 'outside')
  await fs.mkdir(outside, { recursive: true })
  try {
    await fs.symlink(outside, path.join(s.ws, 'link'), 'junction')
  } catch {
    return t.skip('无法创建 junction（权限不足）')
  }
  await fs.writeFile(path.join(s.ws, 'src.txt'), 'S')
  const rename = s.tools.get('conv_rename')
  await assert.rejects(
    () => rename.execute({ source: 'src.txt', target: path.join('link', 'escape.txt') }, { agent: { id: sessionId } }),
    /工作区之外/,
  )
  assert.equal(await fs.readFile(path.join(s.ws, 'src.txt'), 'utf8'), 'S', '源文件未被移动')
})

test('conv_rename 拒绝把工作区内文件经链接父目录当源（源侧越界）', async (t) => {
  if (process.platform !== 'win32') return t.skip('本用例需要 Windows junction')
  const s = await setup()
  const outside = path.join(s.tmpRoot, 'outside2')
  await fs.mkdir(outside, { recursive: true })
  await fs.writeFile(path.join(outside, 'file.txt'), 'OUT')
  try {
    await fs.symlink(outside, path.join(s.ws, 'link2'), 'junction')
  } catch {
    return t.skip('无法创建 junction（权限不足）')
  }
  const rename = s.tools.get('conv_rename')
  await assert.rejects(
    () => rename.execute({ source: path.join('link2', 'file.txt'), target: 'out.txt' }, { agent: { id: sessionId } }),
    /工作区之外/,
  )
  assert.equal(await fs.readFile(path.join(outside, 'file.txt'), 'utf8'), 'OUT', '外部文件未被移动')
})

test('已归档会话的文件夹不被建夹逻辑误迁回活跃根', async () => {
  const s = await setup(true, true)
  const folder = await findConvFolder(s.archiveRoot)
  assert.ok(folder, '归档根中应保留文件夹')
  fire(s.ctx, 'agent/created', { agent: { id: sessionId, session: rootSession, inject() {} } })
  await wait(150)
  assert.ok(await findConvFolder(s.archiveRoot), 'agent/created 后文件夹仍应在归档根')
  assert.equal(await findConvFolder(s.activeRoot), undefined, '活跃根不应出现该会话文件夹')
})

test('解除归档事件把文件夹迁回活跃根并写日志', async () => {
  const s = await setup(true, true)
  fire(s.ctx, 'agent/created', { agent: { id: sessionId, session: rootSession, inject() {} } })
  await wait(100)
  fire(s.ctx, 'workspace/session-unarchiving', { sessionId })
  await wait(200)
  const active = await findConvFolder(s.activeRoot)
  assert.ok(active, '文件夹应迁回活跃根')
  assert.equal(await findConvFolder(s.archiveRoot), undefined)
  const journal = await readJournal(active)
  assert.ok(journal.some((j) => j.kind === 'unarchive'), '应记录 unarchive 日志')
})

test('归档事件把活跃文件夹迁入归档根并写日志、更新标记', async () => {
  const s = await setup(false, false)
  fire(s.ctx, 'agent/created', { agent: { id: sessionId, session: rootSession, inject() {} } })
  await wait(100)
  const active = await findConvFolder(s.activeRoot)
  assert.ok(active, '先有活跃根文件夹')
  fire(s.ctx, 'workspace/session-archived', { sessionId })
  await wait(200)
  const archived = await findConvFolder(s.archiveRoot)
  assert.ok(archived, '文件夹应迁入归档根')
  const marker = JSON.parse(await fs.readFile(path.join(archived, '.dsh-conversation.json'), 'utf8'))
  assert.ok(marker.archivedAt, '标记应记录 archivedAt')
  const journal = await readJournal(archived)
  assert.ok(journal.some((j) => j.kind === 'archive'), '应记录 archive 日志')
})

test('启动对账把误放活跃根的已归档文件夹移回归档根', async () => {
  const base = path.join(os.tmpdir(), `dsh-corg-recon-${process.pid}-${++tmpSeq}`)
  const ws = path.join(base, 'ws-recon')
  const home = path.join(base, 'home-recon')
  await fs.mkdir(path.join(home, 'storages'), { recursive: true })
  await fs.mkdir(path.join(ws, '对话'), { recursive: true })
  await fs.mkdir(path.join(ws, '对话', '误放会话'), { recursive: true })
  await fs.writeFile(path.join(ws, '对话', '误放会话', '.dsh-conversation.json'), JSON.stringify({
    sessionId, createdAt: Date.now(), version: 2, titleApplied: false, appliedTitle: null, archivedAt: null, baseline: [],
  }))
  await fs.writeFile(path.join(home, 'storages', 'workspace.json'), JSON.stringify({
    global: { archivedSessionIds: [sessionId] },
    tables: { workspaces: { w1: { path: ws } } },
  }))
  process.env.DSH_HOME = home
  rootSession.header.cwd = ws
  const { ctx } = makeCtx(ws, home)
  apply(ctx, {})
  await wait(300)
  const archiveRoot = path.join(ws, '对话归档')
  const found = await findConvFolder(archiveRoot)
  assert.ok(found, '对账应把文件夹移入归档根')
  assert.equal(await findConvFolder(path.join(ws, '对话')), undefined)
  const marker = JSON.parse(await fs.readFile(path.join(found, '.dsh-conversation.json'), 'utf8'))
  assert.equal(marker.version, 3)
  assert.ok(marker.archivedAt)
  const journal = await readJournal(found)
  assert.ok(journal.some((j) => j.kind === 'reconcile-archive'), '应记录 reconcile-archive 日志')
})

test('conv_organize scope=workspace 收纳+分类并写移动日志', async () => {
  const s = await setup()
  fire(s.ctx, 'agent/created', { agent: { id: sessionId, session: rootSession, inject() {} } })
  await wait(100)
  await fs.writeFile(path.join(s.ws, 'report.txt'), 'R')
  const organize = s.tools.get('conv_organize')
  const r = await organize.execute({ scope: 'workspace' }, { agent: { id: sessionId } })
  assert.ok(r.moved >= 2, '应收纳并分类（collect + classify 各一次）')
  const folder = await findConvFolder(s.activeRoot)
  const docDir = path.join(folder, '文档')
  assert.equal(await fs.readFile(path.join(docDir, 'report.txt'), 'utf8'), 'R')
  const journal = await readJournal(folder)
  assert.ok(journal.some((j) => j.kind === 'collect'))
  assert.ok(journal.some((j) => j.kind === 'classify'))
})

test('conv_delete 未确认时只返回预览，不删除任何内容', async () => {
  const s = await setupDeleteFixture()
  const del = s.tools.get('conv_delete')
  const r = await del.execute({ target: s.targetId }, { agent: { id: sessionId } })
  assert.equal(r.deleted, false)
  assert.equal(r.needConfirm, true)
  assert.ok(r.preview.folder, '预览应包含对话文件夹')
  assert.equal(r.preview.folderFiles, 3, '标记文件 + report.md + 文档/notes.txt')
  assert.ok(await exists(s.folder), '文件夹未被删除')
  assert.ok(await exists(s.storageDir), '会话存储未被删除')
  assert.ok(s.registry.entities[0].sessionIds.includes(s.targetId), '登记未被移除')
  assert.equal(s.userQuestions.asked.length, 0, '预览阶段不应弹出确认')
})

test('conv_delete 用户确认后彻底删除：存储 + 文件夹 + 归属/归档记录 + 审计日志', async () => {
  const s = await setupDeleteFixture({ archived: true })
  const del = s.tools.get('conv_delete')
  const r = await del.execute({ target: s.targetId, confirm: true }, { agent: { id: sessionId } })
  assert.equal(r.deleted, true)
  assert.equal(await exists(s.folder), false, '对话文件夹应被删除')
  assert.equal(await exists(s.storageDir), false, '会话存储目录应被删除')
  assert.ok(!s.registry.entities[0].sessionIds.includes(s.targetId), '工作区归属应被移除')
  assert.ok(!s.registry.archivedSessionIds.includes(s.targetId), '归档记录应被移除')
  assert.equal(s.userQuestions.asked.length, 1, '应弹出一次确认提示')
  const journal = await fs.readFile(path.join(s.home, 'dsh-harbor', 'deletions.jsonl'), 'utf8')
  assert.ok(journal.includes(s.targetId), '应写入删除审计日志')
  assert.ok(journal.includes('delete-conversation'))
})

test('conv_delete 用户取消时不删除任何内容', async () => {
  const s = await setupDeleteFixture({ answer: { answers: [{ id: 'conv-delete-confirm', selected: ['取消'] }] } })
  const del = s.tools.get('conv_delete')
  const r = await del.execute({ target: s.targetId, confirm: true }, { agent: { id: sessionId } })
  assert.equal(r.deleted, false)
  assert.equal(r.cancelled, true)
  assert.ok(await exists(s.folder))
  assert.ok(await exists(s.storageDir))
  assert.ok(s.registry.entities[0].sessionIds.includes(s.targetId))
})

test('conv_delete 可直接删除已加载但空闲的对话（无需重启 DSH）', async () => {
  const s = await setupDeleteFixture({ live: ['session-target-0002'] })
  const del = s.tools.get('conv_delete')
  const preview = await del.execute({ target: s.targetId }, { agent: { id: sessionId } })
  assert.equal(preview.preview.live, true, '预览应标记该对话已加载在内存中')
  const r = await del.execute({ target: s.targetId, confirm: true }, { agent: { id: sessionId } })
  assert.equal(r.deleted, true)
  assert.equal(await exists(s.folder), false, '对话文件夹应被删除')
  assert.equal(await exists(s.storageDir), false, '会话存储目录应被删除')
  assert.ok(!s.registry.entities[0].sessionIds.includes(s.targetId), '工作区归属应被移除')
  assert.ok(s.detachedIds.includes(s.targetId), '应把会话从 DSH 内存存储中移除')
  assert.ok(s.storageExistedAtDetach.some((item) => item.id === s.targetId && item.existed === true), '应先从内存移除（关闭写句柄）再删除存储')
  assert.ok(r.memoryDetached?.includes(s.targetId), '结果应说明已从内存移除')
  assert.equal(s.emitted.some(([name, id]) => name === 'api-session/removed' && id === s.targetId), false, '内存移除已含 session/disposed，无需重复通知')
})

test('conv_delete 无法从内存移除时退回通知客户端移除', async () => {
  const s = await setupDeleteFixture({ live: ['session-target-0002'], exposeStore: false })
  const del = s.tools.get('conv_delete')
  const r = await del.execute({ target: s.targetId, confirm: true }, { agent: { id: sessionId } })
  assert.equal(r.deleted, true)
  assert.equal(await exists(s.storageDir), false)
  assert.ok(s.emitted.some(([name, id]) => name === 'api-session/removed' && id === s.targetId), '应通知客户端移除会话')
  assert.ok(r.memoryFailed?.includes(s.targetId), '结果应如实说明仍在内存中')
})

test('conv_delete 确认卡片可选择「仅删除对话，保留文件夹」', async () => {
  const s = await setupDeleteFixture({ answer: { answers: [{ id: 'conv-delete-confirm', selected: ['仅删除对话，保留文件夹'] }] } })
  const del = s.tools.get('conv_delete')
  const r = await del.execute({ target: s.targetId, confirm: true }, { agent: { id: sessionId } })
  assert.equal(r.deleted, true)
  assert.equal(r.keepFolder, true)
  assert.equal(await exists(s.folder), true, '文件夹及其文件应保留')
  assert.equal(await exists(s.storageDir), false, '会话存储应删除')
  assert.ok(!s.registry.entities[0].sessionIds.includes(s.targetId), '工作区归属应移除')
  assert.match(r.message, /文件夹及其文件已保留/)
})

test('conv_delete keepFolder=true 时确认后保留文件夹（卡片不再提供删除文件夹选项）', async () => {
  const s = await setupDeleteFixture()
  const del = s.tools.get('conv_delete')
  const r = await del.execute({ target: s.targetId, confirm: true, keepFolder: true }, { agent: { id: sessionId } })
  assert.equal(r.deleted, true)
  assert.equal(await exists(s.folder), true, '文件夹及其文件应保留')
  assert.equal(await exists(s.storageDir), false, '会话存储应删除')
  const options = s.userQuestions.asked[0].questions[0].options.map((o) => o.label)
  assert.deepEqual(options, ['确认删除', '取消'], 'keepFolder=true 时不再提供删除文件夹选项')
})

test('会话命令 /delete-session 与 conv_delete 共用同一删除流程', async () => {
  const s = await setupDeleteFixture()
  const command = s.registeredCommands.find((c) => c.name === 'delete-session')
  assert.ok(command, '应注册 /delete-session 命令')
  const result = await command.handler({ agent: { id: sessionId }, rawInput: s.targetId, signal: undefined })
  assert.equal(result.kind, 'success')
  assert.match(result.text, /已彻底删除/)
  assert.equal(await exists(s.folder), false)
  assert.equal(await exists(s.storageDir), false)
})

test('跨工作区的对话也能按会话 ID 删除（右键菜单场景）', async () => {
  const s = await setupDeleteFixture()
  // 把目标挪到另一个工作区 ws2（模拟右键菜单操作其它工作区的对话）
  const ws2 = path.join(s.tmpRoot, 'ws2')
  const ws2Folder = path.join(ws2, '对话', '目标对话-11-21')
  await fs.mkdir(ws2Folder, { recursive: true })
  await fs.writeFile(path.join(ws2Folder, '.dsh-conversation.json'), JSON.stringify({
    sessionId: s.targetId, createdAt: Date.now(), version: 3, titleApplied: true, appliedTitle: '目标对话', archivedAt: null, baseline: [],
  }))
  await fs.writeFile(path.join(ws2Folder, 'report.md'), 'hello')
  await fs.rm(s.folder, { recursive: true, force: true })
  s.persistence.map.get(s.targetId).header.cwd = ws2
  const ws2Entity = {
    id: 'w2', defaultEnvironmentId: 'env-2', title: 'ws2', sessionIds: [s.targetId],
    async detachSession(id) {
      const i = this.sessionIds.indexOf(id)
      if (i >= 0) this.sessionIds.splice(i, 1)
    },
  }
  s.registry.environments.setDirectory('env-2', ws2)
  s.registry.entities.push(ws2Entity)
  s.registry.list = () => s.registry.entities
  const command = s.registeredCommands.find((c) => c.name === 'delete-session')
  const result = await command.handler({ agent: { id: sessionId }, rawInput: s.targetId, signal: undefined })
  assert.equal(result.kind, 'success')
  assert.equal(await exists(ws2Folder), false, '其他工作区的对话文件夹应被删除')
  assert.equal(await exists(s.storageDir), false, '会话存储应被删除')
  assert.deepEqual(ws2Entity.sessionIds, [], '其他工作区归属记录应被移除')
})

test('conv_delete 拒绝删除正在生成回复的对话', async () => {
  const s = await setupDeleteFixture({ live: ['session-target-0002'], running: ['session-target-0002'] })
  const del = s.tools.get('conv_delete')
  await assert.rejects(
    () => del.execute({ target: s.targetId, confirm: true }, { agent: { id: sessionId } }),
    /正在生成回复/,
  )
  assert.ok(await exists(s.folder), '运行中的对话文件不能被删')
  assert.equal(s.userQuestions.asked.length, 0, '运行中应在弹出确认前拒绝')
})

test('conv_delete 拒绝删除当前对话', async () => {
  const s = await setupDeleteFixture()
  const del = s.tools.get('conv_delete')
  await assert.rejects(
    () => del.execute({ target: sessionId, confirm: true }, { agent: { id: sessionId } }),
    /当前正在使用/,
  )
})

test('conv_delete 拒绝删除当前对话的上级对话（避免连带删除正在执行的会话）', async () => {
  const s = await setupDeleteFixture()
  const grand = { id: 'session-g-0001', header: { id: 'session-g-0001', cwd: s.ws } }
  const parent = { id: 'session-p-0002', header: { id: 'session-p-0002', cwd: s.ws, parentSession: grand.id } }
  const child = { id: sessionId, header: { id: sessionId, cwd: s.ws, parentSession: parent.id } }
  s.agentsMap.set(grand.id, { id: grand.id, session: grand })
  s.agentsMap.set(parent.id, { id: parent.id, session: parent })
  s.agentsMap.set(sessionId, { id: sessionId, session: child })
  const live = new Map([[grand.id, grand], [parent.id, parent], [child.id, child]])
  s.services.sessions.list = () => [...live.values()]
  s.services.sessions.get = (id) => live.get(id)
  s.registry.entities[0].sessionIds.push(parent.id)
  const del = s.tools.get('conv_delete')
  await assert.rejects(
    () => del.execute({ target: parent.id, confirm: true }, { agent: { id: sessionId } }),
    /上级对话/,
  )
  assert.equal(s.userQuestions.asked.length, 0, '应在弹出确认前拒绝')
})

test('conv_list 列出工作区对话及归档/可删除状态', async () => {
  const s = await setupDeleteFixture()
  const list = s.tools.get('conv_list')
  const r = await list.execute({}, { agent: { id: sessionId } })
  assert.ok(r.count >= 2)
  const target = r.conversations.find((c) => c.sessionId === s.targetId)
  assert.ok(target, '应列出目标对话')
  assert.equal(target.title, '目标对话')
  assert.equal(target.deletable, true)
  const current = r.conversations.find((c) => c.sessionId === sessionId)
  assert.ok(current, '应列出当前对话')
  assert.equal(current.current, true)
  assert.equal(current.deletable, false)
})

test('conv_list 已加载但空闲的对话仍标记为可删除', async () => {
  const s = await setupDeleteFixture({ live: ['session-target-0002'] })
  const list = s.tools.get('conv_list')
  const r = await list.execute({}, { agent: { id: sessionId } })
  const target = r.conversations.find((c) => c.sessionId === s.targetId)
  assert.equal(target.live, true, '应标记为已加载')
  assert.equal(target.running, false)
  assert.equal(target.deletable, true, '已加载但空闲的对话可删除')
})

test('启动时清理上次未删净的会话存储（pendingDirs + 隔离区）', async () => {
  const base = path.join(os.tmpdir(), `dsh-corg-clean-${process.pid}-${++tmpSeq}`)
  const ws = path.join(base, 'ws-clean')
  const home = path.join(base, 'home-clean')
  await fs.mkdir(path.join(home, 'storages'), { recursive: true })
  await fs.mkdir(ws, { recursive: true })
  await fs.writeFile(path.join(home, 'storages', 'workspace.json'), JSON.stringify({
    global: { archivedSessionIds: [] },
    tables: { workspaces: { w1: { path: ws } } },
  }))
  process.env.DSH_HOME = home
  rootSession.header.cwd = ws
  // 上次删除失败留下的：会话存储目录 + 隔离区目录
  const pendingDir = path.join(home, 'sessions', '--test-ws--', 'session-old-0003')
  await fs.mkdir(pendingDir, { recursive: true })
  await fs.writeFile(path.join(pendingDir, 'session.v4.jsonl.zstd'), 'OLD')
  const trashDir = path.join(home, 'dsh-harbor', 'trash', '123-old')
  await fs.mkdir(trashDir, { recursive: true })
  await fs.writeFile(path.join(trashDir, 'x'), 'X')
  await fs.writeFile(path.join(home, 'dsh-harbor', 'deletions.jsonl'), JSON.stringify({
    t: Date.now(), action: 'delete-conversation', sessionId: 'session-old-0003', workspace: ws,
    pendingDirs: [{ sessionId: 'session-old-0003', path: pendingDir }],
  }) + '\n')
  const { ctx } = makeCtx(ws, home)
  apply(ctx, {})
  await wait(300)
  assert.equal(await exists(pendingDir), false, '待清理的会话存储应被删除')
  assert.equal(await exists(trashDir), false, '隔离区应被清空')
  const journal = await fs.readFile(path.join(home, 'dsh-harbor', 'deletions.jsonl'), 'utf8')
  assert.ok(journal.includes('cleanup-deletion'), '应记录清理结果')
})

test('启动清理不会删除仍被加载的会话存储', async () => {
  const base = path.join(os.tmpdir(), `dsh-corg-clean-live-${process.pid}-${++tmpSeq}`)
  const ws = path.join(base, 'ws-live')
  const home = path.join(base, 'home-live')
  await fs.mkdir(path.join(home, 'storages'), { recursive: true })
  await fs.mkdir(ws, { recursive: true })
  await fs.writeFile(path.join(home, 'storages', 'workspace.json'), JSON.stringify({
    global: { archivedSessionIds: [] },
    tables: { workspaces: { w1: { path: ws } } },
  }))
  process.env.DSH_HOME = home
  rootSession.header.cwd = ws
  const liveId = 'session-live-keep-0001'
  const pendingDir = path.join(home, 'sessions', '--test-ws--', liveId)
  await fs.mkdir(pendingDir, { recursive: true })
  await fs.writeFile(path.join(pendingDir, 'session.v4.jsonl.zstd'), 'KEEP')
  await fs.mkdir(path.join(home, 'dsh-harbor'), { recursive: true })
  await fs.writeFile(path.join(home, 'dsh-harbor', 'deletions.jsonl'), JSON.stringify({
    t: Date.now(), action: 'delete-conversation', sessionId: liveId, workspace: ws,
    pendingDirs: [{ sessionId: liveId, path: pendingDir }],
  }) + '\n')
  const liveSession = { id: liveId, header: { id: liveId, cwd: ws } }
  const { ctx } = makeCtx(ws, home, {
    sessions: {
      list: () => [liveSession],
      get: (id) => (id === liveId ? liveSession : undefined),
    },
  })
  apply(ctx, {})
  await wait(300)
  assert.equal(await exists(pendingDir), true, '仍被加载的会话存储不能被清理')
})

test('启动清扫会删除孤儿文件夹（标记指向已不存在的会话）', async () => {
  const base = path.join(os.tmpdir(), `dsh-corg-orphan-${process.pid}-${++tmpSeq}`)
  const ws = path.join(base, 'ws-orphan')
  const home = path.join(base, 'home-orphan')
  await fs.mkdir(path.join(home, 'storages'), { recursive: true })
  await fs.mkdir(path.join(ws, '对话'), { recursive: true })
  await fs.mkdir(path.join(ws, '对话归档'), { recursive: true })
  const keepId = 'session-live-keep-0001'
  // 孤儿文件夹：标记指向已消失的会话
  const orphanFolder = path.join(ws, '对话', '孤儿对话-12-06')
  await fs.mkdir(orphanFolder, { recursive: true })
  await fs.writeFile(path.join(orphanFolder, '.dsh-conversation.json'), JSON.stringify({
    sessionId: 'session-gone-0001', createdAt: Date.now(), version: 3, titleApplied: true, appliedTitle: '孤儿对话', archivedAt: null, baseline: [],
  }))
  await fs.writeFile(path.join(orphanFolder, 'note.txt'), 'orphan')
  // 正常文件夹：标记指向已知会话，应保留
  const keptFolder = path.join(ws, '对话', '正常对话-12-06')
  await fs.mkdir(keptFolder, { recursive: true })
  await fs.writeFile(path.join(keptFolder, '.dsh-conversation.json'), JSON.stringify({
    sessionId: keepId, createdAt: Date.now(), version: 3, titleApplied: true, appliedTitle: '正常对话', archivedAt: null, baseline: [],
  }))
  await fs.writeFile(path.join(keptFolder, 'keep.txt'), 'keep')
  await fs.writeFile(path.join(home, 'storages', 'workspace.json'), JSON.stringify({
    global: { archivedSessionIds: [], pinnedSessionIds: [] },
    tables: { workspaces: { w1: { path: ws } } },
  }))
  process.env.DSH_HOME = home
  rootSession.header.cwd = ws
  const { ctx } = makeCtx(ws, home, {
    sessionPersistence: { async list() { return [{ header: { id: keepId, cwd: ws } }] } },
    sessions: { list: () => [], get: () => undefined },
  })
  apply(ctx, {})
  await wait(3700) // 等延迟清扫执行（3 秒后）
  assert.equal(await exists(orphanFolder), false, '孤儿文件夹应被删除')
  assert.equal(await exists(keptFolder), true, '已知会话的文件夹应保留')
})

test('插件源码中的删除能力仅限 conv_delete 的会话清理', async () => {
  const src = await fs.readFile(PLUGIN, 'utf8')
  assert.doesNotMatch(src, /fs\.(unlink|rmdir|truncate|cp)\s*\(/)
  const rmCalls = [...src.matchAll(/fs\.rm\s*\(/g)]
  assert.equal(rmCalls.length, 6, '删除区应有 5 处 rm（会话存储/隔离区/重启清理/对话文件夹/孤儿清扫）+ 数据目录迁移清理 1 处')
  const sectionStart = src.indexOf('// ---- 删除对话')
  const sectionEnd = src.indexOf('// ---- 工具 ----')
  assert.ok(sectionStart > 0 && sectionEnd > sectionStart, '应能定位删除实现区')
  const migrateStart = src.indexOf('async function ensureDataDir()')
  const migrateEnd = src.indexOf('function deletionLogPath()')
  assert.ok(migrateStart > 0 && migrateEnd > migrateStart, '应能定位数据目录迁移函数')
  for (const m of rmCalls) {
    const inDeletion = m.index > sectionStart && m.index < sectionEnd
    const inMigration = m.index > migrateStart && m.index < migrateEnd
    assert.ok(inDeletion || inMigration, 'fs.rm 必须位于删除实现区或数据目录迁移内')
  }
  const writeCalls = [...src.matchAll(/fs\.writeFile\s*\(([^)]*)\)/g)].map((m) => m[1])
  assert.ok(writeCalls.length > 0, '应能找到 writeFile 调用以检查其作用对象')
  for (const arg of writeCalls) {
    assert.match(arg, /MARKER|readmePath|README|\.dsh-moves|logPath/, `writeFile 只应作用于插件自有文件：${arg}`)
  }
})

test('删除后迟到的标题事件不会重建对话文件夹', async () => {
  const s = await setupDeleteFixture({ live: ['session-target-0002'] })
  const del = s.tools.get('conv_delete')
  await del.execute({ target: s.targetId, confirm: true }, { agent: { id: sessionId } })
  assert.equal(await exists(s.folder), false)
  // 模拟与删除并发的迟到 session/title 事件
  fire(s.ctx, 'session/event', {
    id: s.targetId,
    header: { id: s.targetId, cwd: s.ws, origin: 'session' },
  }, { type: 'session/title', data: { title: '迟到标题' } })
  await wait(250)
  assert.equal(await exists(s.folder), false, '删除后不应重建原文件夹')
  const entries = await fs.readdir(s.activeRoot, { withFileTypes: true }).catch(() => [])
  let targetFolderFound = false
  for (const e of entries) {
    if (!e.isDirectory()) continue
    try {
      const marker = JSON.parse(await fs.readFile(path.join(s.activeRoot, e.name, '.dsh-conversation.json'), 'utf8'))
      if (marker?.sessionId === s.targetId) targetFolderFound = true
    } catch { /* 非本会话文件夹 */ }
  }
  assert.equal(targetFolderFound, false, '活跃根不应出现目标对话的新文件夹')
})

// ---- Web 客户端半边（client.js）回归：菜单项稳定显示、命令调用与提示 ----

let clientDef
async function loadClient() {
  if (clientDef) return clientDef
  globalThis.window = {
    __ModuleLoader__: {
      load(def) { clientDef = def },
    },
  }
  await import(`file://${CLIENT.replace(/\\/g, '/')}`)
  assert.ok(clientDef, 'client 模块应通过 __ModuleLoader__.load 注册')
  return clientDef
}

function makeClientCtx({ byId = {}, execute } = {}) {
  const notices = []
  const calls = []
  const dict = {}
  let menu
  const ctx = {
    effect(fn) { return fn() },
    locale: {
      register(ns, dictionaries) {
        Object.assign(dict, dictionaries?.zh ?? {})
        return () => {}
      },
      bind() { return (key) => dict[key] ?? key },
    },
    sessions: { list: { getSnapshot: () => ({ byId }) } },
    remote: {
      commands: {
        async execute(agentId, line, attachments) {
          calls.push({ agentId, line, attachments })
          return execute(agentId, line, attachments)
        },
      },
    },
    contextMenus: {
      register(def) { menu = def; return () => {} },
      notify(text, success) { notices.push({ text, success }) },
    },
  }
  return { ctx, notices, calls, getMenu: () => menu }
}

test('Web 客户端：右键菜单始终显示删除项，并通过 Host 命令删除', async () => {
  const def = await loadClient()
  const mod = def.factory(() => {})
  const mainId = 'session-main-0001'
  const { ctx, notices, calls, getMenu } = makeClientCtx({
    byId: { [mainId]: { id: mainId, retainedBy: { mainView: 1 } } },
    execute: async () => ({ ok: true, value: { result: { kind: 'success', text: '已彻底删除对话' } } }),
  })
  mod.apply(ctx)
  const menu = getMenu()
  assert.ok(menu, '应注册会话右键菜单')
  assert.equal(menu.target, 'session')
  const actions = menu.resolve({ sessionId: 'session-target-0002', displayTitle: '目标' })
  assert.equal(actions.length, 1, '任何会话都应显示删除项')
  assert.equal(actions[0].danger, true)
  await actions[0].run()
  assert.equal(calls.length, 1)
  assert.equal(calls[0].agentId, mainId, '命令应在主视图会话中执行')
  assert.equal(calls[0].line, '/delete-session session-target-0002')
  assert.deepEqual(notices, [{ text: '已彻底删除对话', success: true }])
  // 回归：当前会话自身也必须显示删除项（由 Host 统一给出拒绝原因，避免菜单时有时无）
  assert.equal(menu.resolve({ sessionId: mainId, displayTitle: '当前' }).length, 1)
})

test('Web 客户端：没有打开任何对话时提示先打开对话', async () => {
  const def = await loadClient()
  const mod = def.factory(() => {})
  const { ctx, notices, calls, getMenu } = makeClientCtx({
    byId: {},
    execute: async () => { throw new Error('不应调用命令') },
  })
  mod.apply(ctx)
  const actions = getMenu().resolve({ sessionId: 'session-target-0002', displayTitle: '目标' })
  await actions[0].run()
  assert.equal(calls.length, 0)
  assert.equal(notices.length, 1)
  assert.equal(notices[0].success, false)
  assert.match(notices[0].text, /请先打开任意对话/)
})

test('Web 客户端：删除被拒绝时显示 Host 返回的原因', async () => {
  const def = await loadClient()
  const mod = def.factory(() => {})
  const mainId = 'session-main-0001'
  const { ctx, notices, getMenu } = makeClientCtx({
    byId: { [mainId]: { id: mainId, retainedBy: { mainView: 1 } } },
    execute: async () => ({ ok: true, value: { result: { kind: 'error', text: '不能删除该对话：它正在生成回复' } } }),
  })
  mod.apply(ctx)
  const actions = getMenu().resolve({ sessionId: 'session-target-0002', displayTitle: '目标' })
  await actions[0].run()
  assert.equal(notices.length, 1)
  assert.equal(notices[0].success, false)
  assert.match(notices[0].text, /正在生成回复/)
})

test('Web 客户端：命令通道失败时提示失败原因', async () => {
  const def = await loadClient()
  const mod = def.factory(() => {})
  const mainId = 'session-main-0001'
  const { ctx, notices, getMenu } = makeClientCtx({
    byId: { [mainId]: { id: mainId, retainedBy: { mainView: 1 } } },
    execute: async () => ({ ok: false, error: { message: 'gateway unavailable' } }),
  })
  mod.apply(ctx)
  const actions = getMenu().resolve({ sessionId: 'session-target-0002', displayTitle: '目标' })
  await actions[0].run()
  assert.equal(notices.length, 1)
  assert.equal(notices[0].success, false)
  assert.match(notices[0].text, /gateway unavailable/)
})

test('数据目录：旧名 conversation-organizer 自动迁移为 dsh-harbor', async () => {
  const base = path.join(os.tmpdir(), `dsh-corg-migrate-${process.pid}-${++tmpSeq}`)
  const ws = path.join(base, 'ws-migrate')
  const home = path.join(base, 'home-migrate')
  await fs.mkdir(path.join(home, 'storages'), { recursive: true })
  await fs.mkdir(ws, { recursive: true })
  await fs.writeFile(path.join(home, 'storages', 'workspace.json'), JSON.stringify({
    global: { archivedSessionIds: [] },
    tables: { workspaces: { w1: { path: ws } } },
  }))
  process.env.DSH_HOME = home
  rootSession.header.cwd = ws
  // 模拟老版本留下的数据目录（旧名）
  const oldDir = path.join(home, 'conversation-organizer')
  await fs.mkdir(oldDir, { recursive: true })
  await fs.writeFile(path.join(oldDir, 'deletions.jsonl'), JSON.stringify({
    t: Date.now(), action: 'delete-conversation', sessionId: 'old-session-0001', workspace: ws, pendingDirs: [],
  }) + '\n')
  const { ctx } = makeCtx(ws, home)
  apply(ctx, {})
  await wait(400)
  assert.equal(await exists(oldDir), false, '旧数据目录应被迁移（改名）')
  assert.equal(await exists(path.join(home, 'dsh-harbor', 'deletions.jsonl')), true, '新数据目录应存在且保留审计日志')
  const journal = await fs.readFile(path.join(home, 'dsh-harbor', 'deletions.jsonl'), 'utf8')
  assert.ok(journal.includes('old-session-0001'), '迁移后审计日志内容不丢')
})

// 简易运行器（node 直接执行时也能跑）
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  console.log('用 node --test 运行以获得完整结果')
}
