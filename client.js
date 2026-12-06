/**
 * 对话工作区整理 · Web 客户端半边
 * 在会话列表的右键菜单中稳定加入「删除会话」：调用 Host 命令 /delete-session <会话ID>，
 * 由 Host 弹出确认提示并执行彻底删除。已打开但空闲的对话可直接删除（无需重启 DSH），
 * 能不能删、为什么不能删由 Host 统一判定并通过通知返回明确原因。
 */
window.__ModuleLoader__.load({
  id: 'dsh-conversation-organizer',
  factory(require) {
    const NS = 'conversation-organizer'
    const zh = {
      'delete.menu': '删除会话',
      'delete.failed': '删除失败',
      'delete.done': '已删除对话',
      'delete.noSession': '请先打开任意对话，再从菜单删除其他对话',
      'delete.unavailable': '删除命令不可用（插件未加载）',
      'delete.refused': '未删除任何内容',
    }
    const en = {
      'delete.menu': 'Delete conversation',
      'delete.failed': 'Delete failed',
      'delete.done': 'Conversation deleted',
      'delete.noSession': 'Open any conversation first, then delete another one from this menu',
      'delete.unavailable': 'Delete command unavailable (plugin not loaded)',
      'delete.refused': 'Nothing was deleted',
    }
    return {
      inject: ['contextMenus', 'sessions', 'locale', 'remote', 'remote.commands'],
      apply(ctx) {
        ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'conversation-organizer: dictionaries')
        const t = ctx.locale.bind(NS)
        /** 当前主视图对话 id（命令必须由一个活跃会话执行）。 */
        const currentSessionId = () => {
          const rows = ctx.sessions.list.getSnapshot().byId
          const row = Object.values(rows).find((entry) => ((entry && entry.retainedBy && entry.retainedBy.mainView) || 0) > 0)
          return row ? row.id : undefined
        }
        ctx.effect(() => ctx.contextMenus.register({
          id: 'conversation-organizer.delete-session',
          target: 'session',
          order: 650,
          // 每个会话都稳定显示「删除会话」；具体能不能删、为什么不能删，由 Host 统一判定，
          // 点击后通过通知给出明确原因，避免菜单项时有时无。
          resolve: (target) => [{
            id: 'delete-session',
            label: t('delete.menu'),
            danger: true,
            separatorBefore: true,
            run: async () => {
              try {
                const currentId = currentSessionId()
                if (!currentId) throw new Error(t('delete.noSession'))
                const result = await ctx.remote.commands.execute(currentId, `/delete-session ${target.sessionId}`, [])
                if (!result.ok) throw new Error(result.error.message)
                if (result.value === undefined) throw new Error(t('delete.unavailable'))
                if (result.value.result.kind === 'error') throw new Error(result.value.result.text)
                ctx.contextMenus.notify(result.value.result.text || t('delete.done'), true)
              } catch (error) {
                ctx.contextMenus.notify(error && error.message ? error.message : String(error), false)
              }
            },
          }],
        }), 'conversation-organizer: delete session menu')
      },
    }
  },
})
