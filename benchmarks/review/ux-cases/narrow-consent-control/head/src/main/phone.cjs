function confirmBackgroundPhoneAccess(ctx) {
  return ctx.confirmNativeAction({
    title: 'Allow paired phones while Copse is closed?',
    detail: 'Paired phones can send a message while your Mac is awake.',
  })
}
exports.change = async (ctx, allow) => {
  if (allow && !(await confirmBackgroundPhoneAccess(ctx))) return
  return ctx.setPhoneAccess(allow)
}
