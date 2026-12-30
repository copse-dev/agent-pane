import { readFileSync } from 'node:fs'
import { resolve, dirname } from 'node:path'
import { buildGateReport, buildGateWindow } from './lib/gate-report.mts'

const [first, ...rest] = process.argv.slice(2)
if (!first || (first === '--window' && rest.length === 0)) {
  throw new Error(
    'Usage: node scripts/report-gate-evidence.mts manifest.json | --window oldest.json ... newest.json',
  )
}
const report =
  first === '--window'
    ? buildGateWindow(
        rest.map((file) => ({
          manifestText: readFileSync(file, 'utf8'),
          readRecord: (path): string => readFileSync(resolve(dirname(file), path), 'utf8'),
        })),
      )
    : buildGateReport(readFileSync(first, 'utf8'), (path) =>
        readFileSync(resolve(dirname(first), path), 'utf8'),
      )
console.log(JSON.stringify(report, null, 2))
