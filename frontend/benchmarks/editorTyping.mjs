// 仓库根目录执行 node frontend/benchmarks/editorTyping.mjs。仅生成内存文本，基准源码取自本机 Git。
// 可追加对照提交和奇数轮次，例如 node frontend/benchmarks/editorTyping.mjs 0d6aaf2 31。
// 一次查询包括精确计数、光标附近定位、前 2048 个字符的可见结果、末项和回绕。
// 首次包含索引与必要的大小写转换，连续输入共用已转小写的文档。均不含防抖等待、布局、绘制和读写。
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { stripTypeScriptTypes } from 'node:module'
import * as current from '../src/components/sftp/editorSearchEngine.ts'

const baseline = process.argv[2] ?? '0d6aaf2'
const rounds = Number(process.argv[3] ?? 7)
assert.ok(Number.isSafeInteger(rounds) && rounds > 0 && rounds % 2 === 1, '轮次应为正奇数')
const source = execFileSync('git', ['show', baseline + ':frontend/src/components/sftp/editorSearchEngine.ts'], { encoding: 'utf8' })
const script = stripTypeScriptTypes(source).replace(/from '(@codemirror\/\w+)'/g, (_, name) => 'from ' + JSON.stringify(import.meta.resolve(name)))
const before = await import('data:text/javascript;base64,' + Buffer.from(script).toString('base64'))
console.log(process.version, baseline + ' → 工作区，预热两轮，' + rounds + ' 轮中位数，单位毫秒')

function compare(label, text, queries, { first = false, selection, wraps = 0, navigationOnly = false } = {}) {
  const engines = [before, current]
  const docs = engines.map(engine => engine.indexEditorText(text))
  for (const doc of docs) void doc.lowerText
  const samples = [[], []]
  let expected
  for (let r = -2; r < rounds; r++) {
    for (const i of r % 2 ? [1, 0] : [0, 1]) {
      // 仅测跳转时，每轮仍从全新的查找结果起步，避免复用上一轮的末页。
      const prepared = navigationOnly && queries.map(options => engines[i].createSearchNavigation(docs[i], options, selection))
      const start = performance.now()
      const input = first ? engines[i].indexEditorText(text) : docs[i]
      const stats = queries.map((options, k) => {
        const nav = prepared ? prepared[k] : engines[i].createSearchNavigation(input, options, selection)
        const index = nav.locate(0, 0, 'initial')
        const visible = nav.visible(0, 2048)
        const last = nav.total ? nav.at(nav.locate(text.length, text.length, 'prev')) : undefined
        const next = last && nav.locate(last.from, last.to, 'next')
        let cursor = last
        for (let n = 0; n < wraps && cursor; n++) {
          const firstMatch = nav.at(nav.locate(cursor.from, cursor.to, 'next'))
          cursor = nav.at(nav.locate(firstMatch.from, firstMatch.to, 'prev'))
        }
        return [nav.total, index, visible, last, next, cursor]
      })
      if (r >= 0) samples[i].push(performance.now() - start)
      if (expected === undefined) expected = stats
      assert.deepEqual(stats, expected)
    }
  }
  const medians = samples.map(values => values.sort((a, b) => a - b)[Math.floor(rounds / 2)])
  console.log(label, text.length, '字符，命中', expected.map(s => s[0]).join('/'),
    medians.map(ms => ms.toFixed(3)).join(' → '), (medians[0] / medians[1]).toFixed(2), '倍')
}

const fourMiB = 4 * 1024 * 1024
const repeated = 'A,'.repeat(fourMiB / 2)
const run = 'A'.repeat(fourMiB)
const log = Array.from({ length: 48000 }, (_, i) =>
  i + ' INFO request=' + (i * 61 % 65537) + ' service=api action=update latency=' + (i % 207) + 'ms\n').join('')
const typing = (...queries) => queries.map(query => ({ query }))
compare('首次查找，分隔字符', repeated, typing('a'), { first: true })
compare('连续输入，分隔字符', repeated, typing('a', 'a,', 'a,a', 'a,a,'))
compare('连续输入，同一字符', run, typing('a', 'aa', 'aaa', 'aaaa'))
compare('连续输入，变长日志', log, typing('i', 'in', 'inf', 'info'))
compare('多种间隔与大小写', log, typing('a', 'e', '1', 'latency=1'))
compare('无匹配', log, typing('missing'))
compare('全词与正则', log, [{ query: 'info', wholeWord: true }, { query: 'request=(\\d+)', isRegex: true }])
compare('全词', log, [{ query: 'info', wholeWord: true }])
compare('正则与分组', log, [{ query: 'request=(\\d+)', isRegex: true }])
const mixed = Array.from({ length: 48000 }, (_, i) =>
  i + ' 服务=' + (i % 3 ? 'Arc' : 'aRC') + ' 接口🙂 请求=' + (i * 61 % 65537) + ' 耗时=' + (i % 207) + 'ms\n').join('')
compare('中文混排，连续输入', mixed, typing('服', '服务', 'arc', '请求=1', '🙂'))
compare('中文混排，首次查找', mixed, typing('服务'), { first: true })
compare('128 个零散选区无匹配', log, [
  { query: 'missing', inSelectionOnly: true }, { query: 'miss[a-z]', isRegex: true, inSelectionOnly: true }
], { selection: Array.from({ length: 128 }, (_, i) => ({ from: i * 100, to: i * 100 + 20 })) })
compare('末项与首页往返 40 次', log, [{ query: 'request=(\\d+)', isRegex: true }], { wraps: 40 })
compare('仅测往返 40 次，不含建索引', log, [{ query: 'request=(\\d+)', isRegex: true }], { wraps: 40, navigationOnly: true })
const longTail = log.slice(0, 64000) + '.'.repeat(fourMiB)
compare('最后一次命中后仍有长尾', longTail, typing('request='))
