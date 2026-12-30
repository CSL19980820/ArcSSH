import { describe, expect, it } from 'vitest'
import { joinLocal, localBaseName, localListing, localParentDir } from '@/components/sftp/localFiles'

describe('本机文件列表', () => {
  it.each([
    ['D:\\', 'D:\\', 'D:\\a', 'D:'],
    ['D:\\资料', 'D:\\', 'D:\\资料\\a', '资料'],
    ['\\\\files\\share', '\\\\files\\share', '\\\\files\\share\\a', 'share'],
    ['/', '/', '/a', '/'],
    ['/one/two', '/one', '/one/two/a', 'two'],
    ['/one\\two', '/', '/one\\two/a', 'one\\two']
  ])('根目录与父目录 %s', (dir, parent, child, title) => {
    expect(localParentDir(dir)).toBe(parent)
    expect(joinLocal(dir, 'a')).toBe(child)
    expect(localBaseName(dir)).toBe(title)
  })

  it('按列表原顺序返回可见选中项，支持缩小、扩大和替换筛选词', () => {
    const entries = ['报告-1', '报告-2', 'README', 'read.csv', '同名', '未发布'].map(name => ({
      name, path: '/' + name, isDir: name === '同名', size: 0, modTime: 0
    }))
    const listing = localListing(entries)
    const paths = new Set(['/read.csv', '/README', '/报告-2', '/不存在'])
    for (const text of ['r', 'Read', 'README', 'a', '报告', '报告-1', '同名', '未发布', '']) {
      const visible = entries.filter(item => item.name.toLowerCase().includes(text.toLowerCase()))
      expect(listing.filter(text)).toEqual(visible)
      expect(listing.selected(paths, text)).toEqual(visible.filter(item => paths.has(item.path)))
    }
  })

  it('重载后按路径重新定位，旧下标不能选中其他文件', () => {
    const files = ['a', 'b', 'c'].map(name => ({ name, path: '/' + name, isDir: false, size: 0, modTime: 0 }))
    const selected = new Set(['/b'])
    expect(localListing(files).selected(selected, '', 1)).toEqual([files[1]])
    const next = localListing(files.slice(1))
    expect(next.selected(selected, '', 1)).toEqual([files[1]])
    expect(next.selected(selected, 'c', 0)).toEqual([])
    expect(next.selected(new Set(['/a']), '', 0)).toEqual([])
  })
})
