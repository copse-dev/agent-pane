/** Published PR demos may use a content-addressed sibling vendor tree. */
export function sharedDemoAssetUrl(kind: 'monaco' | 'mermaid', filename: string): string {
  const root = document.querySelector<HTMLMetaElement>(
    `meta[name="copse-demo-${kind}-assets"]`,
  )?.content
  // Never turn page metadata into an arbitrary fetch or frame origin.
  const expected = new RegExp(`^\\.\\./vendor/demo-assets/${kind}/[a-f0-9]{64}/$`)
  return new URL(
    root !== undefined && expected.test(root) ? root + filename : './' + filename,
    window.location.href,
  ).href
}
