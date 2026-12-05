exports.change = async (ctx, allow) => {
  if (
    allow &&
    !(await ctx.confirmNativeAction({
      title: 'Allow paired phones while Copse is closed?',
      detail: 'Paired phones can send a message while your Mac is awake.',
    }))
  )
    return
  return ctx.setPhoneAccess(allow)
}
