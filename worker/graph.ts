import type { TLRecord } from '@tldraw/tlschema'

export function traceToRoot(nodeId: string, store: Record<string, TLRecord>) {
  const parentOf: Record<string, string> = {}
  for (const r of Object.values(store)) {
    const rec = r as any
    if (rec.typeName === 'binding' && rec.type === 'connection') {
      parentOf[rec.toId] = rec.fromId
    }
  }
  const branch: TLRecord[] = []
  let cur: string | undefined = nodeId
  while (cur) {
    const shape = store[cur]
    if (shape) branch.unshift(shape)
    cur = parentOf[cur]
  }
  return branch
}

export function buildMessages(branch: TLRecord[]) {
  return branch.flatMap(s => {
    const shape = s as any
    return [
      { role: 'user'      as const, content: shape.props?.node?.userMessage      as string },
      { role: 'assistant' as const, content: shape.props?.node?.assistantMessage as string },
    ]
  }).filter(m => m.content?.trim())
}