// The first 0.4 SDKs only export ContextFormed from the root entry.
import type { ContextFormed } from '@deepseek-ai/dsh-llm'
import type { MessageSource } from '@deepseek-ai/dsh-llm/types'
import { AUTHOR_SAVE_SOURCE, DRAFT_LENGTH_SOURCE, EDITOR_REQUEST_SOURCE, MEMORY_CATALOG_SOURCE } from './message-source-kinds'

export * from './message-source-kinds'

declare module '@deepseek-ai/dsh-llm/types' {
  interface MessageSourceMap {
    'plugin:webnovel-memory-catalog': { kind: typeof MEMORY_CATALOG_SOURCE } & ContextFormed
    'plugin:webnovel': { kind: typeof AUTHOR_SAVE_SOURCE; documentPath?: string } & ContextFormed
    'plugin:webnovel-editor': { kind: typeof EDITOR_REQUEST_SOURCE; requestId: string }
    'plugin:webnovel-draft-length': { kind: typeof DRAFT_LENGTH_SOURCE }
  }
}

export function isMemoryCatalogSource(source: MessageSource): boolean {
  if (source.kind === MEMORY_CATALOG_SOURCE) return true
  // Older sessions can contain the catalog in the combined runtime snapshot.
  return String(source.kind) === 'runtime-context' && 'form' in source && source.form === 'snapshot'
    && 'sections' in source && Array.isArray(source.sections)
    && source.sections.some(section => section?.name === 'webnovel.memory')
}
