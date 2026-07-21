import type { Root, Table, Parent, RootContent } from 'mdast'
import type { MdxJsxFlowElement, MdxJsxAttribute } from 'mdast-util-mdx-jsx'

/**
 * remark-expandable-tables
 *
 * Long GFM tables dominate the page and force a lot of scrolling. This wraps
 * any table with MORE than TRIGGER body rows in a Fumadocs-registered
 * `<ExpandableTable>` client component. The component clips the table to a
 * fixed peek height (CSS max-height), fades + blurs the last visible row, and
 * shows a down-chevron toggle to reveal the rest.
 *
 * Emits a real `mdxJsxFlowElement` (same shape as remark-code-tabs) wrapping
 * the untouched `table` node, so GFM/Shiki rendering downstream is unaffected.
 * The row count is passed as a string attribute and coerced in the component.
 */

const TRIGGER = 8 // only collapse tables with strictly more body rows than this

function strAttr(name: string, value: string): MdxJsxAttribute {
  return { type: 'mdxJsxAttribute', name, value }
}

function processParent(parent: Parent): void {
  const kids = parent.children
  if (!Array.isArray(kids)) return
  for (let i = 0; i < kids.length; i++) {
    const node = kids[i]
    if (node && node.type === 'table') {
      const table = node as Table
      const bodyRows = table.children.length - 1 // minus the header row
      if (bodyRows > TRIGGER) {
        const wrapper: MdxJsxFlowElement = {
          type: 'mdxJsxFlowElement',
          name: 'ExpandableTable',
          attributes: [strAttr('rows', String(bodyRows))],
          children: [table],
        }
        kids[i] = wrapper as unknown as RootContent
      }
    } else if (node && Array.isArray((node as Parent).children)) {
      processParent(node as Parent)
    }
  }
}

export default function remarkExpandableTables() {
  return (tree: Root): void => {
    try {
      processParent(tree as unknown as Parent)
    } catch {
      // Never break the build on an unexpected tree shape.
    }
  }
}
