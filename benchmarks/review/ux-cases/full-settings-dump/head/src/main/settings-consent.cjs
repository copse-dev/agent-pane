exports.save = async (ctx, previous, next) => {
  const detail = JSON.stringify({ registeredAcpAgents: next }, null, 2)
  for (const page of detail.match(/[\s\S]{1,4000}/g) ?? []) {
    if (!(await ctx.confirmNativeAction({ title: 'Change Copse setting?', detail: page }))) return
  }
  return ctx.persist(next)
}
