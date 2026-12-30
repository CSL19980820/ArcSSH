/** 只处理界面展示。连接、编辑和用户主动复制仍使用原始地址。 */
export function formatHostAddress(host: string, port: number | undefined, masked: boolean): string {
  let display = host
  if (masked) {
    const ipv4 = /^(\d{1,3})\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.exec(host)
    display = ipv4 ? `${ipv4[1]}.***.***.***` : host.length > 4 ? `${host.slice(0, 2)}***` : '****'
  }
  if (port === undefined) return display
  if (!masked && host.includes(':') && !host.startsWith('[')) display = `[${host}]`
  return `${display}:${masked ? '***' : port}`
}
