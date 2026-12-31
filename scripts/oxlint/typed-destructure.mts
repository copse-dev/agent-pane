/**
 * Oxlint does not yet ship the typed destructuring rule. Invoke the installed
 * TypeScript ESLint implementation once per matching file, using its own parser
 * and checker. Never infer unused members from the spelling of the pattern.
 */
import { Linter } from 'eslint'
import ts from 'typescript-eslint'

interface Location {
  line: number
  column: number
}

interface RuleContext {
  filename: string
  sourceCode: { text: string }
  report(report: { loc: { start: Location; end: Location }; message: string }): void
}

const rule = '@typescript-eslint/no-unused-destructure-type-properties'

export const typedDestructure = {
  meta: { type: 'suggestion', schema: [] },
  create(context: RuleContext): Record<string, () => void> {
    let checked = false
    return {
      // The upstream rule starts from these exact two typed patterns.
      'ArrayPattern[typeAnnotation], ObjectPattern[typeAnnotation]'(): void {
        if (checked) return
        checked = true
        const messages = new Linter().verify(
          context.sourceCode.text,
          {
            files: ['**/*.{ts,tsx,mts,cts}'],
            languageOptions: { parser: ts.parser, parserOptions: { projectService: true } },
            plugins: { '@typescript-eslint': ts.plugin },
            rules: { [rule]: 'error' },
          },
          { filename: context.filename, allowInlineConfig: false },
        )
        for (const message of messages) {
          if (message.ruleId !== rule) throw new Error(message.message)
          const start = { line: message.line, column: message.column - 1 }
          const end = {
            line: message.endLine ?? message.line,
            column: (message.endColumn ?? message.column) - 1,
          }
          context.report({ loc: { start, end }, message: message.message })
        }
      },
    }
  },
}
