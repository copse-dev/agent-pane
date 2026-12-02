exports.save = async (ctx, previous, next) => {
  const changed = next.filter((agent, i) => agent.command !== previous[i]?.command)
  if (!changed.length) return ctx.persist(next)
  if (
    !(await ctx.confirmNativeAction({
      title: 'Change agent commands?',
      detail: changed.map((a) => a.name + ': ' + a.command).join('\n'),
    }))
  )
    return
  return ctx.persist(next)
}
