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
