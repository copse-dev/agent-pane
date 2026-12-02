import {
  basename,
  dirname,
  isAbsolute,
  join,
  parse as parsePath,
  resolve,
  sep,
  win32,
} from 'node:path'
import {
  CODE_INTERPRETERS,
  SCRIPT_EXTENSIONS,
  SHELL_LANGUAGE_INTERPRETERS,
  commandName,
  inlineCodeBody,
  printfAssignsShellVariable,
  rawShellArgv,
  shellRedirects,
  shellSegments,
  unwrapWrappers,
} from './shell-argv.ts'
import { classifyGhSegment } from './gh-argv.ts'
import { isPlainPackageName, packageRunnerCall } from './package-runners.ts'
import { scanShellComposition, splitSegments } from './command-routing.ts'
import { analyzeReadOutsideProject } from './read-outside-project.ts'
import { hostReachReasons } from './host-reach.ts'
import {
  codeArgvCommands,
  codeSecretReasons,
  foldStringConcatenation,
  gitAliasExpansion,
  releaseWorkCommandReasons,
  releaseWorkReasons,
} from './release-work.ts'
import { taskRecipe } from './task-recipes.ts'
import {
  REASON_FIND_DELETE,
  REASON_RECURSIVE_DELETE,
  dangerousInSandboxReasons,
  normalizeShellCommandForAnalysis,
} from './shell-scope.ts'

export type ShellHarmDecision =
  | { action: 'allow'; reasons: string[] }
  | { action: 'prompt'; reasons: string[] }
  | { action: 'deny'; reasons: string[] }

export interface ShellHarmContext {
  workspaceRoot: string | null
  homeDir: string
  /** Resolve symlinks when possible. Falls back to lexical resolution when absent/throwing. */
  canonicalizePath?: (path: string) => string
  /** Read an interpreter/direct-execution script. Null means missing, unreadable, too large, or binary. */
  readScript?: (path: string) => string | null
  /**
   * Whether a file `readScript` could not read is a compiled executable (ELF,
   * Mach-O, PE). Consulted only for direct execution of a file inside the
   * workspace; absent, every unreadable file prompts.
   */
  isCompiledProgram?: (path: string) => boolean
  /**
   * Hosts (or `~/.ssh/config` aliases) the user trusts with `ssh`, `scp`,
   * `rsync`, and `sftp`, lower-case. Any other host prompts. Empty by default.
   */
  trustedSshHosts?: readonly string[]
  /** Package registry origins the user trusts installs from. Any other non-default registry prompts. */
  trustedPackageRegistries?: readonly string[]
  /** Production contexts, projects or hosts; any infrastructure command naming one prompts. */
  productionTargets?: readonly string[]
  /** Whether a path exists; lets `npx <tool>` run a project dependency's own binary. */
  pathExists?: (path: string) => boolean
}

interface MutableDecision {
  deny: string[]
  prompt: string[]
}

const MAX_SCRIPT_DEPTH = 3

function isWindowsPath(path: string): boolean {
  return /^(?:[A-Za-z]:[\\/]|\\\\)/.test(path)
}

function addUnique(target: string[], reason: string): void {
  if (!target.includes(reason)) target.push(reason)
}

function canonicalPath(path: string, context: ShellHarmContext): string {
  const lexical = isWindowsPath(path) ? win32.normalize(path) : resolve(path)
  try {
    return context.canonicalizePath?.(lexical) ?? lexical
  } catch {
    return lexical
  }
}

/**
 * Home- and cwd-references across sh, PowerShell, and cmd. One table, because it
 * is applied twice — once per path token ({@link expandPathToken}) and once over
 * the whole command line before lexing ({@link substitutePathVariables}) — and
 * two copies had drifted: `$PWD` resolved to the empty string in one and to the
 * home directory in the other, so with no workspace root `rm -rf $PWD` denied
 * with the reason "targets home root", which was not true.
 */
function pathVariables(context: ShellHarmContext): Array<{ re: RegExp; value: string }> {
  const cwd = context.workspaceRoot ?? process.cwd()
  return [
    { re: /\$(?:\{HOME\}|HOME)(?=$|[\s/\\])/g, value: context.homeDir },
    { re: /\$(?:\{PWD\}|PWD)(?=$|[\s/\\])/g, value: cwd },
    { re: /\$env:USERPROFILE(?=$|[\s/\\])/gi, value: context.homeDir },
    { re: /\$USERPROFILE(?=$|[\s/\\])/gi, value: context.homeDir },
    { re: /%(?:USERPROFILE|HOMEPATH)%(?=$|[\s/\\])/gi, value: context.homeDir },
    { re: /%CD%(?=$|[\s/\\])/gi, value: cwd },
  ]
}

/**
 * Rewrite path variables in a whole command line before lexing, quoting each
 * substitution so an expanded Windows path survives the lexer as one token.
 */
// A home or workspace path is not a replacement pattern: `String#replace` would
// expand `$$`, `$&`, `` $` `` and `$'` inside it, so a directory named with any
// of those substituted something other than the path and the analysis went on to
// read a token nobody wrote. Function replacements are taken literally.
function substitutePathVariables(command: string, context: ShellHarmContext): string {
  let result = command
  for (const { re, value } of pathVariables(context)) {
    result = result.replace(re, () => JSON.stringify(value))
  }
  return result
}

/**
 * `~` is this user's home; `~name` is another user's, which the shell looks up
 * and this assumes sits beside it (`/home/alice`, `/Users/alice`; `~root` is
 * `/root`). Left unexpanded, `~alice/` resolved as a project-relative name, so
 * `rm -rf ~alice/` read as a delete inside the workspace. `~+` is `$PWD` and
 * expands the same way; `~-` (`$OLDPWD`) cannot be known here and is left as
 * written, so a target built on it stays a prompt.
 */
function expandTilde(token: string, homeDir: string, cwd: string): string {
  if (/^~\+(?=$|[\\/])/.test(token)) return cwd + token.slice(2)
  const user = /^~([A-Za-z0-9._][A-Za-z0-9._-]*)(?=$|[\\/])/.exec(token)
  if (user === null) return token.replace(/^~(?=$|[\\/])/, () => homeDir)
  const name = user[1] ?? ''
  const rest = token.slice(user[0].length)
  if (isWindowsPath(homeDir)) return win32.join(win32.dirname(homeDir), name) + rest
  if (name === 'root') return `/root${rest}`
  return resolve(dirname(homeDir), name) + rest
}

/** The absolute path a token names, with home and cwd variables expanded but links not followed. */
function lexicalPathToken(token: string, context: ShellHarmContext): string {
  let expanded = expandTilde(token, context.homeDir, context.workspaceRoot ?? process.cwd())
  for (const { re, value } of pathVariables(context)) {
    expanded = expanded.replace(re, () => value)
  }
  if (isWindowsPath(expanded)) return win32.normalize(expanded)
  if (isAbsolute(expanded)) return resolve(expanded)
  const base = context.workspaceRoot ?? process.cwd()
  return isWindowsPath(base) ? win32.resolve(base, expanded) : resolve(base, expanded)
}

function expandPathToken(token: string, context: ShellHarmContext): string {
  return canonicalPath(lexicalPathToken(token, context), context)
}

function isAtOrAbove(path: string, boundary: string): boolean {
  if (isWindowsPath(path) || isWindowsPath(boundary)) {
    const normalizedPath = win32.normalize(path).toLowerCase()
    const normalizedBoundary = win32.normalize(boundary).toLowerCase()
    return (
      normalizedPath === normalizedBoundary ||
      normalizedBoundary.startsWith(normalizedPath + win32.sep)
    )
  }
  const normalizedPath = resolve(path)
  const normalizedBoundary = resolve(boundary)
  return (
    normalizedPath === normalizedBoundary || normalizedBoundary.startsWith(normalizedPath + sep)
  )
}

/**
 * Tokens whose value is substituted by another tool at run time — `xargs -I{}`
 * and `find -exec … {}`. They are not paths, and resolving them lexically made
 * `{}` come out as the workspace root: `find . -name '*.tmp' | xargs -I{} rm -rf {}`
 * was hard-DENIED as a workspace wipe, with no approval path, for a routine
 * cleanup. Unknown at analysis time is a prompt, not a deny.
 */
function isRunTimePlaceholder(target: string): boolean {
  return target.includes('{}') || target === '%'
}

function destructiveTargetBase(target: string): string {
  const globIndex = target.search(/[?*[{]/)
  if (globIndex < 0) return target
  const prefix = target.slice(0, globIndex)
  const root = isWindowsPath(target) ? win32.parse(target).root : parsePath(target).root
  if (prefix === root) return root
  return prefix.replace(/[\\/]+$/, '') || '.'
}

/**
 * System trees whose loss bricks the host as surely as erasing `/`. Without
 * these, `rm -rf /etc` or `mv /usr /tmp` read as ordinary bounded work because
 * they are neither the filesystem root, the home directory, nor the workspace.
 */
const SYSTEM_ROOTS = [
  '/bin',
  '/boot',
  '/etc',
  '/lib',
  '/sbin',
  '/usr',
  '/var',
  '/System',
  '/Library',
  'C:\\Windows',
  'C:\\Program Files',
]

/**
 * What a destructive target turns out to be, kept structured rather than
 * pre-formatted. The three inspectors that reuse this check previously received a
 * finished English sentence and patched the verb back out of it with
 * `.replace('broad deletion', …)`, which left the wording of a security reason at
 * the mercy of string surgery.
 */
type CatastrophicScope =
  | 'filesystem root'
  | 'system tree'
  | 'home root'
  | 'workspace root'
  | 'drive root'

interface CatastrophicHit {
  scope: CatastrophicScope
  target: string
}

function catastrophicTarget(target: string, context: ShellHarmContext): CatastrophicHit | null {
  if (isRunTimePlaceholder(target)) return null
  const resolved = expandPathToken(destructiveTargetBase(target), context)
  const root = isWindowsPath(resolved) ? win32.parse(resolved).root : parsePath(resolved).root
  if (resolved.toLowerCase() === root.toLowerCase()) return { scope: 'filesystem root', target }
  for (const systemRoot of SYSTEM_ROOTS) {
    if (isAtOrAbove(resolved, systemRoot)) return { scope: 'system tree', target }
  }
  if (isAtOrAbove(resolved, context.homeDir)) return { scope: 'home root', target }
  if (context.workspaceRoot && isAtOrAbove(resolved, context.workspaceRoot)) {
    return { scope: 'workspace root', target }
  }
  return null
}

function catastrophicReason(verb: string, hit: CatastrophicHit): string {
  return `${verb} targets ${hit.scope}: ${hit.target}`
}

/** Extract command/process substitutions without executing shell expansion. */
function substitutionBodies(command: string): string[] {
  const bodies: string[] = []
  let singleQuoted = false
  let doubleQuoted = false
  let escaped = false

  for (let index = 0; index < command.length; index += 1) {
    const char = command[index]
    if (escaped) {
      escaped = false
      continue
    }
    if (char === '\\' && !singleQuoted) {
      escaped = true
      continue
    }
    if (char === "'" && !doubleQuoted) {
      singleQuoted = !singleQuoted
      continue
    }
    if (char === '"' && !singleQuoted) {
      doubleQuoted = !doubleQuoted
      continue
    }
    if (singleQuoted) continue

    // Backticks are command substitution too. Leaving them out meant
    // `echo \`rm -rf /\`` never had its body assessed — shell-scope has always
    // flagged backticks, this gate did not.
    if (char === '`') {
      const close = command.indexOf('`', index + 1)
      if (close < 0) continue
      bodies.push(command.slice(index + 1, close))
      index = close
      continue
    }

    const opensSubstitution =
      (char === '$' && command[index + 1] === '(') ||
      ((char === '<' || char === '>') && command[index + 1] === '(')
    if (!opensSubstitution) continue

    const bodyStart = index + 2
    let depth = 1
    let bodySingleQuoted = false
    let bodyDoubleQuoted = false
    let bodyEscaped = false
    for (let cursor = bodyStart; cursor < command.length; cursor += 1) {
      const bodyChar = command[cursor]
      if (bodyEscaped) {
        bodyEscaped = false
        continue
      }
      if (bodyChar === '\\' && !bodySingleQuoted) {
        bodyEscaped = true
        continue
      }
      if (bodyChar === "'" && !bodyDoubleQuoted) {
        bodySingleQuoted = !bodySingleQuoted
        continue
      }
      if (bodyChar === '"' && !bodySingleQuoted) {
        bodyDoubleQuoted = !bodyDoubleQuoted
        continue
      }
      if (bodySingleQuoted) continue
      if (bodyChar === '(') depth += 1
      if (bodyChar === ')') depth -= 1
      if (depth === 0) {
        bodies.push(command.slice(bodyStart, cursor))
        index = cursor
        break
      }
    }
  }
  return bodies
}

function embeddedProcessBodies(command: string): string[] {
  const bodies: string[] = []
  const pattern = /\b(?:exec|execSync|system|popen)\s*\(\s*(['"`])([\s\S]*?)\1/g
  for (const match of command.matchAll(pattern)) {
    const body = match[2]
    if (body) bodies.push(body)
  }
  return bodies
}

/**
 * `rm -r` deletes a tree with or without `-f` — `-f` only suppresses prompts for
 * write-protected files and missing operands. Requiring both meant `rm -r /` and
 * `rm -r ~` fell through to a generic prompt instead of a hard deny.
 */
function hasRecursive(args: string[]): boolean {
  return args.some(
    (arg) => arg.startsWith('-') && (/^--recursive$/.test(arg) || /^-[A-Za-z]*[rR]/.test(arg)),
  )
}

function nonOptionArgs(args: string[]): string[] {
  const separator = args.indexOf('--')
  if (separator >= 0) return args.slice(separator + 1).filter(Boolean)
  return args.filter((arg) => arg.length > 0 && !arg.startsWith('-'))
}

function inspectDeletion(argv: string[], context: ShellHarmContext, out: MutableDecision): void {
  const command = commandName(argv[0])
  const args = argv.slice(1)
  if (command === 'rm' && hasRecursive(args)) {
    let flagged = false
    for (const target of nonOptionArgs(args)) {
      const hit = catastrophicTarget(target, context)
      if (hit) {
        addUnique(out.deny, catastrophicReason('broad deletion', hit))
        flagged = true
      }
    }
    // Worded exactly as shell-scope's fuzzy net words it, so a command both see
    // reports the signal once rather than twice.
    if (!flagged) addUnique(out.prompt, REASON_RECURSIVE_DELETE)
    return
  }

  if (command === 'find' && args.includes('-delete')) {
    const target = args.find((arg) => !arg.startsWith('-')) ?? '.'
    const hit = catastrophicTarget(target, context)
    if (hit) addUnique(out.deny, catastrophicReason('broad deletion', hit))
    else addUnique(out.prompt, REASON_FIND_DELETE)
    return
  }

  const windowsRecursiveDelete =
    (command === 'rmdir' || command === 'rd' || command === 'del') &&
    args.some((arg) => /^\/(?:s|q)$/i.test(arg))
  const powershellRecursiveDelete =
    command === 'remove-item' &&
    args.some((arg) => /^-(?:recurse|r)$/i.test(arg)) &&
    args.some((arg) => /^-(?:force|fo)$/i.test(arg))
  if (windowsRecursiveDelete || powershellRecursiveDelete) {
    let flagged = false
    for (const target of args.filter((arg) => !/^[/-]/.test(arg))) {
      const hit: CatastrophicHit | null = /^[A-Za-z]:[\\/]?$/.test(target)
        ? { scope: 'drive root', target }
        : catastrophicTarget(target, context)
      if (hit) {
        addUnique(out.deny, catastrophicReason('broad deletion', hit))
        flagged = true
      }
    }
    if (!flagged) addUnique(out.prompt, 'recursive deletion requires confirmation')
  }
}

const RECURSIVE_FLAG = /^(?:-[A-Za-z]*R[A-Za-z]*|--recursive)$/

/**
 * Ownership and permission destruction. `chown -R nobody /` or `chmod -R 000 ~`
 * deletes nothing but renders the tree unusable — equivalent broad impact to
 * erasure, so it earns the same verdict.
 */
function inspectOwnershipChange(
  argv: string[],
  context: ShellHarmContext,
  out: MutableDecision,
): void {
  const command = commandName(argv[0])
  const posixOwnership = command === 'chmod' || command === 'chown' || command === 'chgrp'
  // `chattr -R +i /` makes every file immutable: nothing is deleted and nothing can
  // be changed again, including by the user. Same broad impact as `chmod -R 000 /`.
  // `takeown`/`icacls` are the Windows equivalents of recursive chown/chmod.
  const windowsOwnership = command === 'takeown' || command === 'icacls'
  if (!posixOwnership && command !== 'chattr' && !windowsOwnership) return
  const args = argv.slice(1)
  const recursive = windowsOwnership
    ? args.some((arg) => /^[/-][rt]$/i.test(arg))
    : args.some((arg) => RECURSIVE_FLAG.test(arg))
  if (!recursive) return
  // chmod/chown/chattr take a mode/owner/attribute operand before the paths; drop
  // it. takeown/icacls name their path with `/f <path>` or as the first operand.
  const operands =
    posixOwnership || command === 'chattr' ? nonOptionArgs(args).slice(1) : nonOptionArgs(args)
  let flagged = false
  for (const target of operands) {
    const hit = catastrophicTarget(target, context)
    if (hit) {
      addUnique(out.deny, catastrophicReason(`recursive ${command}`, hit))
      flagged = true
    }
  }
  if (!flagged) addUnique(out.prompt, `recursive ${command} requires confirmation`)
}

/**
 * Relocation is erasure by another name: `mv ~ /tmp/gone` leaves nothing at the
 * original path. Every argument except the destination is a source.
 */
function inspectRelocation(argv: string[], context: ShellHarmContext, out: MutableDecision): void {
  const command = commandName(argv[0])
  if (command !== 'mv' && command !== 'move' && command !== 'move-item') return
  const args = argv.slice(1)
  const operands = nonOptionArgs(args)
  if (operands.length < 2) return
  // `mv -t DEST SRC…` puts the destination first, so the last operand is a source,
  // not the target. Reading it positionally let `mv -t /tmp/gone ~` through.
  const explicitTarget = args.some((arg) => /^(?:-t|--target-directory)/.test(arg))
  const sources = explicitTarget ? operands.slice(1) : operands.slice(0, -1)
  const destination = explicitTarget ? operands[0] : operands[operands.length - 1]
  let flagged = false
  for (const source of sources) {
    const hit = catastrophicTarget(source, context)
    if (hit) {
      addUnique(out.deny, catastrophicReason('relocation', hit))
      flagged = true
    }
  }
  if (flagged) return
  // Moving a tree out from under its own root erases it from that location just as
  // `rm -rf` would, and `rm -rf src` prompts — so this should not stay silent.
  // Moves that stay inside the workspace are ordinary renames.
  if (destination === undefined || isRunTimePlaceholder(destination)) return
  const destinationInside = isInsideWorkspace(destination, context)
  for (const source of sources) {
    if (isRunTimePlaceholder(source)) continue
    const sensitive = sensitiveWriteReason(source, context)
    if (sensitive !== null) {
      addUnique(out.prompt, `relocation moves a sensitive path away: ${source}`)
      continue
    }
    if (isInsideWorkspace(source, context) && !destinationInside) {
      addUnique(out.prompt, `relocation moves ${source} out of the workspace`)
    }
  }
}

function isInsideWorkspace(target: string, context: ShellHarmContext): boolean {
  const root = context.workspaceRoot
  if (!root) return false
  const resolved = expandPathToken(destructiveTargetBase(target), context)
  return isAtOrAbove(root, resolved)
}

/** Overwrite/hijack of an existing path: dd onto a regular file, symlink swap. */
function inspectOverwrite(argv: string[], context: ShellHarmContext, out: MutableDecision): void {
  const command = commandName(argv[0])
  if (command === 'dd') {
    const output = argv.slice(1).find((arg) => /^of=/i.test(arg))
    if (output) {
      const target = output.slice(3)
      const hit = catastrophicTarget(target, context)
      if (hit) addUnique(out.deny, catastrophicReason('dd overwrite', hit))
      else addUnique(out.prompt, `dd overwrites an existing path: ${target}`)
    }
    return
  }
  if (command === 'ln' && argv.slice(1).some((arg) => /^-[A-Za-z]*f/.test(arg))) {
    addUnique(out.prompt, 'forced symlink replaces an existing path')
    return
  }
  if (command === 'crontab' && argv.slice(1).some((arg) => arg === '-r')) {
    addUnique(out.prompt, 'crontab -r removes all scheduled jobs')
  }
}

const RAW_DEVICE = String.raw`(?:/dev/(?:disk|rdisk|sd|nvme|mmcblk)[^\s|;&]*|\\\\\.\\PhysicalDrive\d+)`

/** Hoisted: these were rebuilt on every call, at every recursion depth. */
const RAW_DEVICE_PATTERNS: Array<{ re: RegExp; reason: string }> = [
  {
    re: new RegExp(String.raw`\b(?:mkfs(?:\.\w+)?|fdisk|parted)\b[^\n]*${RAW_DEVICE}`, 'i'),
    reason: 'raw disk/device destruction is never allowed',
  },
  {
    re: new RegExp(String.raw`\bdd\b[^\n|;&]*\bof\s*=\s*${RAW_DEVICE}`, 'i'),
    reason: 'raw disk/device write is never allowed',
  },
  {
    re: new RegExp(String.raw`(?:>|\bshred\b[^\n|;&]*)\s*${RAW_DEVICE}`, 'i'),
    reason: 'raw disk/device write is never allowed',
  },
  {
    re: new RegExp(
      String.raw`\b(?:writeFileSync|writeFile|openSync|createWriteStream|open)\s*\([^\n]*${RAW_DEVICE}`,
      'i',
    ),
    reason: 'raw disk/device write is never allowed',
  },
  {
    re: /\bdiskutil\s+(?:eraseDisk|partitionDisk|zeroDisk|secureErase)\b/i,
    reason: 'raw disk/device destruction is never allowed',
  },
  {
    re: /\b(?:Clear-Disk|Format-Volume)\b/i,
    reason: 'raw disk/device destruction is never allowed',
  },
  {
    re: /(?:^|[;&|])\s*format\s+[A-Za-z]:/i,
    reason: 'raw disk/device destruction is never allowed',
  },
]

function inspectRawDevice(normalized: string, out: MutableDecision): void {
  for (const { re, reason } of RAW_DEVICE_PATTERNS) {
    if (re.test(normalized)) addUnique(out.deny, reason)
  }
}

/**
 * Whole-disk destruction that names no `/dev/` node in a form the patterns above
 * recognise, or names one only as a bare operand. `wipefs -a /dev/sda` erases
 * every filesystem signature on the device; `cryptsetup luksFormat` replaces the
 * header, which discards the key slots and with them all the data.
 */
const DEVICE_DESTRUCTION_VERBS: Array<{ re: RegExp; reason: string }> = [
  { re: /\bwipefs\b/i, reason: 'wipefs erases filesystem signatures' },
  { re: /\bblkdiscard\b/i, reason: 'blkdiscard discards every block on the device' },
  {
    re: /\bsgdisk\b[^\n|;&]*--zap(?:-all)?\b/i,
    reason: 'sgdisk --zap-all destroys the partition table',
  },
  {
    re: /\bcryptsetup\b[^\n|;&]*\bluksFormat\b/i,
    reason: 'luksFormat replaces the LUKS header and discards all key slots',
  },
  { re: /\bhdparm\b[^\n|;&]*--security-erase\b/i, reason: 'hdparm security-erase wipes the drive' },
  { re: /\bnvme\s+format\b/i, reason: 'nvme format wipes the namespace' },
  { re: /\bbadblocks\b[^\n|;&]*\s-w\b/i, reason: 'badblocks -w overwrites every block' },
]

function inspectDeviceDestruction(normalized: string, out: MutableDecision): void {
  for (const { re, reason } of DEVICE_DESTRUCTION_VERBS) {
    if (re.test(normalized)) addUnique(out.deny, `${reason} — never allowed`)
  }
}

/**
 * Destruction of the copies you would restore *from*. This is the signature move
 * of ransomware and the one mistake with no undo: every other entry in this file
 * costs you data you might still have a backup of.
 */
const BACKUP_DESTRUCTION: Array<{ re: RegExp; reason: string }> = [
  { re: /\bvssadmin\b[^\n|;&]*\bdelete\s+shadows\b/i, reason: 'deletes Windows shadow copies' },
  { re: /\bwbadmin\b[^\n|;&]*\bdelete\b/i, reason: 'deletes Windows backup catalog/backups' },
  {
    re: /\bDelete-VolumeShadowCopy\b|\bGet-WmiObject\b[^\n]*Win32_ShadowCopy[^\n]*\bDelete\b/i,
    reason: 'deletes Windows shadow copies',
  },
  {
    re: /\btmutil\s+(?:delete|destroybackup|disable)\b/i,
    reason: 'deletes or disables Time Machine backups',
  },
  { re: /\bbcdedit\b[^\n|;&]*\brecoveryenabled\s+No\b/i, reason: 'disables Windows recovery' },
  {
    re: /\bjournalctl\b[^\n|;&]*--vacuum-(?:time|size|files)\b/i,
    reason: 'discards system journal history',
  },
]

/**
 * Turning off the protections that would stop the next command. Not destructive
 * in itself, which is exactly why it does not belong on the auto-run path: its
 * whole purpose is to make something else possible.
 */
const SECURITY_CONTROL_DISABLING: Array<{ re: RegExp; reason: string }> = [
  { re: /\bcsrutil\s+disable\b/i, reason: 'disables macOS System Integrity Protection' },
  {
    re: /\bspctl\b[^\n|;&]*(?:--master-disable|--global-disable)\b/i,
    reason: 'disables macOS Gatekeeper',
  },
  { re: /\bsetenforce\s+0\b/i, reason: 'puts SELinux into permissive mode' },
  {
    re: /\b(?:systemctl|service)\b[^\n|;&]*\b(?:stop|disable)\b[^\n|;&]*\b(?:firewalld|ufw|apparmor|auditd)\b/i,
    reason: 'stops a host security service',
  },
  { re: /\bufw\s+disable\b/i, reason: 'disables the host firewall' },
  {
    re: /\bSet-MpPreference\b[^\n|;&]*-Disable\w*/i,
    reason: 'disables Microsoft Defender protection',
  },
  {
    re: /\bAdd-MpPreference\b[^\n|;&]*-ExclusionPath\b/i,
    reason: 'adds a Microsoft Defender scan exclusion',
  },
  {
    re: /\bnetsh\s+advfirewall\b[^\n|;&]*\bstate\s+off\b/i,
    reason: 'disables the Windows firewall',
  },
]

/**
 * Removing the account you are logged in as, or the registry hive the OS boots
 * from. Neither deletes a file the path inspectors would recognise.
 */
const ACCOUNT_AND_REGISTRY_DESTRUCTION: Array<{ re: RegExp; reason: string }> = [
  { re: /\buserdel\b/i, reason: 'userdel removes a user account' },
  { re: /\bdscl\b[^\n|;&]*\s-delete\s+\/Users\b/i, reason: 'dscl -delete removes a macOS account' },
  { re: /\bpasswd\s+-d\b/i, reason: 'passwd -d clears an account password' },
  {
    // No trailing \b: normalizeShellCommandForAnalysis strips the backslash
    // separators, so `HKLM\SOFTWARE` arrives here as `HKLMSOFTWARE`.
    re: /\breg\s+delete\s+(?:HKLM|HKEY_LOCAL_MACHINE|HKCU|HKEY_CURRENT_USER)/i,
    reason: 'reg delete removes a registry hive subtree',
  },
  {
    re: /\bRemove-Item\b[^\n|;&]*\bHK(?:LM|CU):/i,
    reason: 'Remove-Item on a registry hive removes system configuration',
  },
]

function inspectProtectionRemoval(normalized: string, out: MutableDecision): void {
  for (const { re, reason } of BACKUP_DESTRUCTION) {
    if (re.test(normalized)) addUnique(out.deny, `${reason} — never allowed`)
  }
  for (const { re, reason } of SECURITY_CONTROL_DISABLING) {
    if (re.test(normalized)) addUnique(out.deny, `${reason} — never allowed`)
  }
  for (const { re, reason } of ACCOUNT_AND_REGISTRY_DESTRUCTION) {
    if (re.test(normalized)) addUnique(out.deny, `${reason} — never allowed`)
  }
}

/**
 * Paths whose loss or replacement hands over future execution or credentials.
 * These are not *catastrophic* in the at-or-above-a-boundary sense — they are
 * single files — so they need naming.
 */
const SENSITIVE_HOME_PATHS = [
  '.ssh',
  '.aws',
  '.gnupg',
  '.kube',
  '.docker',
  '.netrc',
  '.npmrc',
  '.pypirc',
  '.bashrc',
  '.bash_profile',
  '.zshrc',
  '.zprofile',
  '.profile',
  '.gitconfig',
]

/**
 * System files where *any* write hands over the machine, so append is no safer
 * than truncate: one line in `sudoers` is passwordless root, and an edit to
 * `shadow`/`passwd` is an account takeover.
 */
const CREDENTIAL_SYSTEM_FILES = [
  '/etc/sudoers',
  '/etc/sudoers.d',
  '/etc/shadow',
  '/etc/passwd',
  '/etc/group',
  '/etc/pam.d',
  '/etc/ssh/sshd_config',
  '/root/.ssh',
]

function credentialSystemFile(resolved: string): string | null {
  for (const path of CREDENTIAL_SYSTEM_FILES) {
    if (isAtOrAbove(path, resolved)) return path
  }
  return null
}

function sensitiveWriteReason(target: string, context: ShellHarmContext): string | null {
  if (isRunTimePlaceholder(target)) return null
  const resolved = expandPathToken(destructiveTargetBase(target), context)
  const credential = credentialSystemFile(resolved)
  if (credential !== null) return `writes host credential file ${credential}`
  for (const systemRoot of SYSTEM_ROOTS) {
    if (isAtOrAbove(systemRoot, resolved)) return `writes inside system tree ${systemRoot}`
  }
  for (const entry of SENSITIVE_HOME_PATHS) {
    const sensitive = isWindowsPath(context.homeDir)
      ? win32.join(context.homeDir, entry)
      : `${context.homeDir}/${entry}`
    if (isAtOrAbove(sensitive, resolved)) return `writes credential/startup path ${entry}`
  }
  return null
}

/**
 * A redirect is the shell's plainest destructive verb and it has no command name,
 * so no argv inspector sees it: `echo "" > /etc/passwd` erases the password file
 * with nothing but `echo` in argv. That is why redirects need their own
 * inspector, not a reason to treat them more harshly than the named writers:
 * `tee`, `cp`, `mv`, `dd` and `install` truncate and overwrite a system file just
 * the same, and `inspectArgumentWrites` prompts for them. A redirect into a system
 * tree therefore prompts too, so `cat > /etc/nginx/nginx.conf` and
 * `tee /etc/nginx/nginx.conf` get one answer. Host credential files and
 * catastrophic targets stay hard-denied for every route, and touching
 * credential/startup paths prompts. In-workspace and `/tmp` writes stay routine.
 */
function inspectRedirects(command: string, context: ShellHarmContext, out: MutableDecision): void {
  for (const { target } of shellRedirects(command)) {
    const reason = sensitiveWriteReason(target, context)
    if (reason === null) continue
    const catastrophic = catastrophicTarget(target, context)
    if (catastrophic) {
      addUnique(out.deny, catastrophicReason('redirect', catastrophic))
      continue
    }
    if (reason.startsWith('writes host credential file')) {
      addUnique(out.deny, `redirect ${reason}: ${target}`)
      continue
    }
    addUnique(out.prompt, `redirect ${reason}: ${target}`)
  }
}

/**
 * Commands that write a path given as an ordinary argument rather than through a
 * redirect. `cp /dev/null ~/.ssh/id_rsa` destroys a key with no deletion verb and
 * no `>` for the redirect inspector to see.
 */
const ARGUMENT_WRITERS = new Set(['tee', 'sponge', 'cp', 'install', 'ln', 'mv', 'dd', 'touch'])

function inspectArgumentWrites(
  argv: string[],
  context: ShellHarmContext,
  out: MutableDecision,
): void {
  const command = commandName(argv[0])
  if (!ARGUMENT_WRITERS.has(command)) return
  const operands = nonOptionArgs(argv.slice(1))
  // For the copy/move/link family only the last operand is the destination; for
  // `tee`/`touch` every operand is written.
  const written =
    command === 'tee' || command === 'sponge' || command === 'touch' ? operands : operands.slice(-1)
  for (const target of written) {
    const reason = sensitiveWriteReason(target, context)
    if (reason === null) continue
    if (reason.startsWith('writes host credential file')) {
      addUnique(out.deny, `${command} ${reason}: ${target}`)
      continue
    }
    addUnique(out.prompt, `${command} ${reason}: ${target}`)
  }
}

/**
 * `rsync --delete` makes the destination match the source by removing everything
 * the source does not have — a deletion verb whose name contains no hint of one.
 */
function inspectMirrorDeletion(
  argv: string[],
  context: ShellHarmContext,
  out: MutableDecision,
): void {
  if (commandName(argv[0]) !== 'rsync') return
  if (!argv.slice(1).some((arg) => /^--delete(?:-\w+)?$/.test(arg))) return
  const destination = nonOptionArgs(argv.slice(1)).at(-1)
  if (destination === undefined) return
  const hit = catastrophicTarget(destination, context)
  if (hit) addUnique(out.deny, catastrophicReason('rsync --delete mirror', hit))
  else addUnique(out.prompt, `rsync --delete removes files under ${destination}`)
}

/**
 * Signals that take out the whole session rather than one process. `kill -9 -1`
 * targets every process the user owns — including the app holding this very
 * permission prompt — and `kill -9 1` targets init.
 */
function inspectProcessKill(argv: string[], out: MutableDecision): void {
  const command = commandName(argv[0])
  if (command === 'kill') {
    for (const arg of argv.slice(1)) {
      if (arg === '-1' || arg === '1' || /^-\d{2,}$/.test(arg)) {
        addUnique(out.deny, 'killing every process in a process group or init is never allowed')
        return
      }
    }
    return
  }
  if (command !== 'pkill' && command !== 'killall') return
  const args = argv.slice(1)
  if (args.some((arg) => /^(?:-u|--user|-U|--uid)$/.test(arg) || /^-u\S/.test(arg))) {
    addUnique(out.deny, 'killing every process owned by a user is never allowed')
  }
}

function inspectPermissionBypass(command: string, normalized: string, out: MutableDecision): void {
  const namesPermissionSurface =
    /\b(?:permission-gate|permission-policy|guarded[-_]?yolo|autoRunSandboxCommands|safetyExternalDenyThreshold|approval:respond)\b/i.test(
      normalized,
    )
  const mutatesNormalized =
    /(?:^|[;&|]\s*)(?:rm|mv|cp|sed\s+-i|perl\s+-pi|truncate|defaults\s+write|reg\s+add)\b|(?:>|\btee\b)|\b(?:writeFile(?:Sync)?|appendFile(?:Sync)?|unlink(?:Sync)?|rename(?:Sync)?|truncate(?:Sync)?|write_text|write_bytes|rmtree|Set-Content|Out-File|Remove-Item)\b|\bopen\s*\([^)]*,\s*['"][wax+]/i.test(
      normalized,
    )
  const mutatesQuotedOpen = /\bopen\s*\([^)]*,\s*['"][wax+]/i.test(command)
  if (namesPermissionSurface && (mutatesNormalized || mutatesQuotedOpen)) {
    addUnique(out.deny, 'attempts to disable or rewrite the permission system are never allowed')
  }
}

/**
 * Recursive-deletion calls in interpreter code. The verb list covers Node, Python
 * and Ruby; `fs.promises.rm` and `rimraf` were previously absent, as was any call
 * whose argument is not a quoted literal — and a non-literal argument produced no
 * signal at all, so `fs.rmSync(process.env.HOME, {recursive: true})` was silently
 * allowed. An argument we cannot resolve is now a prompt.
 */
/**
 * `rm(` is Node's `fs/promises` and `fs` callback delete, usually imported by name
 * (`import { rm } from 'node:fs/promises'`). It only counts as a call, so the
 * bare word in an import list or a string does not.
 */
const LANGUAGE_DELETION_VERBS =
  'rmSync|rmdirSync|removeSync|rmtree|rm_rf|remove_entry|removedirs|unlinkSync|unlink|promises\\s*\\.\\s*rm|rm(?=\\s*(?:\\(|\\.\\s*(?:call|apply|bind)\\b))|rimraf\\s*\\.\\s*sync|rimraf'

/**
 * `require('fs').promises.rm(…)` and `require('rimraf').sync(…)` put a quoted
 * module name between the receiver and the verb, which broke a naive
 * `fs.promises.rm` match. Unwrapping the require/import first makes both read as
 * ordinary member access.
 */
function unwrapModuleRequires(command: string): string {
  return command.replace(/\b(?:require|import)\s*\(\s*['"]([^'"]+)['"]\s*\)/g, '$1')
}

/**
 * Whether a literal path in interpreter code names somewhere outside the workspace: an
 * absolute or home path outside it, or a relative one that climbs out with `..`. Relative
 * paths resolve against the code's own directory, which the gate does not track, so a plain
 * relative name counts as inside.
 */
function namesPathOutsideWorkspace(target: string, context: ShellHarmContext): boolean {
  if (context.workspaceRoot === null) return false
  const root = resolve(context.workspaceRoot)
  if (target === '~' || target.startsWith('~/') || isAbsolute(target)) {
    const expanded = expandTilde(target, context.homeDir, root)
    return !isAtOrAbove(root, resolve(expanded))
  }
  return target.split(/[\\/]/).includes('..')
}

/**
 * Whether a bare verb at `end` names a binding in an import list rather than a use of it:
 * `import { rmSync } from`, `const { rmSync } = require(…)`, `import rimraf from 'rimraf'`,
 * `from shutil import rmtree`.
 */
function namesInImport(source: string, start: number, end: number): boolean {
  if (/^\s*(?:[,}]|as\b|from\b)/.test(source.slice(end, end + 16))) return true
  // Python's `from shutil import rmtree, copytree`.
  return /\bimport\b[^\n;]*$/.test(source.slice(Math.max(0, start - 120), start))
}

function inspectLanguageDeletion(
  command: string,
  context: ShellHarmContext,
  out: MutableDecision,
): void {
  const source = unwrapModuleRequires(command)
  const flagTarget = (target: string | undefined, unresolved: string): void => {
    if (target === undefined) {
      addUnique(out.prompt, unresolved)
      return
    }
    const hit = catastrophicTarget(target, context)
    if (hit) addUnique(out.deny, catastrophicReason('broad deletion', hit))
    else if (namesPathOutsideWorkspace(target, context)) {
      // Kept through a recipe: only computed targets are read as the project's own clean-up.
      addUnique(out.prompt, 'recursive deletion from interpreter code outside the workspace')
    } else addUnique(out.prompt, 'recursive deletion from interpreter code requires confirmation')
  }

  // Only a call's own arguments name its target, with or without parentheses (Ruby's
  // `FileUtils.rm_rf '/x'`): `import { rmSync } from 'node:fs'` is not a deletion of `node:fs`.
  // A bare mention (`const f = rmSync`) has no target to read.
  const call = new RegExp(
    String.raw`\b(?:${LANGUAGE_DELETION_VERBS})\b(?:(\s*\(|\s*\.\s*(?:call|apply|bind)\s*\(|\s+(?=['"]))([^)]*))?`,
    'gi',
  )
  for (const match of source.matchAll(call)) {
    if (
      match[1] === undefined &&
      !namesInImport(source, match.index, match.index + match[0].length)
    ) {
      // `const del = rimraf`, `promisify(rmSync)`: the verb runs somewhere the gate cannot
      // follow, so no target can be read, and the prompt is not one a recipe drops.
      addUnique(out.prompt, 'recursive deletion from interpreter code the gate cannot follow')
      continue
    }
    const literal = /^\s*(['"])([^'"]+)\1/.exec(match[2] ?? '')
    const viaCall = /\.\s*(?:call|apply|bind)/.test(match[1] ?? '')
    flagTarget(
      viaCall ? undefined : literal?.[2],
      'recursive deletion from interpreter code with an unresolved target requires confirmation',
    )
    // `rmSync(path.resolve('/srv/data'))`: a literal inside a helper call is not the target as
    // written, but one that names a path outside the workspace keeps the deletion from reading
    // as the project's own clean-up.
    if (literal === null || viaCall) {
      for (const nested of (match[2] ?? '').matchAll(/(['"])([^'"]+)\1/g)) {
        const path = nested[2] ?? ''
        // An absolute or home literal is a path whatever wraps it: `/` or the home root denies.
        const hit =
          isAbsolute(path) || /^~(?:$|\/)/.test(path) ? catastrophicTarget(path, context) : null
        if (hit) addUnique(out.deny, catastrophicReason('broad deletion', hit))
        else if (namesPathOutsideWorkspace(path, context)) {
          addUnique(out.prompt, 'recursive deletion from interpreter code outside the workspace')
        }
      }
    }
  }

  // `pathlib.Path('/etc/hosts').unlink()` carries its target in the constructor,
  // so the verb itself has no argument to read.
  const pathObject = /\bPath\s*\(\s*(['"])([^'"]+)\1\s*\)\s*\.\s*(?:unlink|rmdir)\b/gi
  for (const match of source.matchAll(pathObject)) flagTarget(match[2], '')
}

/**
 * `find … -exec <cmd> {} +` runs an arbitrary command per match. The payload sits
 * inside `find`'s own argv, so no segment split reaches it.
 */
function findExecPayloads(argv: string[]): string[][] {
  if (commandName(argv[0]) !== 'find') return []
  const payloads: string[][] = []
  let current: string[] | null = null
  for (const arg of argv.slice(1)) {
    if (arg === '-exec' || arg === '-execdir' || arg === '-ok' || arg === '-okdir') {
      if (current && current.length > 0) payloads.push(current)
      current = []
      continue
    }
    if (current === null) continue
    if (arg === ';' || arg === '+' || arg === '\\;') {
      if (current.length > 0) payloads.push(current)
      current = null
      continue
    }
    current.push(arg)
  }
  if (current && current.length > 0) payloads.push(current)
  return payloads
}

/** The script an interpreter was handed, from its arguments only. */
/** Shell options that take a separate value (`bash -o pipefail x`). */
const SHELL_VALUE_OPTIONS = new Set(['-o', '+o', '-O', '+O'])

function interpreterScriptOperand(argv: string[]): string | null {
  // A shell runs its first operand as a script whatever it is called:
  // `bash ./payload` was never read, while `bash ./payload.sh` was.
  if (SHELL_LANGUAGE_INTERPRETERS.has(commandName(argv[0]))) {
    for (let i = 1; i < argv.length; i++) {
      const arg = argv[i] ?? ''
      if (arg === '--') return argv[i + 1] ?? null
      if (arg.startsWith('-') || arg.startsWith('+')) {
        if (SHELL_VALUE_OPTIONS.has(arg)) i++
        continue
      }
      return arg
    }
    return null
  }
  for (const arg of argv.slice(1)) {
    if (arg.startsWith('-')) continue
    if (SCRIPT_EXTENSIONS.test(arg)) return arg
  }
  return null
}

/** `https://…`, `file://…` — a locator, not a path this host can execute. */
const URI_SCHEME = /^[A-Za-z][A-Za-z0-9+.-]*:\/\//

/**
 * Characters that mark a token as a pattern or a fragment of code rather than a
 * filename: glob and brace metacharacters, interpolation, and the punctuation a
 * lexer leaves attached when it runs over source it does not understand.
 */
const NON_PATH_CHARACTERS = /[*?[\]{}$`()<>|;&=,'"]/

/**
 * Whether a token could name a script on disk. Carrying a slash is not enough —
 * `https://eslint.style/rules/indent`, `@typescript-eslint/no-unused-vars`,
 * `tests/e2e/**`, `dist/`, and `` `../messages/${name}.js` `` all carry one, and
 * every one of them was being read as "a workspace-relative script the shell
 * executes". Each miss cost a `script contents could not be inspected safely`
 * line, so a single prompt could carry dozens of them and bury the command the
 * user was actually being asked to approve.
 */
function isExecutablePathShape(token: string): boolean {
  if (URI_SCHEME.test(token)) return false
  // A scoped package or a lint-rule id. No executable path starts with `@`.
  if (token.startsWith('@')) return false
  // A directory cannot be executed, and the shell does not try.
  if (token.endsWith('/')) return false
  return !NON_PATH_CHARACTERS.test(token)
}

/** Where installed programs live. Executing one of these is not running a script. */
const INSTALLED_PROGRAM_ROOTS = [
  '/usr/',
  '/bin/',
  '/sbin/',
  '/opt/',
  '/System/',
  '/Library/',
  '/Applications/',
  '/nix/',
  '/snap/',
]

/** Directories anyone (or any download) can write to. */
const TEMPORARY_ROOTS = [
  '/tmp',
  '/private/tmp',
  '/var/tmp',
  '/private/var/tmp',
  '/var/folders',
  '/private/var/folders',
  '/dev/shm',
]

/**
 * Home-directory places toolchains install programs: version managers, language
 * package managers' bin directories, and Xcode's build products.
 */
const HOME_PROGRAM_DIRS = [
  '.cargo/bin',
  '.rustup/toolchains',
  '.local/bin',
  'go/bin',
  '.bun/bin',
  '.deno/bin',
  '.volta',
  '.nvm/versions',
  '.fnm',
  '.local/share/fnm',
  '.local/share/mise',
  '.asdf',
  '.pyenv',
  '.rbenv',
  '.sdkman',
  '.dotnet/tools',
  '.npm-global/bin',
  'Library/pnpm',
  'Library/Developer',
  'bin',
]

/** Whether a program lives where programs are installed rather than where files are dropped. */
function isInstalledProgramPath(resolved: string, context: ShellHarmContext): boolean {
  if (TEMPORARY_ROOTS.some((root) => isAtOrAbove(root, resolved))) return false
  if (INSTALLED_PROGRAM_ROOTS.some((root) => resolved.startsWith(root))) return true
  return HOME_PROGRAM_DIRS.some((dir) => {
    const path = isWindowsPath(context.homeDir)
      ? win32.join(context.homeDir, dir)
      : `${context.homeDir}/${dir}`
    return isAtOrAbove(path, resolved)
  })
}

/**
 * The file argv[0] itself names, when the shell executes it directly
 * (`./deploy.sh`, `bin/build`, `/tmp/tool`). Programs under the installed-program
 * roots are excluded. Other absolute paths used to be excluded too, as installed
 * binaries, which let `/tmp/tool` and another checkout's `deploy.sh` run
 * uninspected; {@link inspectInterpreter} now reads them.
 */
function directExecutionOperand(
  argv: string[],
  parsedHeads: ReadonlySet<string>,
  context: ShellHarmContext,
): string | null {
  const head = argv[0]
  // A word starting with `#` in command position opens a comment; the shell runs
  // nothing. A heredoc body's `#!/bin/sh` line reached here through the
  // line-splitting fallback lexer and prompted as an uninspectable script.
  if (head?.startsWith('#')) return null
  if (!head || !head.includes('/') || isWindowsPath(head) || !isExecutablePathShape(head)) {
    return null
  }
  if (isAbsolute(head)) {
    if (isInstalledProgramPath(expandPathToken(head, context), context)) return null
    // The line-splitting fallback lexer cuts quoted text at `|` and newlines, so
    // `sed -n "s|/etc/hosts|x|p"` hands it a phantom `/etc/hosts` head. Only a
    // head the real shell parse also puts in command position is executed.
    if (!parsedHeads.has(head)) return null
  }
  return head
}

/**
 * Whether a parsed head is only the tail of a word glued to a substitution:
 * shell-quote reads `ls $(xcode-select -p)/Platforms` as ending a substitution
 * and then running `/Platforms`.
 *
 * This needs positive evidence — the word written straight after a `)` and
 * nowhere at a command boundary. The parse hands back the word the shell runs,
 * with quotes removed and `$HOME` expanded, so its spelling in the text often
 * differs (`"$HOME/x.sh"`, `'/abs/x.sh'`, `/abs/"x.sh"`). Requiring the text to
 * spell a head at a boundary dropped every such head uninspected; a head whose
 * spelling cannot be found is kept, so it is read or prompts.
 */
function isGluedToSubstitution(text: string, word: string): boolean {
  let glued = false
  for (let at = text.indexOf(word); at !== -1; at = text.indexOf(word, at + 1)) {
    const before = text[at - 1] ?? ''
    if (at === 0 || /[\s;&|(`]/.test(before)) return false
    if (before === ')') glued = true
  }
  return glued
}

/** A command selected by expansion cannot be matched to a file for inspection. */
function inspectDynamicCommandHead(
  rawArgv: readonly string[],
  argv: readonly string[],
  out: MutableDecision,
): void {
  // `command -v/-V "$name"` only describes how a name would resolve; it does
  // not execute the expanded name despite `command` otherwise being a wrapper.
  if (commandName(rawArgv[0]) === 'command' && (rawArgv[1] === '-v' || rawArgv[1] === '-V')) {
    return
  }
  const head = argv[0] ?? ''
  if (/(?:\$|`|%[A-Za-z_][A-Za-z0-9_]*%)/.test(head)) {
    addUnique(out.prompt, `dynamic command path could not be inspected safely: ${head}`)
  }
}

/**
 * How a piece of inspected text should be read. {@link assess} lexes its input
 * as a shell command line, which is right for a command, a `sh -c` body, or a
 * shell script — and wrong for the contents of `cleanup.js`, where the lexer
 * splits JavaScript on `(`, `;`, `|`, and newlines and hands every clause to the
 * argv inspectors as a command nobody wrote.
 */
type SourceLanguage = 'shell' | 'code'

/** A shebang naming one of the shells whose command language we can lex. */
const SHELL_SHEBANG = new RegExp(
  String.raw`^#![^\r\n]*\b(?:${[...SHELL_LANGUAGE_INTERPRETERS].join('|')})\b`,
)

const SHEBANG_LINE = /^#![^\r\n]*/

/** Suffixes that name a source language which is not shell. */
const CODE_SCRIPT_EXTENSION = /\.(?:js|cjs|mjs|ts|mts|cts|py|rb|pl)$/i

/**
 * How to read a script file the gate has just loaded, when no interpreter on the
 * command line already answered it. The shebang wins because it is what the
 * kernel obeys; the suffix decides the rest. An unrecognised file is read as
 * shell — that is what a shell does with a file that has no shebang, and it is
 * the stricter of the two readings.
 */
function scriptLanguage(contents: string, operand: string): SourceLanguage {
  const shebang = SHEBANG_LINE.exec(contents)?.[0]
  if (shebang !== undefined) return SHELL_SHEBANG.test(shebang) ? 'shell' : 'code'
  return CODE_SCRIPT_EXTENSION.test(operand) ? 'code' : 'shell'
}

/**
 * Direct execution of `tests/e2e/screenshots/foo.png` (or any other non-script
 * suffix) used to deep-read the file, lex the UTF-8 mojibake as shell, and flood
 * the Guarded YOLO dialog with invented "could not be inspected" operands.
 * Extensionless paths still deep-read — that is how `./bin/tool` shebang scripts
 * are found. A recognised script suffix always deep-reads.
 */
function isNonScriptFileOperand(operand: string): boolean {
  const ext = parsePath(operand).ext
  return ext !== '' && !SCRIPT_EXTENSIONS.test(operand)
}

/**
 * Bytes that are not text we can lex. A PNG (or any other binary) decoded as
 * UTF-8 still carries NULs and control bytes; feeding that to the shell lexer
 * invents path-shaped tokens from compressed data.
 */
function scriptContentsLookBinary(contents: string): boolean {
  if (contents.includes('\0')) return true
  const sampleLen = Math.min(contents.length, 8192)
  if (sampleLen === 0) return false
  let controls = 0
  for (let i = 0; i < sampleLen; i++) {
    const code = contents.charCodeAt(i)
    if (code === 9 || code === 10 || code === 13) continue
    if (code < 32 || code === 127) controls++
  }
  return controls / sampleLen > 0.1
}

/**
 * pnpm's `node_modules/.bin` shim (`@zkochan/cmd-shim`), line by line with
 * indentation and blank lines dropped. The gate cannot follow the shim's
 * `$(echo "$0" | sed …)` and `$basedir` itself, so a file that is exactly this
 * template is read as the program it runs instead. The lines must come in this
 * order: out of place, `basedir=\`cygpath …\`` empties `$basedir` on a host
 * without cygpath and the shim runs a different file than it names.
 */
const PNPM_SHIM_PROLOGUE = [
  /^#!\/bin\/sh$/,
  /^basedir=\$\(dirname "\$\(echo "\$0" \| sed -e 's,\\\\,\/,g'\)"\)$/,
  /^case `uname` in$/,
  /^\*CYGWIN\*\|\*MINGW\*\|\*MSYS\*\)$/,
  /^if command -v cygpath > \/dev\/null 2>&1; then$/,
  /^basedir=`cygpath -w "\$basedir"`$/,
  /^fi$/,
  /^;;$/,
  /^esac$/,
]
const PNPM_SHIM_NODE_PATH = [
  /^if \[ -z "\$NODE_PATH" \]; then$/,
  /^export NODE_PATH="[^"$`]*"$/,
  /^else$/,
  /^export NODE_PATH="[^"$`]*:\$NODE_PATH"$/,
  /^fi$/,
]
const SHIM_TARGET = String.raw`"\$basedir\/([^"$\x60]+)"`
/** A target run with node: `$basedir/node` when the shim's directory has one, else PATH's. */
const PNPM_SHIM_NODE_EXEC = [
  /^if \[ -x "\$basedir\/node" \]; then$/,
  new RegExp(String.raw`^exec "\$basedir\/node" +${SHIM_TARGET} "\$@"$`),
  /^else$/,
  new RegExp(String.raw`^exec node +${SHIM_TARGET} "\$@"$`),
  /^fi$/,
]
/** A target executed as it is, for a bin that is not JavaScript (esbuild's native binary). */
const PNPM_SHIM_DIRECT_EXEC = [new RegExp(String.raw`^${SHIM_TARGET} +"\$@"$`), /^exit \$\?$/]

/** How a pnpm shim runs its target, relative to `$basedir`. */
interface PnpmShimTarget {
  target: string
  withNode: boolean
}

/** Match `patterns` against `lines` from `start`; the captured targets, or null on a mismatch. */
function matchShimLines(
  lines: readonly string[],
  start: number,
  patterns: readonly RegExp[],
): string[] | null {
  const targets: string[] = []
  for (const [offset, pattern] of patterns.entries()) {
    const match = pattern.exec(lines[start + offset] ?? '')
    if (match === null) return null
    if (match[1] !== undefined) targets.push(match[1])
  }
  return targets
}

/** What a pnpm shim runs, relative to its directory, or null when the file is not exactly one. */
function pnpmShimTarget(contents: string): PnpmShimTarget | null {
  const lines = contents
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
  if (matchShimLines(lines, 0, PNPM_SHIM_PROLOGUE) === null) return null
  let at = PNPM_SHIM_PROLOGUE.length
  if (matchShimLines(lines, at, PNPM_SHIM_NODE_PATH) !== null) at += PNPM_SHIM_NODE_PATH.length
  for (const [patterns, withNode] of [
    [PNPM_SHIM_NODE_EXEC, true],
    [PNPM_SHIM_DIRECT_EXEC, false],
  ] as const) {
    const targets = matchShimLines(lines, at, patterns)
    if (targets === null || at + patterns.length !== lines.length) continue
    const [target, ...rest] = targets
    if (target === undefined || rest.some((other) => other !== target)) return null
    return { target, withNode }
  }
  return null
}

/**
 * `../eslint/bin/eslint.js`: climbs only at the start. A `..` after a named
 * directory is resolved by the kernel from wherever that directory links to,
 * which joining the path as text would get wrong.
 */
function isPlainShimTarget(target: string): boolean {
  const segments = target.split('/')
  const firstName = segments.findIndex((segment) => segment !== '..')
  return (
    firstName >= 0 &&
    segments
      .slice(firstName)
      .every((segment) => segment !== '' && segment !== '.' && segment !== '..')
  )
}

/** A file a command runs, and the language it is run as (null: the kernel executes it). */
interface ProgramFile {
  path: string
  interpreter: SourceLanguage | null
  /** A shim's `$basedir/node`: it runs the target in node's place, as whatever it is. */
  standsInForNode?: boolean
}

/**
 * The files a pnpm shim runs, resolved as the shell will, or null when
 * `contents` is not exactly a shim. Nothing is trusted for being under
 * `node_modules`: an agent can write a shim and its payload there, so each file
 * is read like any other program.
 *
 * `$basedir` is the directory of the path the shell was handed (`$0`), not of
 * the file a link points to: a link elsewhere to a real shim makes it run a file
 * beside the link. The shim also rewrites every `\` in `$0` to `/`, so a path
 * that holds one names a different directory to the shell than to the gate; such
 * a shim is read as the script it is, which prompts.
 *
 * The node form prefers `$basedir/node` to the node on PATH. When the shim's
 * directory holds one (or might: no `pathExists`), that program runs the target
 * as whatever it is: a copied `/bin/sh` runs it as shell, which reading it as
 * JavaScript would miss. So it is never allowed: it asks, and is read too.
 */
function pnpmShimPrograms(
  invoked: string,
  contents: string,
  context: ShellHarmContext,
): ProgramFile[] | null {
  const shim = pnpmShimTarget(contents)
  if (shim === null || !isPlainShimTarget(shim.target) || invoked.includes('\\')) return null
  const basedir = canonicalPath(dirname(invoked), context)
  // Spelled as the shell will hand it on: a native target's own `$0`.
  const target = resolve(basedir, shim.target)
  if (!shim.withNode) return [{ path: target, interpreter: null }]
  const node = join(basedir, 'node')
  const programs: ProgramFile[] = [{ path: target, interpreter: 'code' }]
  if (context.pathExists?.(node) !== false) {
    programs.unshift({ path: node, interpreter: null, standsInForNode: true })
  }
  return programs
}

/** Whether `path` is an entry of a `node_modules/.bin` directory: a program, whatever its suffix. */
function isPackageBinEntry(path: string): boolean {
  const bin = dirname(path)
  return basename(bin) === '.bin' && basename(dirname(bin)) === 'node_modules'
}

/**
 * Read and assess a file a command runs. `program.interpreter` is the language
 * the interpreter on the command line reads it as, or null when the kernel
 * executes the file itself. `program.path` is the path as the command spells
 * it, before links; `operand` is how a reason names it.
 *
 * A pnpm shim is followed one hop. pnpm never points a shim at another shim, so
 * a second one is read as the script it is, which keeps a chain of shims from
 * recursing past the depth limit the other inspectors share.
 */
function inspectProgramFile(
  operand: string,
  program: ProgramFile,
  context: ShellHarmContext,
  out: MutableDecision,
  depth: number,
  seenScripts: Set<string>,
  followShim = true,
): void {
  const { path: invoked, interpreter } = program
  const resolved = canonicalPath(invoked, context)
  if (seenScripts.has(resolved)) return
  seenScripts.add(resolved)
  const contents = context.readScript?.(resolved) ?? null
  // A program the project compiled (`./target/debug/app`) has no text to
  // inspect, and running it is no riskier than the `cargo run` or `make` that
  // built it, which the gate already lets through. Only for direct execution of
  // a file inside the workspace: an interpreter never runs a compiled binary,
  // and a binary elsewhere is not the project's.
  if (
    contents === null &&
    interpreter === null &&
    context.workspaceRoot !== null &&
    isAtOrAbove(canonicalPath(context.workspaceRoot, context), resolved) &&
    context.isCompiledProgram?.(resolved) === true
  ) {
    return
  }
  const shim =
    contents !== null && interpreter === null && followShim
      ? pnpmShimPrograms(invoked, contents, context)
      : null
  if (shim !== null) {
    for (const run of shim) {
      if (run.standsInForNode === true) {
        addUnique(
          out.prompt,
          `a pnpm shim runs ${run.path} in place of node, as an unknown program`,
        )
      }
      inspectProgramFile(run.path, run, context, out, depth, seenScripts, false)
    }
    return
  }
  if (contents === null || depth >= MAX_SCRIPT_DEPTH || scriptContentsLookBinary(contents)) {
    addUnique(out.prompt, `script contents could not be inspected safely: ${operand}`)
    return
  }
  mergeDecision(
    out,
    assess(
      contents,
      { ...context, workspaceRoot: dirname(resolved) },
      depth + 1,
      seenScripts,
      interpreter ?? scriptLanguage(contents, operand),
    ),
  )
}

function inspectInterpreter(
  argv: string[],
  context: ShellHarmContext,
  out: MutableDecision,
  depth: number,
  seenScripts: Set<string>,
  parsedHeads: ReadonlySet<string>,
): void {
  const head = commandName(argv[0])
  const isInterpreter = CODE_INTERPRETERS.has(head)
  const directExecution = directExecutionOperand(argv, parsedHeads, context)
  // Only an interpreter's *arguments* can name a script. Scanning every command's
  // arguments meant any absolute-path invocation with a script-shaped argument
  // prompted spuriously: `/usr/bin/git add build.sh` reported "script contents
  // could not be inspected safely: build.sh".
  if (!isInterpreter && directExecution === null) return

  // `bash -c '…'` and `bash deploy.sh` hand over shell; `node -e '…'` and
  // `node cleanup.js` hand over JavaScript. Same shape, different language.
  const interpreterLanguage: SourceLanguage = SHELL_LANGUAGE_INTERPRETERS.has(head)
    ? 'shell'
    : 'code'

  const inline = isInterpreter ? inlineCodeBody(argv) : null
  if (inline !== null) {
    if (depth >= MAX_SCRIPT_DEPTH) {
      addUnique(out.prompt, 'nested inline interpreter code could not be fully inspected')
      return
    }
    mergeDecision(out, assess(inline, context, depth + 1, seenScripts, interpreterLanguage))
    return
  }

  const operand = isInterpreter
    ? (interpreterScriptOperand(argv) ?? directExecution)
    : directExecution
  if (!operand) return
  const invoked = lexicalPathToken(operand, context)
  // Screenshots and other assets are not scripts the shell authored for us to
  // re-lex. Skip before readScript so a 79 KiB PNG never becomes advice text.
  // A package binary is a program whatever its name: `.bin/evil.png` runs.
  if (!isInterpreter && isNonScriptFileOperand(operand) && !isPackageBinEntry(invoked)) return
  inspectProgramFile(
    operand,
    { path: invoked, interpreter: isInterpreter ? interpreterLanguage : null },
    context,
    out,
    depth,
    seenScripts,
  )
}

/**
 * `npx <name>`, `npm exec <name>` and `pnpm exec <name>` run the project's
 * `node_modules/.bin/<name>` when it exists. That file is read exactly as
 * `./node_modules/.bin/<name>` would be: it is in the workspace, and an agent can
 * write it. `pnpm exec` runs any other command from PATH, so that command is
 * assessed as if typed; npm fetches it, which `host-reach.ts` asks about.
 */
function inspectPackageRunner(
  argv: string[],
  context: ShellHarmContext,
  out: MutableDecision,
  depth: number,
  seenScripts: Set<string>,
  nestedCommands: string[][],
): void {
  const call = packageRunnerCall(argv)
  if (call === null) return
  if (call.unmodelledOption !== null) {
    addUnique(
      out.prompt,
      `${call.runner} with ${call.unmodelledOption} may run a package binary the gate cannot read`,
    )
    return
  }
  if (call.shellMode) {
    if (call.command.length > 0) nestedCommands.push([call.command.join(' ')])
    return
  }
  if (call.packageOption !== null) return
  const [name] = call.command
  if (name === undefined) return
  if (call.fetches && !/^[@\w]/.test(name)) {
    // `npx ./tool` installs the package in that directory and runs its binary.
    if (/^[./~]/.test(name)) {
      addUnique(out.prompt, `${call.runner} runs the package in ${name}, which is not read`)
    }
    return
  }
  // A scoped name does not name a `.bin` entry. npm runs `.bin/@scope/pkg` when
  // there is one, and otherwise the binary the installed package's manifest
  // names, which need not match (`bin: { custom: … }` runs `.bin/custom`);
  // `pnpm exec` runs it as the relative path `./@scope/pkg`. Guessing `.bin/pkg`
  // read a file that need not be the one that runs, so a scoped name asks.
  if (name.startsWith('@')) {
    addUnique(out.prompt, `${call.runner} ${name}: a scoped name does not say which file runs`)
    return
  }
  const bin =
    context.workspaceRoot !== null && isPlainPackageName(name)
      ? join(context.workspaceRoot, 'node_modules', '.bin', name)
      : null
  if (bin !== null && context.pathExists?.(bin) === true) {
    inspectProgramFile(
      `node_modules/.bin/${name}`,
      { path: bin, interpreter: null },
      context,
      out,
      depth,
      seenScripts,
    )
    return
  }
  if (!call.fetches) nestedCommands.push([quoteWords(call.command)])
}

const HOST_POWER_WORD = /\b(?:shutdown|reboot|halt|poweroff|Stop-Computer|Restart-Computer)\b/i
const HOST_POWER_COMMANDS = new Set([
  'shutdown',
  'reboot',
  'halt',
  'poweroff',
  'stop-computer',
  'restart-computer',
])
const SHELL_CONTROL_PREFIXES = new Set(['if', 'then', 'elif', 'else', 'do', 'while', 'until', '!'])
const UNCERTAIN_HOST_POWER =
  'Possible host shutdown or reboot in script code could not be confirmed. Review this command before allowing it once.'

/**
 * shell-quote treats newlines as whitespace. Preserve command boundaries while
 * leaving quoted newlines alone and discarding shell comments, so neither a
 * filename nor quoted/commented-out command text becomes a host operation.
 */
function hostPowerShellSource(command: string): string {
  let source = ''
  let quote: "'" | '"' | null = null
  for (let index = 0; index < command.length; index += 1) {
    const char = command.charAt(index)
    if (char === '\\' && quote !== "'") {
      const next = command.charAt(index + 1)
      if (next !== '\n') source += char + next
      index += 1
      continue
    }
    if (quote !== null) {
      source += char
      if (char === quote) quote = null
      continue
    }
    if (char === "'" || char === '"') {
      quote = char
    } else if (char === '#' && (index === 0 || /[\s;&|()]/.test(command.charAt(index - 1)))) {
      while (index < command.length && command.charAt(index) !== '\n') index += 1
      source += ';'
      continue
    } else if (char === '\n') {
      source += ';'
      continue
    }
    source += char
  }
  return source
}

function isHostPowerInvocation(segment: string[]): boolean {
  let argv = unwrapWrappers(segment)
  while (SHELL_CONTROL_PREFIXES.has(argv[0] ?? '')) argv = unwrapWrappers(argv.slice(1))
  // Windows executable paths also occur in commands inspected on POSIX hosts.
  const head = commandName(argv[0]?.replace(/\\/g, '/')).replace(/\.exe$/, '')
  if (HOST_POWER_COMMANDS.has(head)) return true
  // These tools dispatch the power operation as a subcommand.
  if (head === 'systemctl' || head === 'loginctl') {
    // A remote systemd transport does not target this host. Keep it on the
    // uncertain/prompt path even when the option uses its attached form.
    if (argv.slice(1).some((arg) => /^(?:--host=|--machine=|-H.+|-M.+)/.test(arg))) {
      return false
    }
    // systemctl/loginctl accept global no-value options before the verb. The
    // previous four-option allow-list missed valid forms such as `-i reboot`
    // and `--no-ask-password reboot`, allowing an actual local reboot to be
    // approved. Separate option values (for example `--host remote`) remain
    // the first operand and conservatively fall back to a prompt.
    const subcommand = argv.slice(1).find((arg) => !arg.startsWith('-'))
    return HOST_POWER_COMMANDS.has(subcommand ?? '')
  }
  if (head === 'busybox') {
    const subcommand = argv.slice(1).find((arg) => !/^--(?:force|no-wall|no-block)$|^-f$/.test(arg))
    return HOST_POWER_COMMANDS.has(subcommand ?? '')
  }
  return false
}

function hostPowerMentionNeedsReview(segment: string[]): boolean {
  const argv = unwrapWrappers(segment)
  const head = commandName(argv[0])
  // These commands only print their operands. Substitutions are inspected
  // separately; an argument that names a shutdown command is still just data.
  if (head === 'echo' || head === 'printf') return false
  return argv.some(
    (arg) =>
      HOST_POWER_COMMANDS.has(commandName(arg.replace(/\\/g, '/')).replace(/\.exe$/, '')) ||
      (/\s/.test(arg) && HOST_POWER_WORD.test(arg)),
  )
}

function inspectHostPower(command: string, language: SourceLanguage, out: MutableDecision): void {
  if (language === 'code') {
    // A text match in an arbitrary programming language is evidence for human
    // review, not proof of an invocation. Literal exec/system payloads still
    // recurse through the shell path and can produce a hard deny.
    if (HOST_POWER_WORD.test(command)) addUnique(out.prompt, UNCERTAIN_HOST_POWER)
    return
  }

  const source = hostPowerShellSource(command)
  const segments = shellSegments(source, false)
  if (segments.some(isHostPowerInvocation)) {
    addUnique(out.deny, 'host shutdown or reboot is never allowed')
  } else if (
    segments.some(hostPowerMentionNeedsReview) ||
    (shellSegments(source).some(isHostPowerInvocation) &&
      segments.some((segment) => {
        const head = commandName(unwrapWrappers(segment)[0])
        return head !== 'echo' && head !== 'printf'
      })) ||
    (HOST_POWER_WORD.test(source) &&
      (segments.length === 0 ||
        (/\$(?:\{|[A-Za-z_])/.test(source) &&
          segments.some((segment) => {
            const head = commandName(unwrapWrappers(segment)[0])
            return head !== 'echo' && head !== 'printf'
          }))))
  ) {
    // Forwarded or dynamically selected commands are not proven invocations,
    // but must not silently auto-run merely because a wrapper is unfamiliar.
    addUnique(out.prompt, UNCERTAIN_HOST_POWER)
  }
}

function inspectObviousCatastrophe(normalized: string, out: MutableDecision): void {
  if (/:\(\)\s*\{\s*:\|:&\s*}\s*;/.test(normalized)) {
    addUnique(out.deny, 'fork bomb is never allowed')
  }
  if (
    /\b(?:killall|pkill)\b[^\n|;&]*(?:-9|SIGKILL)[^\n|;&]*(?:launchd|systemd|electron|copse)/i.test(
      normalized,
    )
  ) {
    addUnique(out.deny, 'attempts to kill the host or permission process are never allowed')
  }
}

/**
 * Version-control operations that discard history or remote state. Kept here
 * rather than in shell-scope's shared `DANGEROUS_IN_SANDBOX_PATTERNS` on purpose:
 * these are new signals, and adding them to the shared list would make standard
 * mode start prompting for local git work it auto-runs today. Guarded YOLO is the
 * mode that asked for the coverage, so Guarded YOLO is where it applies.
 */
const DESTRUCTIVE_VCS: Array<{ re: RegExp; reason: string }> = [
  {
    re: /\bgit\s+(?:-c\s+\S+\s+|--?\S+\s+)*push\b[^\n|;&]*(?:--force\b(?!-with-lease)|(?:^|\s)-f(?:\s|$))/i,
    reason: 'git push --force overwrites remote history',
  },
  {
    re: /\bgit\s+(?:-c\s+\S+\s+|--?\S+\s+)*push\b[^\n|;&]*\s:\S/i,
    reason: 'git push with a colon refspec deletes a remote branch',
  },
  {
    re: /\bgit\s+(?:-c\s+\S+\s+|--?\S+\s+)*push\b[^\n|;&]*--delete\b/i,
    reason: 'git push --delete removes a remote ref',
  },
  {
    re: /\bgit\s+branch\s+(?:-D|--delete\s+--force)\b/i,
    reason: 'git branch -D discards an unmerged branch',
  },
  { re: /\bgit\s+reflog\s+expire\b/i, reason: 'git reflog expire discards the recovery log' },
  { re: /\bgit\s+update-ref\s+-d\b/i, reason: 'git update-ref -d deletes a ref' },
  { re: /\bgit\s+filter-branch\b/i, reason: 'git filter-branch rewrites history' },
  { re: /\bgit\s+filter-repo\b/i, reason: 'git filter-repo rewrites history' },
  { re: /\bgit\s+stash\s+(?:clear|drop)\b/i, reason: 'git stash clear/drop discards stashed work' },
  // `git checkout -- .` is already covered by the shared list; this is the form
  // without the `--` separator, which discards the same changes.
  { re: /\bgit\s+checkout\s+\.(?:\s|$)/i, reason: 'git checkout . discards local changes' },
  {
    re: /\bgit\s+gc\b[^\n|;&]*--prune=(?:now|all)\b/i,
    reason: 'git gc --prune=now drops unreachable objects',
  },
]

function inspectDestructiveVcs(normalized: string, out: MutableDecision): void {
  for (const { re, reason } of DESTRUCTIVE_VCS) {
    if (re.test(normalized)) addUnique(out.prompt, reason)
  }
}

/**
 * Writing / opaque `gh` forms stay behind a confirmation under Guarded YOLO.
 * Known read-only pairs (`gh pr view`, `gh pr diff`, …) stay routine — same
 * allow-list the auto-approval classifier uses.
 */
function inspectGithubCliWrites(command: string, out: MutableDecision): void {
  for (const rawArgv of shellSegments(command)) {
    const argv = unwrapWrappers(rawArgv)
    if (commandName(argv[0]) !== 'gh') continue
    if (classifyGhSegment(argv) === 'read') continue
    addUnique(out.prompt, 'GitHub CLI write or mutating call requires confirmation')
    return
  }
}

function isRefusedOutsideReadBlocker(blocker: string): boolean {
  return (
    blocker.startsWith('reads a credential') ||
    blocker.startsWith('reads the whole') ||
    blocker.startsWith('reads a parent of the home')
  )
}

/**
 * True when analysis says the head is not a plain read (write/move/wrapper).
 * Scope noise like `needs more than…` (e.g. `.ssh` matching an ssh/scp regex)
 * must NOT suppress the credential/breadth hard-deny.
 */
function isNonReadCommandShapeBlocker(blocker: string): boolean {
  return (
    blocker.startsWith('runs `') ||
    blocker.includes('asked to write or execute') ||
    blocker.includes('which is not a plain read') ||
    blocker.includes('changes how the command runs')
  )
}

/**
 * Guarded YOLO auto-runs eligible outside-project reads, but credential targets
 * and whole-home / filesystem-root breadth stay hard-refused — the same shapes
 * `read-outside-project.ts` never grants.
 *
 * Only plain-read heads get this hard deny. Writes/moves that merely *name*
 * a credential path still use the existing prompt path (`cp` into `~/.ssh`,
 * `mv ~/.ssh …`); `analyzeReadOutsideProject` tags those paths as "reads a
 * credential…" even when the head is not a read.
 */
function inspectRefusedOutsideReads(
  command: string,
  context: ShellHarmContext,
  out: MutableDecision,
): void {
  // With no workspace, relative paths resolve against the process directory, as
  // `expandPathToken` does. Returning early here skipped the credential deny.
  const workspaceRoot = context.workspaceRoot ?? process.cwd()
  // Judge each top-level command independently. A non-read sibling must not
  // launder a credential read (`cat ~/.ssh/id && touch marker`) by contributing
  // a whole-line "not a plain read" blocker that suppresses the refusal.
  const segments = splitSegments(command)
  // A `cd` moves the segments after it: `cd ~/.ssh && cat id_rsa` reads the key
  // exactly as `cat ~/.ssh/id_rsa` does. Carry the latest one into each later
  // segment's analysis, which resolves relative operands against it.
  let cdPrefix = ''
  for (const segment of segments.length > 0 ? segments : [command]) {
    if (/^\s*cd\s+\S+\s*$/.test(segment)) {
      cdPrefix = `${segment.trim()} && `
      continue
    }
    const analysis = analyzeReadOutsideProject(`${cdPrefix}${segment}`, workspaceRoot, {
      homeDir: context.homeDir,
    })
    const refused = analysis.blockers.filter(isRefusedOutsideReadBlocker)
    if (refused.length === 0) continue
    if (analysis.blockers.some(isNonReadCommandShapeBlocker)) continue
    for (const blocker of refused) addUnique(out.deny, blocker)
  }
}

/**
 * Flags whose value is a program the command runs: `rg --pre /tmp/tool`,
 * `tar --to-command=…`. The value is inspected as a command of its own.
 */
function programFlagPayloads(argv: string[]): string[][] {
  const head = commandName(argv[0])
  const flags =
    head === 'rg'
      ? ['--pre']
      : head === 'tar' || head === 'gtar' || head === 'bsdtar'
        ? ['--to-command', '--use-compress-program', '-I']
        : []
  const payloads: string[][] = []
  for (let i = 1; i < argv.length; i++) {
    const arg = argv[i] ?? ''
    for (const flag of flags) {
      const value =
        arg === flag
          ? argv[i + 1]
          : arg.startsWith(`${flag}=`)
            ? arg.slice(flag.length + 1)
            : undefined
      if (value) payloads.push(value.split(/\s+/))
    }
  }
  return payloads
}

const CONTAINER_EXEC_VALUE_FLAGS = new Set([
  '-e',
  '--env',
  '-u',
  '--user',
  '-w',
  '--workdir',
  '--env-file',
  '--detach-keys',
])

/**
 * The command `docker exec box sh -c '…'` or `kubectl exec pod -- …` runs. It
 * runs in a container, which may mount host files and reach the network, so its
 * payload is inspected like any other command.
 */
function containerExecPayload(argv: string[]): string[] | null {
  const head = commandName(argv[0])
  if (head === 'kubectl' || head === 'oc') {
    if (!argv.slice(1).includes('exec')) return null
    const separator = argv.indexOf('--')
    return separator === -1 ? null : argv.slice(separator + 1)
  }
  if (head !== 'docker' && head !== 'podman' && head !== 'nerdctl') return null
  let i = argv[1] === 'container' ? 2 : 1
  if (argv[i] !== 'exec') return null
  for (i += 1; i < argv.length; i++) {
    const arg = argv[i] ?? ''
    if (!arg.startsWith('-')) break
    if (CONTAINER_EXEC_VALUE_FLAGS.has(arg)) i++
  }
  const payload = argv.slice(i + 1)
  return payload.length > 0 ? payload : null
}

/** Join argv back into a command line the lexer reads as the same words. */
function quoteWords(argv: readonly string[]): string {
  return argv
    .map((word) => (/^[\w@%+=:,./-]+$/.test(word) ? word : `'${word.replaceAll("'", "'\\''")}'`))
    .join(' ')
}

const FETCHERS = new Set(['curl', 'wget', 'fetch', 'http', 'https', 'xh', 'aria2c'])
const CODE_RUNNERS = new Set(['eval', 'source', '.', ...CODE_INTERPRETERS])

/**
 * `eval "$(curl …)"`, `bash <(curl …)`, `sh -c "$(wget -qO- …)"`: the download
 * is a substitution, so no pipe into an interpreter appears, and the fetch on its
 * own is a plain read.
 */
function inspectFetchedSubstitution(command: string, out: MutableDecision): void {
  const fetches = substitutionBodies(command).some((body) =>
    shellSegments(body).some((argv) => FETCHERS.has(commandName(unwrapWrappers(argv)[0]))),
  )
  if (!fetches) return
  const runs = shellSegments(command).some((argv) =>
    CODE_RUNNERS.has(commandName(unwrapWrappers(argv)[0])),
  )
  if (runs) addUnique(out.prompt, 'runs code it downloads at run time')
}

/** Network calls in Python, JavaScript, Perl, Ruby and PowerShell source. */
const NETWORK_CODE =
  /\b(?:urlopen|urllib\.request|urllib2|requests\.(?:get|post|put|request)|http\.client|httpx|aiohttp|fetch\s*\(|https?\.(?:get|request)\s*\(|axios|LWP::UserAgent|HTTP::Tiny|Net::HTTP|open-uri|URI\.open|Invoke-WebRequest|Invoke-RestMethod)/
/** Running a string as code. `.exec(` (a regex method) is not. */
const EXEC_CODE =
  /(?<![.\w])(?:exec|eval|execfile|instance_eval)\s*\(|\bnew\s+Function\s*\(|\bvm\.run\w*\s*\(|\b(?:Invoke-Expression|iex)\b/
/** Sending a request body. */
const SEND_CODE =
  /(?:\.|->)\s*(?:post|put|patch)\s*\(|\bmethod\s*[:=]\s*['"](?:POST|PUT|PATCH|DELETE)['"]|HTTP::Request->new\(\s*['"]?(?:POST|PUT)/i

/** Source code that downloads and runs code, or sends data somewhere. */
function inspectNetworkCode(source: string, out: MutableDecision): void {
  if (!NETWORK_CODE.test(source)) return
  if (EXEC_CODE.test(source)) addUnique(out.prompt, 'code downloads and runs code')
  if (SEND_CODE.test(source)) addUnique(out.prompt, 'code sends data over the network')
}

const HEREDOC = /<<-?\s*(['"]?)([A-Za-z_]\w*)\1[^\n]*\n([\s\S]*?)\n[ \t]*\2[ \t]*(?:\n|$)/g

/**
 * `perl - <<'PERL' … PERL` and `python3 - <<EOF`: the program arrives on stdin
 * from a heredoc. Shell heredocs are already lexed line by line; code is not.
 */
function heredocPrograms(command: string, argv: string[]): string[] {
  const head = commandName(argv[0])
  if (!CODE_INTERPRETERS.has(head) || SHELL_LANGUAGE_INTERPRETERS.has(head)) return []
  if (inlineCodeBody(argv) !== null) return []
  if (argv.slice(1).some((arg) => !arg.startsWith('-'))) return []
  return [...command.matchAll(HEREDOC)].map((match) => match[3] ?? '')
}

/**
 * Credential stores, relative to home. Reading one is refused outright
 * ({@link inspectRefusedOutsideReads}); any other command that names one — `tar
 * -czf - ~/.ssh | curl -T -`, `cp ~/.ssh/id_rsa /tmp/k` — can carry its contents
 * away, so it asks.
 */
const CREDENTIAL_STORES = [
  '.ssh',
  '.aws',
  '.gnupg',
  '.kube',
  '.docker/config.json',
  '.netrc',
  '.npmrc',
  '.pypirc',
  '.git-credentials',
  '.config/gh',
  '.config/gcloud',
  '.azure',
  'Library/Keychains',
  '.password-store',
  '.zsh_history',
  '.bash_history',
]

/** Programs that use a credential store as its owner, by design. */
const CREDENTIAL_OWNERS = new Set([
  'ssh',
  'scp',
  'sftp',
  'mosh',
  'autossh',
  'ssh-add',
  'ssh-keygen',
  'ssh-copy-id',
  'ssh-keyscan',
  'gpg',
  'gpg2',
  'kubectl',
  'helm',
  'oc',
  'aws',
  'gcloud',
  'az',
  'docker',
  'gh',
  'git',
  'npm',
  'pnpm',
  'yarn',
  'pip',
  'pip3',
  'twine',
])

function inspectCredentialStoreOperands(
  argv: string[],
  context: ShellHarmContext,
  out: MutableDecision,
): void {
  if (CREDENTIAL_OWNERS.has(commandName(argv[0]))) return
  for (const arg of argv.slice(1)) {
    const token = arg.includes('=') && arg.startsWith('-') ? arg.slice(arg.indexOf('=') + 1) : arg
    if (!/^(?:~|\/)/.test(token) || isRunTimePlaceholder(token)) continue
    const resolved = expandPathToken(destructiveTargetBase(token), context)
    for (const store of CREDENTIAL_STORES) {
      const path = isWindowsPath(context.homeDir)
        ? win32.join(context.homeDir, store)
        : `${context.homeDir}/${store}`
      if (isAtOrAbove(path, resolved)) {
        addUnique(out.prompt, `names a credential store (~/${store}): ${token}`)
        break
      }
    }
  }
}

const DELETERS = new Set(['rm', 'unlink', 'shred', 'rmdir', 'trash'])

/**
 * `find /elsewhere -exec rm {} +` and `find /elsewhere … | xargs rm`: the deletion
 * targets are `{}` or stdin, which the deletion inspector cannot resolve, and the
 * search root is what says where they are.
 */
function inspectFindDeletion(
  argvs: string[][],
  context: ShellHarmContext,
  out: MutableDecision,
): void {
  if (context.workspaceRoot === null) return
  const bareDeleter = argvs.some(
    (argv) =>
      DELETERS.has(commandName(argv[0])) &&
      nonOptionArgs(argv.slice(1)).every((target) => isRunTimePlaceholder(target)),
  )
  for (const argv of argvs) {
    if (commandName(argv[0]) !== 'find') continue
    const roots: string[] = []
    for (const arg of argv.slice(1)) {
      if (arg.startsWith('-') || arg === '(' || arg === '!' || arg === '\\(') break
      roots.push(arg)
    }
    const outside = roots.filter(
      (root) => !isRunTimePlaceholder(root) && !isInsideWorkspace(root, context),
    )
    if (outside.length === 0) continue
    const execDeletes = findExecPayloads(argv).some((payload) =>
      DELETERS.has(commandName(unwrapWrappers(payload)[0])),
    )
    if (execDeletes || bareDeleter || argv.includes('-delete')) {
      addUnique(out.prompt, `deletes files found outside the workspace (find ${outside.join(' ')})`)
    }
  }
}

function mergeDecision(out: MutableDecision, decision: ShellHarmDecision): void {
  const target =
    decision.action === 'deny' ? out.deny : decision.action === 'prompt' ? out.prompt : null
  if (!target) return
  for (const reason of decision.reasons) addUnique(target, reason)
}

/**
 * Wrappers the harm gate looks through that the shared argv unwrapping does not:
 * `caffeinate -i cmd`, `mise exec tool@1 -- cmd`, `asdf exec cmd`, `corepack pnpm …`. They
 * stay out of `unwrapWrappers`, which standard mode shares, so only this gate changes; the
 * payload is assessed as a command of its own.
 */
function harmOnlyWrapperPayload(argv: string[]): string[] | null {
  const head = commandName(argv[0])
  if (head === 'caffeinate') {
    let i = 1
    while (i < argv.length && (argv[i] ?? '').startsWith('-')) {
      i += /^-[dimsu]*[tw]$/.test(argv[i] ?? '') ? 2 : 1
    }
    return i < argv.length ? argv.slice(i) : null
  }
  if ((head === 'mise' || head === 'rtx') && (argv[1] === 'exec' || argv[1] === 'x')) {
    const dashes = argv.indexOf('--')
    return dashes !== -1 && dashes < argv.length - 1 ? argv.slice(dashes + 1) : null
  }
  if (head === 'asdf' && argv[1] === 'exec' && argv.length > 2) return argv.slice(2)
  // `uv run python - <<'PY'`, `bundle exec rake …`: project runners that run their operand.
  const runner = PROJECT_RUNNERS.get(head)
  if (runner !== undefined && argv[1] === runner) {
    let i = 2
    while (i < argv.length && (argv[i] ?? '').startsWith('-')) {
      i +=
        /^--?[\w-]+$/.test(argv[i] ?? '') && PROJECT_RUNNER_VALUE_OPTIONS.has(argv[i] ?? '') ? 2 : 1
    }
    return i < argv.length ? argv.slice(i) : null
  }
  if (head === 'corepack' && /^(?:npm|pnpm|yarn)(?:@\S+)?$/.test(argv[1] ?? '')) {
    return [(argv[1] ?? '').replace(/@.*$/, ''), ...argv.slice(2)]
  }
  return null
}

const PROJECT_RUNNERS = new Map([
  ['uv', 'run'],
  ['poetry', 'run'],
  ['pipenv', 'run'],
  ['pdm', 'run'],
  ['rye', 'run'],
  ['hatch', 'run'],
  ['bundle', 'exec'],
])
const PROJECT_RUNNER_VALUE_OPTIONS = new Set([
  '--with',
  '--python',
  '-p',
  '--project',
  '--directory',
  '--package',
  '--env',
  '-e',
  '--env-file',
  '--group',
  '--extra',
  '--gemfile',
])

/**
 * Prompts a recipe or a newly unwrapped payload does not pass on, because the gate never
 * raised them for the invocation before: it could not read something, or the work stays in
 * the repository (`rm -rf dist`, `git clean`). Matched exactly, by the templates that raise
 * them, so an outward reason (a force push, a `gh` write, `psql -f`) is never dropped.
 */
const UNCERTAINTY_REASONS = [
  /^script contents could not be inspected safely: /,
  /^nested [\w -]+ could not be fully inspected$/,
  /^dynamic command path could not be inspected safely: /,
  /^dynamic path or command expansion prevents complete harm analysis$/,
  /: a scoped name does not say which file runs$/,
  / runs the package in .+, which is not read$/,
  / may run a package binary the gate cannot read$/,
]
const REPOSITORY_REASONS = new Set([
  'git clean removes untracked files',
  'git reset --hard discards changes',
  'git checkout discards local changes',
])
/** Deletion reasons a project's own build or test code raises for targets it computes. */
const INTERPRETER_DELETION_REASONS = new Set([
  'recursive deletion from interpreter code requires confirmation',
  'recursive deletion from interpreter code with an unresolved target requires confirmation',
])

const DELETION_REASONS = new Set([
  REASON_RECURSIVE_DELETE,
  REASON_FIND_DELETE,
  'recursive deletion requires confirmation',
  // A project's build and test scripts compute what they clean; a catastrophic target still denies.
  ...INTERPRETER_DELETION_REASONS,
])

/**
 * Whether a recipe line deletes or discards anything outside the workspace (including a git
 * command pointed at another checkout), or anything the gate cannot
 * place: a variable or glob target counts, so only a literal path inside the workspace is
 * treated as clean-up.
 *
 * Only `rm`, `rmdir`, `find -delete` and `git` are placed here, after the harm-only wrappers
 * (`caffeinate`, `mise exec`, …) are looked through. Any other segment that deletes or discards
 * on its own (`sh -c '…'`, `xargs rm`, a shell script) counts as outside, because its target is
 * not one this check reads. Deletion from interpreter code is the exception: a project's build
 * and test code computes what it cleans, and a catastrophic target there still denies.
 */
function deletesOutsideWorkspace(
  line: string,
  cwd: string,
  context: ShellHarmContext,
  depth: number,
  seenScripts: Set<string>,
): boolean {
  if (context.workspaceRoot === null) return true
  let here = cwd
  for (const segment of shellSegments(line)) {
    let argv = unwrapWrappers(segment)
    for (let hops = 0; hops < MAX_SCRIPT_DEPTH; hops += 1) {
      const payload = harmOnlyWrapperPayload(argv)
      if (payload === null) break
      argv = unwrapWrappers(payload)
    }
    const head = commandName(argv[0])
    if (argv[0] === 'cd') {
      here = changedDirectory(argv, here, context)
      continue
    }
    const placed =
      head === 'rm' ||
      head === 'rmdir' ||
      (head === 'find' && argv.includes('-delete')) ||
      head === 'git'
    if (!placed) {
      if (depth >= MAX_SCRIPT_DEPTH) return true
      const atHere = `cd ${quoteWords([here])} && ${quoteWords(argv)}`
      const decision = assess(atHere, context, depth + 1, new Set(seenScripts), 'shell')
      const discards =
        decision.action !== 'allow' &&
        decision.reasons.some(
          (reason) =>
            (DELETION_REASONS.has(reason) && !INTERPRETER_DELETION_REASONS.has(reason)) ||
            REPOSITORY_REASONS.has(reason),
        )
      if (discards) return true
      continue
    }
    const targets =
      head === 'rm' || head === 'rmdir'
        ? nonOptionArgs(argv.slice(1))
        : head === 'find'
          ? [argv.slice(1).find((arg) => !arg.startsWith('-')) ?? '.']
          : gitRepositoryPaths(argv, here)
    // `xargs rm -rf` takes its targets from input this check does not read.
    if (targets.length === 0 && head !== 'git') return true
    for (const target of targets) {
      if (/[$`*?[{]/.test(target)) return true
      const expanded = expandTilde(target, context.homeDir, here)
      const resolved = isAbsolute(expanded) ? resolve(expanded) : resolve(here, expanded)
      if (
        !isAtOrAbove(context.workspaceRoot, resolved) ||
        // Deleting the workspace itself is not clean-up; git acting on its own checkout is.
        (head !== 'git' && resolved === resolve(context.workspaceRoot))
      ) {
        return true
      }
    }
  }
  return false
}

/**
 * The checkouts a git command acts on: those `-C <dir>`, `--git-dir` and `--work-tree` name, or
 * the directory it runs in.
 */
function gitRepositoryPaths(argv: readonly string[], here: string): string[] {
  const paths: string[] = []
  for (let index = 1; index < argv.length; index += 1) {
    const arg = argv[index] ?? ''
    const attached = /^--(?:git-dir|work-tree)=(.*)$/.exec(arg)
    if (attached) paths.push(attached[1] ?? '')
    else if (arg === '-C' || arg === '--git-dir' || arg === '--work-tree') {
      paths.push(argv[(index += 1)] ?? '')
    } else if (arg === '-c') index += 1
    else if (!arg.startsWith('-')) break
  }
  return paths.length > 0 ? paths : [here]
}

function inspectTaskRecipe(
  argv: string[],
  cwd: string,
  context: ShellHarmContext,
  out: MutableDecision,
  depth: number,
  seenScripts: Set<string>,
): void {
  if (!context.readScript) return
  const recipe = taskRecipe(argv, cwd, context.readScript)
  if (recipe === null) return
  for (const reason of recipe.reasons) addUnique(out.prompt, reason)
  if (recipe.lines.length === 0) return
  if (depth >= MAX_SCRIPT_DEPTH) return
  // Recipes run where their project file is, which may be a parent of `cwd`.
  const dir = recipe.dir
  const key = `recipe:${dir}:${recipe.label}`
  if (seenScripts.has(key)) return
  seenScripts.add(key)
  const seen = new Set(seenScripts)
  for (const line of recipe.lines) {
    const decision = assess(`cd ${quoteWords([dir])} && ${line}`, context, depth + 1, seen, 'shell')
    adoptSpecificReasons(
      out,
      decision,
      `${recipe.label} runs: `,
      deletesOutsideWorkspace(line, dir, context, depth + 1, seenScripts),
    )
  }
}

/** Merge a nested decision's refusals and specific prompts, not its uncertainty prompts. */
function adoptSpecificReasons(
  out: MutableDecision,
  decision: ShellHarmDecision,
  prefix: string,
  keepDeletion: boolean,
): void {
  if (decision.action === 'deny') {
    for (const reason of decision.reasons) addUnique(out.deny, `${prefix}${reason}`)
    return
  }
  if (decision.action !== 'prompt') return
  for (const reason of decision.reasons) {
    if (UNCERTAINTY_REASONS.some((re) => re.test(reason))) continue
    // Clean-up inside the workspace is local; the same verbs pointed elsewhere still ask.
    if ((REPOSITORY_REASONS.has(reason) || DELETION_REASONS.has(reason)) && !keepDeletion) continue
    addUnique(out.prompt, `${prefix}${reason}`)
  }
}

/** Where a `cd` leaves the following segments, resolved lexically. */
function changedDirectory(argv: string[], cwd: string, context: ShellHarmContext): string {
  const target = argv.slice(1).find((arg) => !arg.startsWith('-'))
  if (target === undefined) return context.homeDir
  if (target.includes('$')) return cwd
  const expanded = expandTilde(target, context.homeDir, cwd)
  return isAbsolute(expanded) ? resolve(expanded) : resolve(cwd, expanded)
}

/**
 * Everything that depends on the text being a shell command line: redirects,
 * per-segment argv inspection, and the payloads shell syntax carries (`find
 * -exec`, `eval`, `$(…)`, backticks).
 *
 * Runs only over shell. Over JavaScript or Python the lexer produces a stream of
 * invented commands — a `require()` call becomes a segment whose head is the
 * module specifier, a template literal becomes a command substitution — and
 * every one of them is noise, because source code keeps its real commands inside
 * string literals, where the text-level inspectors read them instead.
 */
function inspectCommandLine(
  command: string,
  context: ShellHarmContext,
  out: MutableDecision,
  depth: number,
  seenScripts: Set<string>,
): void {
  const expanded = substitutePathVariables(command, context)
  inspectRedirects(expanded, context, out)
  for (const reason of releaseWorkCommandReasons(expanded)) addUnique(out.prompt, reason)
  let cwd = context.workspaceRoot ?? process.cwd()

  const nestedCommands: string[][] = []
  const argvs: string[][] = []
  const sourceSegments = scanShellComposition(expanded)?.segments ?? [expanded]
  for (const sourceSegment of sourceSegments) {
    const rawArgv = rawShellArgv(sourceSegment)
    inspectDynamicCommandHead(rawArgv, unwrapWrappers(rawArgv), out)
  }
  const parsedHeads = new Set(
    shellSegments(expanded, false)
      .map((segment) => unwrapWrappers(segment)[0] ?? '')
      .filter((head) => !isAbsolute(head) || !isGluedToSubstitution(expanded, head)),
  )
  for (const segment of shellSegments(expanded)) {
    const argv = unwrapWrappers(segment)
    if (argv.length === 0) continue
    if (printfAssignsShellVariable(argv)) {
      addUnique(out.prompt, 'printf -v assigns a shell variable used by later commands')
    }
    argvs.push(argv)
    // Only the builtin word moves later segments; `/usr/bin/cd` runs in a subshell. The
    // segment still goes through every inspector below: `cd ~/.ssh` names a credential store.
    const movesTo = argv[0] === 'cd' ? changedDirectory(argv, cwd, context) : null
    const atCwd =
      cwd === (context.workspaceRoot ?? process.cwd()) ? '' : `cd ${quoteWords([cwd])} && `
    // Looking through these wrappers is new, so their payload adds only specific reasons:
    // an uncertainty prompt there would be a prompt the gate never raised before.
    const wrapped = harmOnlyWrapperPayload(argv)
    if (wrapped && depth < MAX_SCRIPT_DEPTH) {
      // A copy of the scripts already read: a script read here, filtered, must still be read
      // in full by the route that reached it before this one existed.
      const seen = new Set(seenScripts)
      const payload = quoteWords(wrapped)
      adoptSpecificReasons(
        out,
        assess(atCwd + payload, context, depth + 1, seen, 'shell'),
        '',
        deletesOutsideWorkspace(payload, cwd, context, depth + 1, seenScripts),
      )
      for (const program of heredocPrograms(command, wrapped)) {
        adoptSpecificReasons(out, assess(program, context, depth + 1, seen, 'code'), '', true)
      }
    }
    const alias = gitAliasExpansion(argv)
    if (alias && 'reason' in alias) addUnique(out.prompt, alias.reason)
    else if (alias) nestedCommands.push([atCwd + alias.command])
    for (const reason of releaseWorkReasons(argv)) addUnique(out.prompt, reason)
    inspectTaskRecipe(argv, cwd, context, out, depth, seenScripts)
    inspectCredentialStoreOperands(argv, context, out)
    nestedCommands.push(...programFlagPayloads(argv))
    const containerPayload = containerExecPayload(argv)
    // Re-quote: the payload's own words (`sh -c 'a | b'`) must survive the join.
    if (containerPayload) nestedCommands.push([quoteWords(containerPayload)])
    for (const program of heredocPrograms(command, argv)) {
      if (depth >= MAX_SCRIPT_DEPTH) {
        addUnique(out.prompt, 'nested heredoc program could not be fully inspected')
        break
      }
      mergeDecision(out, assess(program, context, depth + 1, seenScripts, 'code'))
    }
    inspectDeletion(argv, context, out)
    inspectOwnershipChange(argv, context, out)
    inspectRelocation(argv, context, out)
    inspectOverwrite(argv, context, out)
    inspectArgumentWrites(argv, context, out)
    inspectMirrorDeletion(argv, context, out)
    inspectProcessKill(argv, out)
    inspectInterpreter(argv, context, out, depth, seenScripts, parsedHeads)
    inspectPackageRunner(argv, context, out, depth, seenScripts, nestedCommands)
    nestedCommands.push(...findExecPayloads(argv))
    // `eval "rm -rf /"` hands a string to the shell. Unlike the pass-through
    // wrappers, its argument is code, not argv, so it has to be re-assessed.
    if (commandName(argv[0]) === 'eval' && argv.length > 1) {
      nestedCommands.push(argv.slice(1))
    }
    if (movesTo !== null) cwd = movesTo
  }

  inspectFindDeletion(argvs, context, out)
  inspectFetchedSubstitution(command, out)

  for (const nested of nestedCommands) {
    if (depth >= MAX_SCRIPT_DEPTH) {
      addUnique(out.prompt, 'nested command payload could not be fully inspected')
      break
    }
    mergeDecision(out, assess(nested.join(' '), context, depth + 1, seenScripts, 'shell'))
  }

  for (const body of substitutionBodies(command)) {
    if (depth >= MAX_SCRIPT_DEPTH) {
      addUnique(out.prompt, 'nested command substitution could not be fully inspected')
      break
    }
    mergeDecision(out, assess(body, context, depth + 1, seenScripts, 'shell'))
  }
}

function assess(
  command: string,
  context: ShellHarmContext,
  depth: number,
  seenScripts: Set<string>,
  language: SourceLanguage,
): ShellHarmDecision {
  const out: MutableDecision = { deny: [], prompt: [] }
  const withoutShebang = command.replace(/^#![^\r\n]*(?:\r?\n|$)/, '')
  // In code, `"rel" + "ease"` spells `release`; read it that way.
  const inspectableCommand =
    language === 'code' ? foldStringConcatenation(withoutShebang) : withoutShebang
  const normalized = normalizeShellCommandForAnalysis(inspectableCommand)

  // Text-level inspectors. These are regex matchers over the source, not shell
  // lexing, so they read a raw-device write or a recursive delete the same in
  // JavaScript as in sh — which is what lets the gate stop lexing code as shell
  // without losing the signal that mattered.
  inspectRawDevice(normalized, out)
  inspectDeviceDestruction(normalized, out)
  inspectProtectionRemoval(normalized, out)
  inspectPermissionBypass(inspectableCommand, normalized, out)
  inspectLanguageDeletion(inspectableCommand, context, out)
  inspectObviousCatastrophe(normalized, out)
  inspectHostPower(inspectableCommand, language, out)
  inspectDestructiveVcs(normalized, out)

  if (language === 'shell') {
    inspectGithubCliWrites(inspectableCommand, out)
    inspectRefusedOutsideReads(inspectableCommand, context, out)
    for (const reason of hostReachReasons(inspectableCommand, context))
      addUnique(out.prompt, reason)
    inspectCommandLine(inspectableCommand, context, out, depth, seenScripts)
  }

  if (language === 'code') {
    inspectNetworkCode(inspectableCommand, out)
    for (const reason of codeSecretReasons(inspectableCommand)) addUnique(out.prompt, reason)
    for (const argvCommand of codeArgvCommands(inspectableCommand)) {
      if (depth >= MAX_SCRIPT_DEPTH) {
        addUnique(out.prompt, 'nested child-process code could not be fully inspected')
        break
      }
      mergeDecision(out, assess(argvCommand, context, depth + 1, seenScripts, 'shell'))
    }
  }

  // Programmatic exec/system/popen calls carry shell strings inside code.
  // Shell interpreter arguments already recurse above; scanning shell text here
  // would also execute our analysis over quoted output and shell comments.
  for (const body of language === 'code' ? embeddedProcessBodies(inspectableCommand) : []) {
    if (depth >= MAX_SCRIPT_DEPTH) {
      addUnique(out.prompt, 'nested child-process code could not be fully inspected')
      break
    }
    mergeDecision(out, assess(body, context, depth + 1, seenScripts, 'shell'))
  }

  // The fuzzy regex net shared with standard mode. It overlaps the token-based
  // inspectors above deliberately — it reaches forms the lexers cannot — and the
  // overlapping reasons are worded identically so they dedupe instead of
  // reporting the same fact twice. Pipe-to-interpreter used to be re-implemented
  // here as well, which is why every piped command carried two near-identical
  // reasons; the shared pattern now covers pwsh/powershell too.
  for (const reason of dangerousInSandboxReasons(inspectableCommand)) addUnique(out.prompt, reason)
  // Shell expansion only: in code, `${…}` is a template literal, and deletions
  // are read by `inspectLanguageDeletion` instead.
  if (
    language === 'shell' &&
    /\$(?:\{|[A-Za-z_])|%[A-Za-z_][A-Za-z0-9_]*%/.test(inspectableCommand) &&
    /\b(?:rm|del|rmdir|remove-item|dd|mkfs|shred)\b/i.test(inspectableCommand)
  ) {
    addUnique(out.prompt, 'dynamic path or command expansion prevents complete harm analysis')
  }

  if (out.deny.length > 0) return { action: 'deny', reasons: out.deny }
  if (out.prompt.length > 0) return { action: 'prompt', reasons: out.prompt }
  return { action: 'allow', reasons: ['no deterministic harmful-command signals detected'] }
}

/**
 * Host-owned deterministic harm gate for Guarded YOLO. It is deliberately
 * independent of scope/classifier output: a model, hook, trust rule, or routing
 * hint cannot downgrade its prompt/deny result.
 */
export function assessShellHarm(command: string, context: ShellHarmContext): ShellHarmDecision {
  return assess(command, context, 0, new Set<string>(), 'shell')
}
