import * as React from 'react'
import type { DraftReviewStatus, FileRef } from '../../study/types'
import { useStudy } from '../hooks'
import { IconReview } from '../icons'
import { ContextMenu } from './Menu'

export function DraftReviewMenu({ sessionId, candidate, refresh, busy, confirm, ...menu }: React.ComponentProps<typeof ContextMenu> & {
  sessionId: string; candidate?: { ref: FileRef; hash: string }; refresh: number; busy: boolean; confirm: () => void
}) {
  const check = useStudy<DraftReviewStatus>(sessionId, candidate ? 'draft-review-status' : null, candidate, refresh)
  if (!candidate) return <ContextMenu {...menu} />
  const eligible = !check.loading && !check.error && check.value?.eligible === true
  const reason = check.loading ? '正在核对同章稿件版本…' : check.error || !check.value ? '暂时无法核对稿件版本，请重新打开菜单'
    : check.value.eligible ? undefined : check.value.reason
  const review = { id: 'draft-review', items: [
    { id: 'submit-draft', icon: IconReview, label: '保存并送审…', disabled: busy || !eligible, run: confirm },
  ] }
  const [edit, ...other] = menu.sections
  return <ContextMenu {...menu} sections={edit ? [edit, review, ...other] : [review]}
    notice={reason ? { item: 'submit-draft', text: reason } : undefined} />
}
