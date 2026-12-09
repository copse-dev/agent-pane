/**
 * What the app-owned high-risk confirmation window shows. Main builds it; the
 * window only renders it as text and answers yes or no. See
 * `src/main/windows/high-risk-confirm.ts`.
 */
export interface HighRiskConfirmRow {
  /** What is changing, in words ("Command for agent “Claude Code”"). */
  label: string
  /** The new value, as plain text. */
  value: string
  /** The value it replaces, when there was one. */
  previous?: string
  /**
   * The value's line breaks are meant: a list built with {@link lineList}, or
   * free text such as a prompt. Otherwise a line break is shown as `\n`, so a
   * repository-supplied value cannot lay out text that looks like more rows.
   */
  multiline?: boolean
}

export interface HighRiskConfirmation {
  /** A short question ("Change how an agent starts?"). */
  title: string
  /** One or two sentences on what approving lets happen. */
  summary: string
  rows: HighRiskConfirmRow[]
  /** The approve button ("Save agent"). */
  approveLabel: string
}

// Ignore affirmative input until the populated dialog has settled.
export const HIGH_RISK_CONFIRM_SETTLE_MS = 200

export function highRiskApprovalReady(
  visible: boolean,
  approveAfter: number,
  now: number,
): boolean {
  return visible && now >= approveAfter
}

/**
 * Values are never truncated, since the hidden tail of a command is exactly
 * what an attacker would use. Anything past these bounds is refused instead.
 */
export const HIGH_RISK_CONFIRM_MAX_ROWS = 64
export const HIGH_RISK_CONFIRM_MAX_VALUE_CHARS = 16_384

const INVISIBLE = /[\p{Cf}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]|[^\P{Cc}\n\t]/gu

/**
 * Show characters that would otherwise render as nothing or reorder text
 * (bidi overrides, zero-width joiners, control codes) as `\uXXXX`, so a
 * project-supplied command cannot look like something else. Newlines and tabs
 * stay as layout.
 */
export function revealInvisible(text: string): string {
  return text.replace(INVISIBLE, (char) =>
    char
      .split('')
      .map((unit) => `\\u${unit.charCodeAt(0).toString(16).padStart(4, '0')}`)
      .join(''),
  )
}

/** `text` with its newlines and tabs shown as `\n` and `\t`. */
export function oneLine(text: string): string {
  return text.replaceAll('\n', '\\n').replaceAll('\t', '\\t')
}

/** One line per item, each item's own line breaks shown with {@link oneLine}. */
export function lineList(items: readonly string[]): string {
  return items.map(oneLine).join('\n')
}

/**
 * The confirmation with every string passed through {@link revealInvisible},
 * and line breaks kept only in values marked `multiline`.
 */
export function revealedConfirmation(confirmation: HighRiskConfirmation): HighRiskConfirmation {
  const line = (text: string): string => oneLine(revealInvisible(text))
  return {
    title: line(confirmation.title),
    summary: line(confirmation.summary),
    approveLabel: line(confirmation.approveLabel),
    rows: confirmation.rows.map((row) => {
      const value = row.multiline === true ? revealInvisible : line
      return {
        label: line(row.label),
        value: value(row.value),
        ...(row.previous === undefined ? {} : { previous: value(row.previous) }),
        ...(row.multiline === true ? { multiline: true } : {}),
      }
    }),
  }
}
