exports.resolve = async (ctx, thread) => {
  if (!(await ctx.confirmNativeAction({ title: 'Resolve review thread?', detail: thread.subject })))
    return
  return ctx.resolve(thread.id)
}
