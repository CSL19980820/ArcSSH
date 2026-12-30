/**
 * 零外部重依赖的轻量中文全拼与首字母匹配引擎
 * 原理：利用标准中文拼音字典序锚点（覆盖 GB2312 一级 3,755 常用汉字）+ 运维/多音高频字补充映射表
 */

// 拼音标准排序边界表：[音节, 该音节在 zh-CN-u-co-pinyin 排序中的首个常用边界字]
const PINYIN_BOUNDARIES: ReadonlyArray<readonly [string, string]> = [
  ['a', '阿'], ['ai', '哎'], ['an', '安'], ['ang', '肮'], ['ao', '凹'],
  ['ba', '八'], ['bai', '白'], ['ban', '班'], ['bang', '帮'], ['bao', '包'],
  ['bei', '杯'], ['ben', '奔'], ['beng', '崩'], ['bi', '逼'], ['bian', '边'],
  ['biao', '标'], ['bie', '憋'], ['bin', '宾'], ['bing', '冰'], ['bo', '拨'],
  ['bu', '不'],
  ['ca', '擦'], ['cai', '猜'], ['can', '餐'], ['cang', '仓'], ['cao', '操'],
  ['ce', '册'], ['cen', '参'], ['ceng', '曾'], ['cha', '差'], ['chai', '拆'],
  ['chan', '搀'], ['chang', '昌'], ['chao', '超'], ['che', '车'], ['chen', '尘'],
  ['cheng', '称'], ['chi', '吃'], ['chong', '充'], ['chou', '抽'], ['chu', '出'],
  ['chua', '歘'], ['chuai', '揣'], ['chuan', '川'], ['chuang', '窗'], ['chui', '吹'],
  ['chun', '春'], ['chuo', '戳'], ['ci', '疵'], ['cong', '聪'], ['cou', '凑'],
  ['cu', '粗'], ['cuan', '蹿'], ['cui', '催'], ['cun', '村'], ['cuo', '搓'],
  ['da', '搭'], ['dai', '呆'], ['dan', '单'], ['dang', '当'], ['dao', '刀'],
  ['de', '得'], ['dei', '得'], ['deng', '灯'], ['di', '低'], ['dian', '颠'],
  ['diao', '刁'], ['die', '爹'], ['ding', '丁'], ['diu', '丢'], ['dong', '东'],
  ['dou', '都'], ['du', '督'], ['duan', '端'], ['dui', '堆'], ['dun', '吨'],
  ['duo', '多'],
  ['e', '阿'], ['ei', '诶'], ['en', '恩'], ['er', '儿'],
  ['fa', '发'], ['fan', '帆'], ['fang', '方'], ['fei', '飞'], ['fen', '分'],
  ['feng', '丰'], ['fo', '佛'], ['fou', '否'], ['fu', '夫'],
  ['ga', '嘎'], ['gai', '该'], ['gan', '干'], ['gang', '刚'], ['gao', '高'],
  ['ge', '哥'], ['gei', '给'], ['gen', '根'], ['geng', '耕'], ['gong', '工'],
  ['gou', '勾'], ['gu', '估'], ['gua', '瓜'], ['guai', '乖'], ['guan', '关'],
  ['guang', '光'], ['gui', '归'], ['gun', '滚'], ['guo', '锅'],
  ['ha', '哈'], ['hai', '孩'], ['han', '酣'], ['hang', '夯'], ['hao', '蒿'],
  ['he', '喝'], ['hei', '黑'], ['hen', '痕'], ['heng', '哼'], ['hong', '轰'],
  ['hou', '侯'], ['hu', '呼'], ['hua', '花'], ['huai', '怀'], ['huan', '欢'],
  ['huang', '荒'], ['hui', '灰'], ['hun', '昏'], ['huo', '豁'],
  ['ji', '机'], ['jia', '加'], ['jian', '奸'], ['jiang', '江'], ['jiao', '交'],
  ['jie', '阶'], ['jin', '巾'], ['jing', '京'], ['jiong', '炯'], ['jiu', '纠'],
  ['ju', '居'], ['juan', '捐'], ['jue', '撅'], ['jun', '军'],
  ['ka', '咖'], ['kai', '开'], ['kan', '刊'], ['kang', '康'], ['kao', '考'],
  ['ke', '科'], ['ken', '肯'], ['keng', '坑'], ['kong', '空'], ['kou', '抠'],
  ['ku', '枯'], ['kua', '夸'], ['kuai', '块'], ['kuan', '宽'], ['kuang', '筐'],
  ['kui', '亏'], ['kun', '昆'], ['kuo', '扩'],
  ['la', '拉'], ['lai', '来'], ['lan', '兰'], ['lang', '郎'], ['lao', '捞'],
  ['le', '乐'], ['lei', '勒'], ['leng', '棱'], ['li', '哩'], ['lia', '俩'],
  ['lian', '连'], ['liang', '良'], ['liao', '撩'], ['lie', '列'], ['lin', '林'],
  ['ling', '拎'], ['liu', '溜'], ['long', '龙'], ['lou', '搂'], ['lu', '噜'],
  ['lv', '驴'], ['luan', '峦'], ['lue', '掠'], ['lun', '抡'], ['luo', '罗'],
  ['ma', '妈'], ['mai', '埋'], ['man', '蛮'], ['mang', '忙'], ['mao', '猫'],
  ['me', '么'], ['mei', '没'], ['men', '门'], ['meng', '蒙'], ['mi', '咪'],
  ['mian', '眠'], ['miao', '苗'], ['mie', '咩'], ['min', '民'], ['ming', '名'],
  ['miu', '谬'], ['mo', '摸'], ['mou', '谋'], ['mu', '母'],
  ['na', '拿'], ['nai', '乃'], ['nan', '南'], ['nang', '囊'], ['nao', '挠'],
  ['ne', '呢'], ['nei', '内'], ['nen', '嫩'], ['neng', '能'], ['ni', '妮'],
  ['nian', '拈'], ['niang', '娘'], ['niao', '鸟'], ['nie', '捏'], ['nin', '您'],
  ['ning', '宁'], ['niu', '牛'], ['nong', '农'], ['nu', '奴'], ['nv', '女'],
  ['nuan', '暖'], ['nue', '虐'], ['nuo', '挪'],
  ['o', '哦'], ['ou', '欧'],
  ['pa', '趴'], ['pai', '拍'], ['pan', '攀'], ['pang', '乓'], ['pao', '抛'],
  ['pei', '胚'], ['pen', '喷'], ['peng', '烹'], ['pi', '批'], ['pian', '偏'],
  ['piao', '飘'], ['pie', '撇'], ['pin', '拼'], ['ping', '乒'], ['po', '坡'],
  ['pou', '剖'], ['pu', '扑'],
  ['qi', '七'], ['qia', '掐'], ['qian', '千'], ['qiang', '枪'], ['qiao', '敲'],
  ['qie', '切'], ['qin', '亲'], ['qing', '青'], ['qiong', '穷'], ['qiu', '丘'],
  ['qu', '区'], ['quan', '圈'], ['que', '缺'], ['qun', '群'],
  ['ran', '然'], ['rang', '嚷'], ['rao', '饶'], ['re', '惹'], ['ren', '人'],
  ['reng', '扔'], ['ri', '日'], ['rong', '容'], ['rou', '揉'], ['ru', '如'],
  ['ruan', '软'], ['rui', '蕊'], ['run', '润'], ['ruo', '若'],
  ['sa', '撒'], ['sai', '塞'], ['san', '三'], ['sang', '桑'], ['sao', '骚'],
  ['se', '色'], ['sen', '森'], ['seng', '僧'], ['sha', '杀'], ['shai', '筛'],
  ['shan', '山'], ['shang', '商'], ['shao', '烧'], ['she', '奢'], ['shen', '申'],
  ['sheng', '升'], ['shi', '失'], ['shou', '收'], ['shu', '书'], ['shua', '刷'],
  ['shuai', '衰'], ['shuan', '栓'], ['shuang', '双'], ['shui', '谁'], ['shun', '吮'],
  ['shuo', '说'], ['si', '丝'], ['song', '松'], ['sou', '搜'], ['su', '苏'],
  ['suan', '酸'], ['sui', '虽'], ['sun', '孙'], ['suo', '唆'],
  ['ta', '他'], ['tai', '胎'], ['tan', '坍'], ['tang', '汤'], ['tao', '掏'],
  ['te', '特'], ['teng', '疼'], ['ti', '梯'], ['tian', '天'], ['tiao', '挑'],
  ['tie', '贴'], ['ting', '厅'], ['tong', '通'], ['tou', '偷'], ['tu', '凸'],
  ['tuan', '湍'], ['tui', '推'], ['tun', '吞'], ['tuo', '托'],
  ['wa', '挖'], ['wai', '歪'], ['wan', '弯'], ['wang', '汪'], ['wei', '危'],
  ['wen', '温'], ['weng', '翁'], ['wo', '窝'], ['wu', '乌'],
  ['xi', '西'], ['xia', '瞎'], ['xian', '先'], ['xiang', '乡'], ['xiao', '肖'],
  ['xie', '些'], ['xin', '心'], ['xing', '星'], ['xiong', '兄'], ['xiu', '休'],
  ['xu', '虚'], ['xuan', '宣'], ['xue', '削'], ['xun', '勋'],
  ['ya', '压'], ['yan', '烟'], ['yang', '央'], ['yao', '妖'], ['ye', '耶'],
  ['yi', '一'], ['yin', '因'], ['ying', '应'], ['yo', '哟'], ['yong', '拥'],
  ['you', '优'], ['yu', '迂'], ['yuan', '冤'], ['yue', '约'], ['yun', '晕'],
  ['za', '匝'], ['zai', '灾'], ['zan', '咱'], ['zang', '脏'], ['zao', '遭'],
  ['ze', '责'], ['zei', '贼'], ['zen', '怎'], ['zeng', '增'], ['zha', '扎'],
  ['zhai', '斋'], ['zhan', '沾'], ['zhang', '张'], ['zhao', '招'], ['zhe', '遮'],
  ['zhen', '真'], ['zheng', '争'], ['zhi', '之'], ['zhong', '中'], ['zhou', '州'],
  ['zhu', '朱'], ['zhua', '抓'], ['zhuai', '拽'], ['zhuan', '专'], ['zhuang', '装'],
  ['zhui', '追'], ['zhun', '准'], ['zhuo', '桌'], ['zi', '资'], ['zong', '宗'],
  ['zou', '走'], ['zu', '租'], ['zuan', '钻'], ['zui', '嘴'], ['zun', '尊'],
  ['zuo', '作']
]

// 运维与主机名高频汉字及常见多音字精确覆盖表（优先命中，保证 100% 准确）
const POLYPHONE_AND_OPS_MAP: Record<string, string[]> = {
  核: ['he'], 心: ['xin'], 网: ['wang'], 关: ['guan'], 服: ['fu'], 务: ['wu'],
  器: ['qi'], 机: ['ji'], 房: ['fang'], 集: ['ji'], 群: ['qun'], 节: ['jie'],
  点: ['dian'], 生: ['sheng'], 产: ['chan'], 测: ['ce'], 试: ['shi'], 预: ['yu'],
  发: ['fa'], 灰: ['hui'], 度: ['du'], 跳: ['tiao'], 板: ['ban'], 堡: ['bao'],
  垒: ['lei'], 运: ['yun'], 维: ['wei'], 监: ['jian'], 控: ['kong'], 日: ['ri'],
  志: ['zhi'], 数: ['shu'], 据: ['ju'], 库: ['ku'], 主: ['zhu'], 备: ['bei'],
  从: ['cong'], 份: ['fen'], 容: ['rong'], 灾: ['zai'], 缓: ['huan'], 存: ['cun'],
  消: ['xiao'], 息: ['xi'], 队: ['dui'], 列: ['lie'], 负: ['fu'], 载: ['zai'],
  均: ['jun'], 衡: ['heng'], 代: ['dai'], 理: ['li'], 边: ['bian'], 缘: ['yuan'],
  计: ['ji'], 算: ['suan'], 储: ['chu'], 镜: ['jing'], 像: ['xiang'],
  仓: ['cang'], 构: ['gou'], 建: ['jian'], 部: ['bu'], 署: ['shu'], 审: ['shen'],
  华: ['hua'], 东: ['dong'], 西: ['xi'], 南: ['nan'], 北: ['bei'], 中: ['zhong'],
  上: ['shang'], 海: ['hai'], 京: ['jing'], 杭: ['hang'], 州: ['zhou'], 广: ['guang'],
  深: ['shen'], 圳: ['zhen'], 成: ['cheng'], 都: ['du', 'dou'], 重: ['chong', 'zhong'],
  庆: ['qing'], 香: ['xiang'], 港: ['gang'], 新: ['xin'], 加: ['jia'], 坡: ['po'],
  美: ['mei'], 欧: ['ou'], 洲: ['zhou'], 亚: ['ya'], 太: ['tai'], 本: ['ben'],
  阿: ['a'], 里: ['li'], 腾: ['teng'], 讯: ['xun'], 为: ['wei'], 云: ['yun'],
  达: ['da'], 梦: ['meng'], 金: ['jin'], 汉: ['han'], 武: ['wu'], 安: ['an'],
  长: ['chang', 'zhang'], 沙: ['sha'], 厦: ['xia'], 门: ['men'],
  行: ['hang', 'xing'], 传: ['chuan', 'zhuan'], 调: ['diao', 'tiao'],
  查: ['cha'], 参: ['can', 'shen'], 藏: ['cang', 'zang'], 率: ['lv', 'shuai'],
  秘: ['mi'], 钥: ['yao', 'yue'], 密: ['mi'], 盾: ['dun'], 防: ['fang'], 火: ['huo'],
  墙: ['qiang'], 路: ['lu'], 由: ['you'], 交: ['jiao'], 换: ['huan'], 内: ['nei'],
  外: ['wai'], 专: ['zhuan'], 线: ['xian'], 办: ['ban'], 公: ['gong'], 室: ['shi'],
  研: ['yan'], 户: ['hu'], 支: ['zhi'], 付: ['fu'], 订: ['ding'],
  单: ['dan'], 账: ['zhang'], 权: ['quan'], 限: ['xian'], 认: ['ren'],
  证: ['zheng'], 推: ['tui'], 荐: ['jian'], 搜: ['sou'], 索: ['suo'],
  法: ['fa'], 训: ['xun'], 练: ['lian'], 模: ['mo'], 型: ['xing']
}

const CJK_RE = /[\u4e00-\u9fff]/

let collator: Intl.Collator | null = null
let sortedBoundaries: Array<{ py: string; ch: string }> | null = null

function getSortedBoundaries() {
  if (sortedBoundaries && collator) return { collator, boundaries: sortedBoundaries }
  collator = new Intl.Collator('zh-CN-u-co-pinyin', { sensitivity: 'base' })
  sortedBoundaries = PINYIN_BOUNDARIES.map(([py, ch]) => ({ py, ch })).sort((a, b) =>
    collator!.compare(a.ch, b.ch)
  )
  return { collator, boundaries: sortedBoundaries }
}

const charPinyinCache = new Map<string, string[]>()

/** 获取单个汉字的可能拼音（无声调小写） */
export function getCharPinyins(ch: string): string[] {
  const cached = charPinyinCache.get(ch)
  if (cached) return cached

  const direct = POLYPHONE_AND_OPS_MAP[ch]
  if (direct) {
    charPinyinCache.set(ch, direct)
    return direct
  }
  if (!CJK_RE.test(ch)) {
    const res = [ch.toLowerCase()]
    charPinyinCache.set(ch, res)
    return res
  }

  const { collator: col, boundaries } = getSortedBoundaries()
  let lo = 0
  let hi = boundaries.length - 1
  let best = 0
  while (lo <= hi) {
    const mid = (lo + hi) >> 1
    const cmp = col.compare(ch, boundaries[mid].ch)
    if (cmp >= 0) {
      best = mid
      lo = mid + 1
    } else {
      hi = mid - 1
    }
  }
  const py = [boundaries[best].py]
  charPinyinCache.set(ch, py)
  return py
}

interface PinyinIndex {
  lower: string
  fullVariants: string[]
  initialVariants: string[]
}

const textIndexCache = new Map<string, PinyinIndex>()

function buildPinyinIndex(text: string): PinyinIndex {
  const cached = textIndexCache.get(text)
  if (cached) return cached

  const lower = text.toLowerCase()
  if (!CJK_RE.test(text)) {
    const idx = { lower, fullVariants: [lower], initialVariants: [lower] }
    if (textIndexCache.size > 4000) textIndexCache.clear()
    textIndexCache.set(text, idx)
    return idx
  }

  let fullList = ['']
  let initList = ['']

  for (const ch of text) {
    const pys = getCharPinyins(ch)
    if (pys.length === 1) {
      const py = pys[0]
      for (let i = 0; i < fullList.length; i++) {
        fullList[i] += py
        initList[i] += py[0] || ''
      }
      continue
    }
    const nextFull: string[] = []
    const nextInit: string[] = []
    for (const py of pys) {
      const first = py[0] || ''
      for (const acc of fullList) {
        if (nextFull.length < 16) nextFull.push(acc + py)
      }
      for (const acc of initList) {
        if (nextInit.length < 16) nextInit.push(acc + first)
      }
    }
    fullList = nextFull
    initList = nextInit
  }

  const idx = { lower, fullVariants: fullList, initialVariants: initList }
  if (textIndexCache.size > 4000) textIndexCache.clear()
  textIndexCache.set(text, idx)
  return idx
}

/** 空白分隔的搜索词不会跨字段命中。非中文字段无需重复保存拼音。 */
export function indexPinyinFields(fields: (string | undefined | null)[]): string {
  const tokens: string[] = []
  for (const field of fields) {
    if (!field) continue
    if (!CJK_RE.test(field)) {
      tokens.push(field.toLowerCase())
      continue
    }
    const idx = buildPinyinIndex(field)
    tokens.push(idx.lower, ...idx.fullVariants, ...idx.initialVariants)
  }
  return tokens.join('\n')
}

/** 获取文本的默认全拼与首字母串 */
export function toPinyinTokens(text: string): { full: string; initials: string } {
  const idx = buildPinyinIndex(text)
  return {
    full: idx.fullVariants[0] || idx.lower,
    initials: idx.initialVariants[0] || idx.lower
  }
}

/**
 * 判断候选文本是否命中搜索词（支持：原字子串、全拼子串、首字母子串、多词空格分词全部命中）
 */
export function matchPinyinQuery(text: string | undefined | null, query: string): boolean {
  const q = query.trim().toLowerCase()
  if (!q) return true
  if (!text) return false

  const idx = buildPinyinIndex(text)
  if (idx.lower.includes(q)) return true

  const parts = q.split(/\s+/).filter(Boolean)
  return parts.every((part) => {
    if (idx.lower.includes(part)) return true
    if (idx.fullVariants.some((v) => v.includes(part))) return true
    if (idx.initialVariants.some((v) => v.includes(part))) return true
    return false
  })
}

/**
 * 多字段组合匹配：任意一个字段集合命中所有空格分词即返回 true
 */
export function matchPinyinFields(
  fields: Array<string | undefined | null>,
  query: string
): boolean {
  const q = query.trim().toLowerCase()
  if (!q) return true
  const parts = q.split(/\s+/).filter(Boolean)
  const validFields = fields.filter((f): f is string => Boolean(f && f.trim()))
  if (validFields.length === 0) return false
  return parts.every((part) => validFields.some((f) => matchPinyinQuery(f, part)))
}
