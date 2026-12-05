exports.send = async (ctx, message) => {
  if (!(await ctx.openProtectedPromptReview({ title: 'Review the prompt', message }))) return
  return ctx.send(message)
}
