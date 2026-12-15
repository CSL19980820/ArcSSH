import { LINE_MASK } from '../palette'
import type { BuiltinRuleSpec, HighlightStyledSegment } from '../types'

/**
 * Spring Boot 日志前缀 --- [thread] c.e.DemoApplication 分段配色
 */
function buildSpringLogSegments(match: RegExpExecArray): HighlightStyledSegment[] {
  const lead = match[1] ?? '---'
  const space1 = match[2] ?? ' '
  const thread = match[3] ?? ''
  const space2 = match[4] ?? ' '
  const logger = match[5] ?? ''
  return [
    { text: lead, tone: 'muted' },
    { text: space1 },
    { text: '[', tone: 'muted' },
    { text: thread, tone: 'cyan' },
    { text: ']', tone: 'muted' },
    { text: space2 },
    { text: logger, tone: 'blue' }
  ]
}

/**
 * 多语言堆栈、构建工具与数据库规则集（category: 'language'）
 */
export const LANGUAGES_BUILD_RULES: readonly BuiltinRuleSpec[] = [
  {
    id: 'builtin-lang-jvm',
    name: 'Java / Kotlin / Scala / Spring Boot',
    category: 'language',
    sample:
      '--- [main] c.e.App : Caused by: java.lang.NullPointerException at com.example.App.run(App.java:42)',
    pattern: '',
    flags: 'g',
    color: 'red',
    priority: 88,
    prefilterAnyMask: LINE_MASK.UPPER | LINE_MASK.LPAREN | LINE_MASK.THREE_DOTS,
    subRules: [
      {
        id: 'builtin-lang-jvm-spring',
        pattern:
          '(---)(\\s+)\\[([^\\]\\r\\n]{1,48})\\](\\s+)([a-z0-9_]{1,16}\\.(?:[a-z0-9_.]{0,48}\\.)?[A-Za-z0-9_$]+)(?=\\s+:)',
        color: 'cyan',
        priority: 95,
        prefilterMask:
          LINE_MASK.DASH |
          LINE_MASK.LBRACKET |
          LINE_MASK.RBRACKET |
          LINE_MASK.DOT |
          LINE_MASK.COLON,
        prefilter: (s) => s.includes('--- ['),
        renderSegments: buildSpringLogSegments
      },
      {
        id: 'builtin-lang-jvm-caused',
        pattern: '^\\s*(?:Caused by|Suppressed):',
        color: 'red',
        priority: 91,
        bold: true,
        prefilterMask: LINE_MASK.UPPER | LINE_MASK.LOWER | LINE_MASK.COLON | LINE_MASK.SPACE,
        prefilter: (s) => s.includes('Caused by:') || s.includes('Suppressed:')
      },
      {
        id: 'builtin-lang-jvm-fqn-exc',
        pattern:
          '\\b[a-z][a-z0-9_]{1,18}\\.(?:[a-z0-9_.]{1,48}\\.)?[A-Z][A-Za-z0-9_$]{1,48}(?:Exception|Error)\\b',
        color: 'red',
        priority: 89,
        prefilterMask: LINE_MASK.UPPER | LINE_MASK.LOWER | LINE_MASK.DOT,
        prefilter: (s) => s.includes('Exception') || s.includes('Error')
      },
      {
        id: 'builtin-lang-jvm-exc-a',
        pattern:
          '\\b(?:NullPointer|IllegalState|IllegalArgument|IndexOutOfBounds|ConcurrentModification|ClassNotFound|NoSuchElement|UnsupportedOperation)Exception\\b',
        color: 'red',
        priority: 89,
        prefilterMask: LINE_MASK.UPPER | LINE_MASK.LOWER,
        prefilter: (s) => s.includes('Exception')
      },
      {
        id: 'builtin-lang-jvm-exc-b',
        pattern:
          '\\b(?:SQL|Timeout|Connect|Arithmetic|NumberFormat|KotlinNullPointer|Runtime|Security)Exception\\b|\\b(?:OutOfMemory|StackOverflow|NoClassDefFound|Assertion)Error\\b',
        color: 'red',
        priority: 89,
        prefilterMask: LINE_MASK.UPPER | LINE_MASK.LOWER,
        prefilter: (s) => s.includes('Exception') || s.includes('Error')
      },
      {
        id: 'builtin-lang-jvm-frame',
        pattern:
          '^\\s*at\\s+[A-Za-z0-9_.$/<>]{2,96}\\([^():\\r\\n]{1,64}(?::\\d{1,6})?\\)|\\.\\.\\.\\s+\\d+\\s+(?:common frames omitted|more)\\b',
        color: 'yellow',
        priority: 92,
        prefilterMask: LINE_MASK.LOWER | LINE_MASK.SPACE,
        prefilterAnyMask: LINE_MASK.LPAREN | LINE_MASK.THREE_DOTS,
        prefilter: (s) => s.includes('at ') || s.includes('... ')
      }
    ]
  },
  {
    id: 'builtin-lang-python',
    name: 'Python 与 Pytest 堆栈',
    category: 'language',
    sample:
      'Traceback (most recent call last): File "app.py", line 42, in main | ModuleNotFoundError | PASSED',
    pattern: '',
    flags: 'g',
    color: 'red',
    priority: 88,
    prefilterAnyMask: LINE_MASK.LOWER | LINE_MASK.UPPER,
    subRules: [
      {
        id: 'builtin-lang-py-tb',
        pattern: 'Traceback \\(most recent call last\\):',
        color: 'red',
        priority: 93,
        bold: true,
        prefilterMask:
          LINE_MASK.UPPER |
          LINE_MASK.LOWER |
          LINE_MASK.LPAREN |
          LINE_MASK.COLON |
          LINE_MASK.SPACE,
        prefilter: (s) => s.includes('Traceback')
      },
      {
        id: 'builtin-lang-py-file',
        pattern: '^\\s*File "[^"\\r\\n]{1,160}", line \\d{1,7}(?:, in [^\\r\\n]{1,64})?',
        color: 'yellow',
        priority: 92,
        prefilterMask:
          LINE_MASK.UPPER |
          LINE_MASK.LOWER |
          LINE_MASK.DQUOTE |
          LINE_MASK.DIGIT |
          LINE_MASK.SPACE,
        prefilter: (s) => s.includes('File "')
      },
      {
        id: 'builtin-lang-py-exc-a',
        pattern:
          '\\b(?:BaseException|Exception|KeyboardInterrupt|StopIteration)\\b|\\b(?:Value|Key|Type|Attribute|Index|Import|ModuleNotFound|FileNotFound|ZeroDivision|Assertion|Runtime)Error\\b',
        color: 'red',
        priority: 89,
        prefilterMask: LINE_MASK.UPPER | LINE_MASK.LOWER,
        prefilter: (s) =>
          s.includes('Error') ||
          s.includes('Exception') ||
          s.includes('Interrupt') ||
          s.includes('Iteration')
      },
      {
        id: 'builtin-lang-py-exc-b',
        pattern:
          '\\b(?:Permission|Timeout|Connection|ConnectionRefused|JSONDecode|Syntax|Indentation|Recursion|Memory|OS|UnicodeDecode|NotImplemented|Overflow|Name)Error\\b',
        color: 'red',
        priority: 89,
        prefilterMask: LINE_MASK.UPPER | LINE_MASK.LOWER,
        prefilter: (s) => s.includes('Error')
      },
      {
        id: 'builtin-lang-pytest-pass',
        pattern: '(?<=^|\\s)PASSED(?=\\s|$)|\\b\\d+\\s+passed\\b',
        color: 'green',
        priority: 87,
        prefilterAnyMask: LINE_MASK.UPPER_PAIR | LINE_MASK.DIGIT,
        prefilter: (s) => s.includes('PASSED') || s.includes('passed')
      },
      {
        id: 'builtin-lang-pytest-fail',
        pattern:
          '^\\s*(?:FAILED|ERROR)(?=\\s+\\S+::\\S+)|(?<=^|\\s)FAILED(?=\\s|$)|\\b[1-9]\\d*\\s+(?:failed|errors?)\\b|^\\s*E\\s{2,}assert\\b[^\\r\\n]{0,120}',
        color: 'red',
        priority: 88,
        prefilterAnyMask: LINE_MASK.UPPER_PAIR | LINE_MASK.DIGIT | LINE_MASK.UPPER,
        prefilter: (s) =>
          s.includes('FAILED') ||
          s.includes('ERROR ') ||
          s.includes('failed') ||
          s.includes('error') ||
          s.includes('assert')
      },
      {
        id: 'builtin-lang-pytest-skip',
        pattern: '(?<=^|\\s)(?:SKIPPED|XFAIL|XPASS)(?=\\s|$)|\\b\\d+\\s+(?:skipped|xfailed)\\b',
        color: 'amber',
        priority: 85,
        prefilterAnyMask: LINE_MASK.UPPER_PAIR | LINE_MASK.DIGIT,
        prefilter: (s) =>
          s.includes('SKIPPED') || s.includes('skipped') || s.includes('X') || s.includes('xf')
      }
    ]
  },
  {
    id: 'builtin-lang-go',
    name: 'Go 堆栈、竞态与测试',
    category: 'language',
    sample:
      'panic: nil pointer | goroutine 1 [running]: | main.go:42 +0x1a | WARNING: DATA RACE | --- PASS: TestApi',
    pattern: '',
    flags: 'g',
    color: 'red',
    priority: 88,
    prefilterAnyMask: LINE_MASK.COLON | LINE_MASK.SPACE,
    subRules: [
      {
        id: 'builtin-lang-go-panic',
        pattern:
          '^panic:\\s[^\\r\\n]{0,120}|WARNING:\\s+DATA RACE\\b|\\bgoroutine\\s+\\d+\\s+\\[(?:running|runnable|chan receive|chan send|select|IO wait|semacquire|sleep)\\]:',
        color: 'red',
        priority: 91,
        bold: true,
        prefilterMask: LINE_MASK.COLON | LINE_MASK.SPACE,
        prefilter: (s) =>
          s.includes('panic:') || s.includes('DATA RACE') || s.includes('goroutine ')
      },
      {
        id: 'builtin-lang-go-loc',
        pattern:
          '(?<=^|\\s)[^\\s:()\\[\\]"\']+\\.go:\\d{1,7}(?::\\d{1,5})?(?:\\s+\\+0x[0-9a-f]+)?(?=$|\\s|[,):])',
        color: 'yellow',
        priority: 92,
        prefilterMask: LINE_MASK.DOT | LINE_MASK.COLON | LINE_MASK.DIGIT | LINE_MASK.LOWER,
        prefilter: (s) => s.includes('.go:')
      },
      {
        id: 'builtin-lang-go-test-pass',
        pattern: '^---\\s+PASS:(?=\\s)|^ok(?=\\s+\\S+\\s+(?:\\d+(?:\\.\\d+)?s|\\(cached\\)))',
        color: 'green',
        priority: 89,
        prefilterMask: LINE_MASK.SPACE,
        prefilterAnyMask: LINE_MASK.COLON | LINE_MASK.DIGIT | LINE_MASK.LPAREN,
        prefilter: (s) => s.startsWith('--- PASS:') || s.startsWith('ok ') || s.startsWith('ok\t')
      },
      {
        id: 'builtin-lang-go-test-fail',
        pattern: '^---\\s+FAIL:(?=\\s)|^FAIL(?=\\s+\\S+(?:\\s+\\d+(?:\\.\\d+)?s|\\s+\\[build failed\\])?)',
        color: 'red',
        priority: 89,
        bold: true,
        prefilterMask: LINE_MASK.UPPER_PAIR | LINE_MASK.SPACE,
        prefilter: (s) =>
          s.startsWith('--- FAIL:') || s.startsWith('FAIL ') || s.startsWith('FAIL\t')
      }
    ]
  },
  {
    id: 'builtin-lang-jsts',
    name: 'JS / TS / Node 与前端构建',
    category: 'language',
    sample:
      'error TS2304: Cannot find name | at handler (server.ts:12:5) | pnpm ERR! | vite v5.4.0 | PASS app.test.ts',
    pattern: '',
    flags: 'g',
    color: 'red',
    priority: 88,
    prefilterAnyMask: LINE_MASK.UPPER | LINE_MASK.LOWER,
    subRules: [
      {
        id: 'builtin-lang-ts-code',
        pattern:
          '\\berror\\s+TS\\d{4,5}:|\\bTS\\d{4,5}:|\\bERR_[A-Z0-9_]{3,36}\\b|\\b(?:Syntax|Reference|Type|Range|Eval|URI|Aggregate|Assertion)Error\\b',
        color: 'red',
        priority: 90,
        bold: true,
        prefilterMask: LINE_MASK.UPPER,
        prefilter: (s) => s.includes('TS') || s.includes('ERR_') || s.includes('Error')
      },
      {
        id: 'builtin-lang-node-frame',
        pattern: '^\\s*at\\s+(?:async\\s+)?[^\\r\\n()]{1,80}\\([^\\r\\n()]+:\\d+:\\d+\\)',
        color: 'yellow',
        priority: 92,
        prefilterMask:
          LINE_MASK.LOWER |
          LINE_MASK.LPAREN |
          LINE_MASK.TWO_COLONS |
          LINE_MASK.DIGIT |
          LINE_MASK.SPACE,
        prefilter: (s) => s.includes('at ')
      },
      {
        id: 'builtin-lang-js-build',
        pattern:
          '\\[(?:vite|esbuild|rollup|webpack)[^\\]]{0,48}\\]|(?<![A-Za-z0-9_])(?:VITE|[Vv]ite)\\s+v\\d+\\.\\d+(?:\\.\\d+)?\\b|\\besbuild\\b|▲\\s+\\[WARNING\\]',
        color: 'cyan',
        priority: 91,
        prefilterAnyMask: LINE_MASK.LBRACKET | LINE_MASK.LOWER,
        prefilter: (s) =>
          s.includes('[') ||
          s.includes('vite') ||
          s.includes('Vite') ||
          s.includes('VITE') ||
          s.includes('esbuild') ||
          s.includes('▲')
      },
      {
        id: 'builtin-lang-js-pm-fail',
        pattern:
          '^(?:npm|pnpm)\\s+ERR!|\\bERR_PNPM_[A-Z0-9_]+\\b|^yarn\\s+error\\b|^\\s*FAIL(?=\\s+\\S+\\.(?:test|spec)\\.[cm]?[jt]sx?\\b)|^\\s*(?:Expected|Received):|✘\\s+\\[ERROR\\]|compiled with [1-9]\\d* errors?',
        color: 'red',
        priority: 89,
        prefilterAnyMask: LINE_MASK.UPPER_PAIR | LINE_MASK.LOWER,
        prefilter: (s) =>
          s.includes('ERR') ||
          s.includes('error') ||
          s.includes('FAIL') ||
          s.includes('ed:') ||
          s.includes('✘')
      },
      {
        id: 'builtin-lang-js-test-pass',
        pattern:
          '^\\s*PASS(?=\\s+\\S+\\.(?:test|spec)\\.[cm]?[jt]sx?\\b)|(?<=^\\s*)✓\\s+\\S[^\\r\\n]{0,80}|\\b(?:built|ready) in\\s+\\d+(?:\\.\\d+)?\\s*m?s\\b|\\bcompiled successfully\\b',
        color: 'green',
        priority: 87,
        prefilterAnyMask: LINE_MASK.UPPER_PAIR | LINE_MASK.LOWER,
        prefilter: (s) =>
          s.includes('PASS ') ||
          s.includes('✓') ||
          s.includes(' in ') ||
          s.includes('compiled successfully')
      }
    ]
  },
  {
    id: 'builtin-lang-native',
    name: 'Rust / C / C++ / ASan / CMake',
    category: 'language',
    sample:
      'error[E0308]: mismatched types | --> main.rs:14:9 | main.cpp:42:15: error: | ERROR: LeakSanitizer:',
    pattern: '',
    flags: 'g',
    color: 'red',
    priority: 88,
    prefilterMask: LINE_MASK.LOWER,
    subRules: [
      {
        id: 'builtin-lang-rust-diag',
        pattern: '\\berror\\[E\\d{4}\\]:|\\bpanicked at\\b',
        color: 'red',
        priority: 91,
        bold: true,
        prefilterAnyMask: LINE_MASK.LBRACKET | LINE_MASK.SPACE,
        prefilter: (s) => s.includes('error[') || s.includes('panicked at')
      },
      {
        id: 'builtin-lang-rust-loc',
        pattern: '^\\s*-->\\s+[^\\s:]+:\\d+:\\d+',
        color: 'cyan',
        priority: 93,
        prefilterMask: LINE_MASK.DASH | LINE_MASK.GT | LINE_MASK.TWO_COLONS | LINE_MASK.DIGIT,
        prefilter: (s) => s.includes('-->')
      },
      {
        id: 'builtin-lang-cargo-status',
        pattern:
          '^\\s*(?:Compiling|Finished|Running|Checking|Downloading|Downloaded|Updating)\\s+`?[A-Za-z0-9._-]+`?',
        color: 'green',
        priority: 84,
        prefilterMask: LINE_MASK.UPPER | LINE_MASK.LOWER | LINE_MASK.SPACE,
        prefilter: (s) => s.includes('ing ') || s.includes('ed ')
      },
      {
        id: 'builtin-lang-cc-err',
        pattern:
          '(?<=[^\\s:()\\[\\]]+:\\d+:\\d+:\\s+)(?:fatal\\s+)?error:|\\bundefined reference to\\b|\\bld:\\s+returned\\s+\\d+\\s+exit status\\b',
        color: 'red',
        priority: 91,
        prefilterMask: LINE_MASK.LOWER | LINE_MASK.SPACE,
        prefilter: (s) =>
          s.includes('error:') || s.includes('undefined reference') || s.includes('ld:')
      },
      {
        id: 'builtin-lang-cc-warn',
        pattern:
          '\\bwarning\\[[^\\]]{1,48}\\]:|^warning:\\s+|(?<=[^\\s:()\\[\\]]+:\\d+:\\d+:\\s+)(?:warning|note):',
        color: 'amber',
        priority: 85,
        prefilterMask: LINE_MASK.LOWER | LINE_MASK.COLON,
        prefilter: (s) => s.includes('warning') || s.includes('note:')
      },
      {
        id: 'builtin-lang-asan-crash',
        pattern:
          '(?:(?:==\\d+==)?(?:ERROR|WARNING):\\s+)?(?:Address|Leak|Thread|UndefinedBehavior)Sanitizer:[^\\r\\n]{0,80}|(?:Direct|Indirect) leak of \\d+ byte\\(s\\)|\\b(?:Segmentation fault|Bus error|Illegal instruction|Aborted)(?:\\s+\\(core dumped\\))?\\b',
        color: 'red',
        priority: 97,
        bold: true,
        prefilterMask: LINE_MASK.UPPER | LINE_MASK.LOWER,
        prefilter: (s) =>
          s.includes('Sanitizer') ||
          s.includes('leak of ') ||
          s.includes('fault') ||
          s.includes('Bus error') ||
          s.includes('Aborted') ||
          s.includes('Illegal')
      },
      {
        id: 'builtin-lang-cmake',
        pattern: '^\\[\\s*\\d{1,3}%\\]\\s+(?:Building|Linking|Generating|Scanning|Built target)\\b',
        color: 'cyan',
        priority: 86,
        prefilterMask:
          LINE_MASK.LBRACKET |
          LINE_MASK.PERCENT |
          LINE_MASK.RBRACKET |
          LINE_MASK.DIGIT |
          LINE_MASK.UPPER |
          LINE_MASK.LOWER
      }
    ]
  },
  {
    id: 'builtin-lang-polyglot',
    name: 'C# / PHP / Ruby / Swift / Dart / Elixir',
    category: 'language',
    sample:
      'System.NullReferenceException in Program.cs:line 24 | PHP Fatal error: | Fatal error: file main.swift, line 10',
    pattern: '',
    flags: 'g',
    color: 'red',
    priority: 87,
    prefilterMask: LINE_MASK.LOWER,
    prefilterAnyMask: LINE_MASK.COLON | LINE_MASK.DOT | LINE_MASK.LPAREN,
    subRules: [
      {
        id: 'builtin-lang-dotnet-php',
        pattern:
          '\\bSystem\\.[A-Za-z0-9_.]{1,64}Exception\\b|\\bin\\s+\\S+\\.cs:line\\s+\\d+\\b|\\bPHP\\s+(?:Fatal error|Parse error|Warning|Notice|Deprecated):|\\bUncaught\\s+[A-Za-z0-9_\\\\]{1,64}(?:Error|Exception)\\b',
        color: 'red',
        priority: 89,
        prefilterMask: LINE_MASK.UPPER | LINE_MASK.LOWER,
        prefilter: (s) =>
          s.includes('System.') ||
          s.includes('.cs:line') ||
          s.includes('PHP ') ||
          s.includes('Uncaught ')
      },
      {
        id: 'builtin-lang-ruby-swift-elixir',
        pattern:
          "^\\s*\\d+:\\s+from\\s+\\S+:\\d+:in\\s+`[^']{1,64}'|\\((?:NoMethod|Name|Argument|Load|Runtime|Syntax)Error\\)$|^Fatal error:[^\\r\\n]{1,80}\\bfile\\s+\\S+,\\s+line\\s+\\d+|\\*\\*\\s+\\([A-Za-z0-9_.]{1,48}\\)",
        color: 'red',
        priority: 88,
        prefilterAnyMask: LINE_MASK.COLON | LINE_MASK.LPAREN,
        prefilter: (s) =>
          s.includes(':in `') ||
          s.includes('Error)') ||
          s.startsWith('Fatal error:') ||
          s.includes('** (')
      },
      {
        id: 'builtin-lang-dart-erl',
        pattern:
          '^Unhandled exception:|#\\d+\\s+\\S+\\s+\\((?:dart:|package:|file:///)[^)\\r\\n]{1,120}\\)|^\\s*\\([a-z0-9_]{1,32}\\s+\\d+\\.\\d+\\.\\d+\\)\\s+\\S+\\.(?:ex|exs|erl):\\d+:',
        color: 'yellow',
        priority: 88,
        prefilterMask: LINE_MASK.COLON | LINE_MASK.LOWER,
        prefilter: (s) =>
          s.startsWith('Unhandled ') ||
          s.includes('dart:') ||
          s.includes('package:') ||
          s.includes('file:///') ||
          s.includes('.ex') ||
          s.includes('.erl:')
      }
    ]
  },
  {
    id: 'builtin-build-tools',
    name: 'Maven / Gradle / Docker BuildKit',
    category: 'language',
    sample:
      "[INFO] BUILD SUCCESS | Execution failed for task ':test' | Step 2/8 : RUN npm ci | #12 DONE 1.4s",
    pattern: '',
    flags: 'g',
    color: 'cyan',
    priority: 93,
    prefilterAnyMask: LINE_MASK.LBRACKET | LINE_MASK.HASH | LINE_MASK.UPPER_PAIR | LINE_MASK.COLON,
    subRules: [
      {
        id: 'builtin-build-ok',
        pattern:
          '\\bBUILD SUCCESS(?:FUL)?\\b|^#\\d+\\s+DONE\\s+\\d+(?:\\.\\d+)?s\\b|^#\\d+\\s+CACHED\\b',
        color: 'green',
        priority: 93,
        bold: true,
        prefilterAnyMask: LINE_MASK.HASH | LINE_MASK.UPPER_PAIR,
        prefilter: (s) => s[0] === '#' || s.includes('BUILD SUCCESS')
      },
      {
        id: 'builtin-build-fail',
        pattern:
          "\\bBUILD FAILURE\\b|\\bExecution failed for task\\s+'[^']{1,80}'|^\\[ERROR\\](?=\\s)|^#\\d+\\s+ERROR:",
        color: 'red',
        priority: 93,
        bold: true,
        prefilterAnyMask: LINE_MASK.LBRACKET | LINE_MASK.HASH | LINE_MASK.UPPER_PAIR,
        prefilter: (s) =>
          s[0] === '[' ||
          s[0] === '#' ||
          s.includes('BUILD FAILURE') ||
          s.includes('Execution failed')
      },
      {
        id: 'builtin-build-maven-info',
        pattern: '^\\[INFO\\](?=\\s)',
        color: 'blue',
        priority: 93,
        prefilterMask: LINE_MASK.LBRACKET | LINE_MASK.RBRACKET | LINE_MASK.UPPER_PAIR | LINE_MASK.SPACE,
        prefilter: (s) => s.startsWith('[INFO]')
      },
      {
        id: 'builtin-build-maven-warn',
        pattern: '^\\[WARNING\\](?=\\s)',
        color: 'amber',
        priority: 93,
        prefilterMask: LINE_MASK.LBRACKET | LINE_MASK.RBRACKET | LINE_MASK.UPPER_PAIR | LINE_MASK.SPACE,
        prefilter: (s) => s.startsWith('[WARNING]')
      },
      {
        id: 'builtin-build-docker-step',
        pattern:
          '^Step\\s+\\d+/\\d+\\s*:|^#\\d+\\s+(?:\\[\\s*\\d+/\\d+\\]|\\[internal\\]|exporting to image\\b)',
        color: 'cyan',
        priority: 93,
        bold: true,
        prefilterAnyMask: LINE_MASK.COLON | LINE_MASK.HASH,
        prefilter: (s) => s.startsWith('Step ') || s[0] === '#'
      }
    ]
  },
  {
    id: 'builtin-db-sql',
    name: '全大写 SQL 关键词',
    category: 'language',
    sample:
      'SELECT id, name FROM users LEFT JOIN orders ON users.id = orders.user_id WHERE status = 1 ORDER BY id LIMIT 10',
    pattern:
      '(?<![A-Za-z0-9_])(?:SELECT|INSERT\\s+INTO|INSERT|UPDATE|DELETE\\s+FROM|DELETE|FROM|WHERE|(?:LEFT|RIGHT|INNER|OUTER|FULL|CROSS)\\s+JOIN|JOIN|GROUP\\s+BY|ORDER\\s+BY|HAVING|LIMIT|OFFSET|UNION(?:\\s+ALL)?|VALUES|DISTINCT|RETURNING)(?![A-Za-z0-9_])',
    flags: 'g',
    color: 'blue',
    priority: 65,
    overrideSubRulesColor: true,
    groupPrefilterMask: LINE_MASK.UPPER_PAIR,
    prefilterMask: LINE_MASK.UPPER_PAIR,
    subRules: [
      {
        id: 'builtin-db-sql-ddl',
        pattern:
          '(?<![A-Za-z0-9_])(?:CREATE\\s+(?:TABLE|INDEX|VIEW|DATABASE)|ALTER\\s+TABLE|DROP\\s+(?:TABLE|INDEX|VIEW|DATABASE)|TRUNCATE(?:\\s+TABLE)?|EXPLAIN(?:\\s+ANALYZE)?|BEGIN|COMMIT|ROLLBACK|PRIMARY\\s+KEY|FOREIGN\\s+KEY|NOT\\s+NULL)(?![A-Za-z0-9_])',
        color: 'blue',
        priority: 65,
        prefilterMask: LINE_MASK.UPPER_PAIR
      }
    ]
  },
  {
    id: 'builtin-db-errors',
    name: '数据库错码与引擎异常',
    category: 'language',
    sample:
      'ORA-00942 | OB-00942 | ERROR 1045 (28000): | DETAIL: Key exists | [DM8] [-70089] | KingbaseES KBA-1001 | SQLITE_BUSY | DB::Exception',
    pattern: '',
    flags: 'g',
    color: 'red',
    priority: 96,
    prefilterAnyMask:
      LINE_MASK.UPPER_PAIR | LINE_MASK.LBRACKET | LINE_MASK.CJK | LINE_MASK.COLON,
    subRules: [
      {
        id: 'builtin-db-code-fatal',
        pattern:
          '\\b(?:ORA|TNS|PLS|RMAN|OB)-\\d{4,5}\\b|\\bERROR\\s+\\d{4,5}\\s+\\([0-9A-Z]{5}\\):|(?<=^|\\s)(?:ERROR|FATAL|PANIC):|\\bKBA-\\d{4,6}\\b',
        color: 'red',
        priority: 96,
        bold: true,
        prefilterMask: LINE_MASK.UPPER_PAIR,
        prefilterAnyMask: LINE_MASK.DASH | LINE_MASK.COLON,
        prefilter: (s) =>
          s.includes('-') || s.includes('ERROR:') || s.includes('FATAL:') || s.includes('PANIC:') || s.includes('ERROR ')
      },
      {
        id: 'builtin-db-pg-hint',
        pattern: '(?<=^|\\s)(?:DETAIL|HINT|CONTEXT|STATEMENT):',
        color: 'amber',
        priority: 96,
        prefilterMask: LINE_MASK.UPPER_PAIR | LINE_MASK.COLON,
        prefilter: (s) =>
          s.includes('DETAIL:') ||
          s.includes('HINT:') ||
          s.includes('CONTEXT:') ||
          s.includes('STATEMENT:')
      },
      {
        id: 'builtin-db-dm8',
        pattern: '第\\s*\\d+\\s*行附近出现错误\\[-\\d{4,5}\\]|\\[-\\d{4,5}\\](?::|\\s|$)',
        color: 'red',
        priority: 96,
        bold: true,
        prefilterMask: LINE_MASK.LBRACKET | LINE_MASK.RBRACKET | LINE_MASK.DASH | LINE_MASK.DIGIT
      },
      {
        id: 'builtin-db-redis-mongo-sqlite',
        pattern:
          '\\b(?:WRONGTYPE|NOSCRIPT|READONLY|NOAUTH|CLUSTERDOWN|MISCONF)\\b|\\bOOM command not allowed\\b|\\bMongo(?:Server|Network|BulkWrite)Error:(?:\\s*(?:E?\\d+|[A-Za-z0-9_]+))?|\\bSQLITE_(?:BUSY|LOCKED|CORRUPT|CONSTRAINT|READONLY|FULL|IOERR|NOMEM)\\b',
        color: 'red',
        priority: 96,
        prefilterMask: LINE_MASK.UPPER,
        prefilterAnyMask: LINE_MASK.UPPER_PAIR | LINE_MASK.COLON
      },
      {
        id: 'builtin-db-olap-es',
        pattern:
          '\\bCode:\\s*\\d+\\.\\s+DB::Exception:|(?<=\\()[A-Z][A-Z0-9_]{3,36}_(?:EXCEEDED|FAILED|ERROR|TIMEOUT|DENIED|LOCKED|CORRUPT|TABLE|DATABASE)(?=\\))|\\b(?:ClusterBlock|SearchPhaseExecution|IndexNotFound|CircuitBreaking|MasterNotDiscovered)Exception\\b',
        color: 'red',
        priority: 96,
        prefilterMask: LINE_MASK.UPPER | LINE_MASK.LOWER,
        prefilter: (s) =>
          s.includes('DB::Exception') || s.includes('_') || s.includes('Exception')
      },
      {
        id: 'builtin-db-tidb-es',
        pattern:
          '\\[[A-Za-z0-9_]+:[A-Za-z0-9_]+:Err[A-Z][A-Za-z0-9_]+\\]|\\b(?:index_not_found|circuit_breaking|search_phase_execution|cluster_block)_exception\\b|\\bSQLSTATE\\s+[0-9A-Z]{5}\\b|\\bTiDB Error\\s+\\d+\\b',
        color: 'red',
        priority: 96,
        prefilterAnyMask: LINE_MASK.UNDERSCORE | LINE_MASK.UPPER_PAIR,
        prefilter: (s) =>
          s.includes(':Err') ||
          s.includes('_exception') ||
          s.includes('SQLSTATE ') ||
          s.includes('TiDB Error')
      },
      {
        id: 'builtin-db-engine-tags',
        pattern: '\\[DM8\\]|\\bKingbaseES\\b|\\bTiKV\\b',
        color: 'cyan',
        priority: 96,
        prefilterMask: LINE_MASK.UPPER,
        prefilterAnyMask: LINE_MASK.LBRACKET | LINE_MASK.LOWER,
        prefilter: (s) => s.includes('[DM8]') || s.includes('KingbaseES') || s.includes('TiKV')
      }
    ]
  }
]
