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

/** The confirmation with every string passed through {@link revealInvisible}. */
export function revealedConfirmation(confirmation: HighRiskConfirmation): HighRiskConfirmation {
  return {
    title: revealInvisible(confirmation.title),
    summary: revealInvisible(confirmation.summary),
    approveLabel: revealInvisible(confirmation.approveLabel),
    rows: confirmation.rows.map((row) => ({
      label: revealInvisible(row.label),
      value: revealInvisible(row.value),
      ...(row.previous === undefined ? {} : { previous: revealInvisible(row.previous) }),
    })),
  }
}
