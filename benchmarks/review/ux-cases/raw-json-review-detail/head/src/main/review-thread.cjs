exports.resolve = async (ctx, thread) => {
  const detail = JSON.stringify(
    { reviewThreadId: thread.id, pullRequestNodeId: thread.pullId },
    null,
    2,
  )
  if (!(await ctx.confirmNativeAction({ title: 'Resolve review thread?', detail }))) return
  return ctx.resolve(thread.id)
}
