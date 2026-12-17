import { Fragment, type ReactNode } from 'react'

function renderInline(text: string) {
  const parts = text.split(/(\*\*[^*]+\*\*|`[^`]+`)/g)
  return parts.map((part, index) => {
    if (part.startsWith('**') && part.endsWith('**')) {
      return <strong key={index}>{part.slice(2, -2)}</strong>
    }
    if (part.startsWith('`') && part.endsWith('`')) {
      return (
        <code
          key={index}
          className="rounded bg-muted px-1 py-0.5 font-mono text-[0.8em] text-foreground"
        >
          {part.slice(1, -1)}
        </code>
      )
    }
    return <Fragment key={index}>{part}</Fragment>
  })
}

export function Markdown({ content }: { content: string }) {
  const lines = content.split(/\r?\n/)
  const blocks: ReactNode[] = []
  let list: string[] = []
  let listKey = 0

  const flushList = () => {
    if (list.length === 0) return
    blocks.push(
      <ul key={`ul-${listKey++}`} className="my-2 list-disc space-y-1 pl-5 text-muted-foreground">
        {list.map((item, index) => (
          <li key={index}>{renderInline(item)}</li>
        ))}
      </ul>,
    )
    list = []
  }

  lines.forEach((raw, index) => {
    const line = raw.trim()
    if (!line) {
      flushList()
      return
    }
    if (line.startsWith('- ')) {
      list.push(line.slice(2))
      return
    }
    flushList()
    if (line.startsWith('### ')) {
      blocks.push(
        <h3 key={index} className="mt-4 text-sm font-semibold">
          {renderInline(line.slice(4))}
        </h3>,
      )
    } else if (line.startsWith('## ')) {
      blocks.push(
        <h2
          key={index}
          className="mt-5 mb-1 text-xs font-semibold tracking-wide text-muted-foreground uppercase"
        >
          {renderInline(line.slice(3))}
        </h2>,
      )
    } else if (line.startsWith('# ')) {
      blocks.push(
        <h1 key={index} className="text-lg font-semibold tracking-tight">
          {renderInline(line.slice(2))}
        </h1>,
      )
    } else {
      blocks.push(
        <p key={index} className="text-sm leading-relaxed text-muted-foreground">
          {renderInline(line)}
        </p>,
      )
    }
  })
  flushList()

  return <div className="space-y-1">{blocks}</div>
}
