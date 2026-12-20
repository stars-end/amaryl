/**
 * Guided code review: a small, safe, line-oriented syntax tokenizer.
 *
 * The repository ships no syntax-highlighting dependency, and diff content is
 * untrusted text. This module only splits one line into tokens; the viewer
 * renders each token as a React text node, so no token can become markup.
 * Token texts always concatenate back to the exact input line, including
 * unterminated strings and comments.
 */
export type ReviewLanguage = 'js' | 'python' | 'json' | 'css' | 'shell' | 'yaml' | 'sql' | 'plain'

export type SyntaxTokenKind = 'plain' | 'keyword' | 'string' | 'comment' | 'number' | 'punctuation' | 'function'

export interface SyntaxToken {
  kind: SyntaxTokenKind
  text: string
}

const JS_KEYWORDS = new Set([
  'as', 'async', 'await', 'break', 'case', 'catch', 'class', 'const', 'continue', 'debugger', 'default',
  'delete', 'do', 'else', 'enum', 'export', 'extends', 'false', 'finally', 'for', 'from', 'function', 'get',
  'if', 'implements', 'import', 'in', 'instanceof', 'interface', 'is', 'let', 'new', 'null', 'of', 'private',
  'protected', 'public', 'readonly', 'return', 'set', 'static', 'super', 'switch', 'this', 'throw', 'true',
  'try', 'type', 'typeof', 'undefined', 'var', 'void', 'while', 'with', 'yield',
])

const PYTHON_KEYWORDS = new Set([
  'False', 'None', 'True', 'and', 'as', 'assert', 'async', 'await', 'break', 'case', 'class', 'continue',
  'def', 'del', 'elif', 'else', 'except', 'finally', 'for', 'from', 'global', 'if', 'import', 'in', 'is',
  'lambda', 'match', 'nonlocal', 'not', 'or', 'pass', 'raise', 'return', 'self', 'try', 'while', 'with',
  'yield',
])

const JSON_KEYWORDS = new Set(['true', 'false', 'null'])

const SHELL_KEYWORDS = new Set([
  'case', 'do', 'done', 'echo', 'elif', 'else', 'esac', 'exit', 'export', 'fi', 'for', 'function', 'if', 'in',
  'local', 'return', 'set', 'source', 'then', 'while',
])

const YAML_KEYWORDS = new Set(['false', 'no', 'null', 'true', 'yes'])

const SQL_KEYWORDS = new Set([
  'AND', 'AS', 'ASC', 'BY', 'CREATE', 'DELETE', 'DESC', 'DISTINCT', 'DROP', 'FROM', 'GROUP', 'HAVING',
  'INDEX', 'INSERT', 'INTO', 'JOIN', 'KEY', 'LEFT', 'LIMIT', 'NOT', 'NULL', 'ON', 'OR', 'ORDER', 'OUTER',
  'PRIMARY', 'RIGHT', 'SELECT', 'SET', 'TABLE', 'UPDATE', 'VALUES', 'WHERE',
])

const KEYWORDS: Record<Exclude<ReviewLanguage, 'plain'>, ReadonlySet<string>> = {
  js: JS_KEYWORDS,
  python: PYTHON_KEYWORDS,
  json: JSON_KEYWORDS,
  css: new Set(),
  shell: SHELL_KEYWORDS,
  yaml: YAML_KEYWORDS,
  sql: SQL_KEYWORDS,
}

const EXTENSION_LANGUAGE: Record<string, ReviewLanguage> = {
  ts: 'js',
  tsx: 'js',
  js: 'js',
  jsx: 'js',
  mjs: 'js',
  cjs: 'js',
  py: 'python',
  json: 'json',
  css: 'css',
  scss: 'css',
  sh: 'shell',
  bash: 'shell',
  zsh: 'shell',
  yml: 'yaml',
  yaml: 'yaml',
  sql: 'sql',
}

/** Pick the tokenizer language from a repo-relative path's extension. */
export function languageForPath(path?: string | null): ReviewLanguage {
  if (!path) return 'plain'
  const clean = path.split(/[?#]/, 1)[0]
  const slash = Math.max(clean.lastIndexOf('/'), clean.lastIndexOf('\\'))
  const name = clean.slice(slash + 1)
  const dot = name.lastIndexOf('.')
  if (dot <= 0 || dot === name.length - 1) return 'plain'
  return EXTENSION_LANGUAGE[name.slice(dot + 1).toLowerCase()] ?? 'plain'
}

const isDigit = (ch: string): boolean => ch >= '0' && ch <= '9'
const isIdentStart = (ch: string): boolean => /[A-Za-z_$]/.test(ch)
const isIdentPart = (ch: string): boolean => /[A-Za-z0-9_$]/.test(ch)
const isWhitespace = (ch: string): boolean => ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n'
const isPunctuation = (ch: string): boolean => /[()[\]{};,.:+\-*/%=<>!&|^~?@#\\]/.test(ch)

function pushToken(tokens: SyntaxToken[], kind: SyntaxTokenKind, text: string): void {
  if (!text) return
  const last = tokens[tokens.length - 1]
  if (last && last.kind === kind) last.text += text
  else tokens.push({ kind, text })
}

function scanQuoted(line: string, start: number, quote: string, triple: boolean): number {
  const marker = triple ? quote.repeat(3) : quote
  let index = start + marker.length
  while (index < line.length) {
    if (line.startsWith(marker, index)) return index + marker.length
    if (!triple && line[index] === '\\' && quote !== "'") {
      index += 2
      continue
    }
    if (quote === "'" && line[index] === '\\') {
      index += 2
      continue
    }
    index += 1
  }
  return line.length
}

function scanNumber(line: string, start: number): number {
  let index = start
  if (line[index] === '0' && (line[index + 1] === 'x' || line[index + 1] === 'X')) {
    index += 2
    while (index < line.length && /[0-9a-fA-F_]/.test(line[index])) index += 1
    return index
  }
  while (index < line.length && (isDigit(line[index]) || line[index] === '_')) index += 1
  if (line[index] === '.' && isDigit(line[index + 1] ?? '')) {
    index += 1
    while (index < line.length && (isDigit(line[index]) || line[index] === '_')) index += 1
  }
  if (line[index] === 'e' || line[index] === 'E') {
    let next = index + 1
    if (line[next] === '+' || line[next] === '-') next += 1
    if (isDigit(line[next] ?? '')) {
      index = next + 1
      while (index < line.length && isDigit(line[index])) index += 1
    }
  }
  return index
}

function tokenizeLine(line: string, language: Exclude<ReviewLanguage, 'plain'>): SyntaxToken[] {
  const tokens: SyntaxToken[] = []
  const keywords = KEYWORDS[language]
  const cStyleComments = language === 'js' || language === 'css'
  const lineComments = language === 'js' || language === 'python' || language === 'shell' || language === 'yaml'
  const dashComments = language === 'sql'
  const hashComments = language === 'python' || language === 'shell' || language === 'yaml'
  const strings = new Set(language === 'js' || language === 'shell' ? ["'", '"', '`'] : ["'", '"'])
  let index = 0

  while (index < line.length) {
    const ch = line[index]
    if (isWhitespace(ch)) {
      let end = index + 1
      while (end < line.length && isWhitespace(line[end])) end += 1
      pushToken(tokens, 'plain', line.slice(index, end))
      index = end
      continue
    }
    if (cStyleComments && ch === '/' && line[index + 1] === '/') {
      pushToken(tokens, 'comment', line.slice(index))
      break
    }
    if (cStyleComments && ch === '/' && line[index + 1] === '*') {
      const close = line.indexOf('*/', index + 2)
      const end = close < 0 ? line.length : close + 2
      pushToken(tokens, 'comment', line.slice(index, end))
      index = end
      continue
    }
    if (dashComments && ch === '-' && line[index + 1] === '-') {
      pushToken(tokens, 'comment', line.slice(index))
      break
    }
    if (hashComments && ch === '#') {
      pushToken(tokens, 'comment', line.slice(index))
      break
    }
    if (strings.has(ch)) {
      const triple = language === 'python' && line.startsWith(ch.repeat(3), index)
      const end = scanQuoted(line, index, ch, triple)
      pushToken(tokens, 'string', line.slice(index, end))
      index = end
      continue
    }
    if (isDigit(ch) || (ch === '.' && isDigit(line[index + 1] ?? ''))) {
      const end = scanNumber(line, index)
      pushToken(tokens, 'number', line.slice(index, end))
      index = end
      continue
    }
    if (isIdentStart(ch)) {
      let end = index + 1
      while (end < line.length && isIdentPart(line[end])) end += 1
      const word = line.slice(index, end)
      let look = end
      while (look < line.length && isWhitespace(line[look])) look += 1
      const keyword = language === 'sql' ? keywords.has(word.toUpperCase()) : keywords.has(word)
      const kind: SyntaxTokenKind = keyword ? 'keyword' : line[look] === '(' && language !== 'json' ? 'function' : 'plain'
      pushToken(tokens, kind, word)
      index = end
      continue
    }
    if (isPunctuation(ch)) {
      let end = index + 1
      while (end < line.length && isPunctuation(line[end])) {
        if (cStyleComments && line[end] === '/' && (line[end + 1] === '/' || line[end + 1] === '*')) break
        if (dashComments && line[end] === '-' && line[end + 1] === '-') break
        end += 1
      }
      pushToken(tokens, 'punctuation', line.slice(index, end))
      index = end
      continue
    }
    let end = index + 1
    while (end < line.length && !isWhitespace(line[end]) && !isIdentStart(line[end]) && !isDigit(line[end]) && !isPunctuation(line[end]) && !strings.has(line[end])) {
      end += 1
    }
    pushToken(tokens, 'plain', line.slice(index, end))
    index = end
  }
  return tokens
}

/**
 * Split one diff line into syntax tokens for its file's language. Never
 * mutates, never drops characters: joining every token's text yields `line`.
 */
export function tokenizeCodeLine(line: string, path?: string | null): SyntaxToken[] {
  if (typeof line !== 'string' || line.length === 0) return []
  const language = languageForPath(path)
  if (language === 'plain') return [{ kind: 'plain', text: line }]
  return tokenizeLine(line, language)
}
