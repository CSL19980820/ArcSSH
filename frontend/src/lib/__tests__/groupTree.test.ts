import { describe, expect, it } from 'vitest'
import { buildGroupTree, collectDescendantGroupIds } from '@/stores/hostsStore'
import type { Group, HostSummary } from '@/types/arcssh'

function group(id: string, parentId = '', sortOrder = 0): Group {
  return { id, name: id, parentId, sortOrder, createdAt: 0 }
}

function host(groupId: string): HostSummary {
  return { groupId } as HostSummary
}

describe('主机分组', () => {
  it('只按同级顺序和名称排序，区分直属与全部主机数', () => {
    const groups = [
      group('leaf', 'a'), group('b', 'root'), group('a', 'root'),
      group('other', '', 1), group('root'), group('first', 'root', -1)
    ]
    const roots = buildGroupTree(groups, ['leaf', 'leaf', 'a', 'root', 'missing', ''].map(host))
    expect(roots.map((n) => n.group.id)).toEqual(['root', 'other'])
    const root = roots[0]
    expect(root).toMatchObject({ depth: 0, directHostCount: 1, totalHostCount: 4 })
    expect(root.children.map((n) => n.group.id)).toEqual(['first', 'a', 'b'])
    expect(root.children[1]).toMatchObject({ depth: 1, directHostCount: 1, totalHostCount: 3 })
    expect(root.children[1].children[0]).toMatchObject({ depth: 2, directHostCount: 2, totalHostCount: 2 })
    expect(root.group).toBe(groups[4])
    expect(collectDescendantGroupIds(groups, 'a')).toEqual(new Set(['a', 'leaf']))
  })

  it('保留悬空父组的子树，将循环引用及指向循环的分组分别放在顶层', () => {
    const groups = [
      group('a', 'b'), group('b', 'a'), group('c', 'a'), group('d', 'c'),
      group('self', 'self'), group('orphan', 'missing'), group('child', 'orphan')
    ]
    const roots = buildGroupTree(groups, groups.map((g) => host(g.id)))
    expect(roots.map((n) => n.group.id)).toEqual(['a', 'b', 'c', 'd', 'orphan', 'self'])
    for (const node of roots) {
      expect(node.depth).toBe(0)
      expect(node.totalHostCount).toBe(node.group.id === 'orphan' ? 2 : 1)
      expect(node.children.map((n) => n.group.id)).toEqual(node.group.id === 'orphan' ? ['child'] : [])
    }
    expect(collectDescendantGroupIds(groups, 'a')).toEqual(new Set(['a', 'b', 'c', 'd']))
    expect(collectDescendantGroupIds(groups, 'missing')).toEqual(new Set(['missing', 'orphan', 'child']))
    expect(collectDescendantGroupIds(groups, 'self')).toEqual(new Set(['self']))
    expect(collectDescendantGroupIds([], 'empty')).toEqual(new Set(['empty']))
  })

  it('逆序嵌套组只需线性读取父级，不随层数反复追溯', () => {
    const size = 1200
    let reads = 0
    const groups = Array.from({ length: size }, (_, i) => ({
      ...group(String(i)),
      get parentId() {
        reads++
        return i ? String(i - 1) : ''
      }
    })).reverse()
    const roots = buildGroupTree(groups, groups.map((g) => host(g.id)))
    expect(roots).toHaveLength(1)
    expect(roots[0].totalHostCount).toBe(size)
    let leaf = roots[0]
    while (leaf.children.length) leaf = leaf.children[0]
    expect(leaf.depth).toBe(size - 1)
    expect(leaf.totalHostCount).toBe(1)
    expect(reads).toBeLessThanOrEqual(size * 2)
    reads = 0
    expect(collectDescendantGroupIds(groups, '0').size).toBe(size)
    expect(reads).toBeLessThanOrEqual(size * 2)
  })
})
