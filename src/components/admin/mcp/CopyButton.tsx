'use client'

import { useEffect, useRef, useState } from 'react'
import { Check, Copy } from '@phosphor-icons/react'
import Button from '@/components/ui/Button'
import { copyTextToClipboard } from './api'

export default function CopyButton({
  text,
  label = 'Копировать',
  variant = 'secondary',
  size = 'sm',
  className = '',
}: {
  text: string
  label?: string
  variant?: 'primary' | 'secondary'
  size?: 'sm' | 'md'
  className?: string
}) {
  const [feedback, setFeedback] = useState<'idle' | 'copied' | 'manual'>('idle')
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  useEffect(() => {
    return () => {
      if (timerRef.current) clearTimeout(timerRef.current)
    }
  }, [])

  const handleCopy = async () => {
    if (!text) return
    const ok = await copyTextToClipboard(text)
    setFeedback(ok ? 'copied' : 'manual')
    if (timerRef.current) clearTimeout(timerRef.current)
    timerRef.current = setTimeout(() => setFeedback('idle'), 2500)
  }

  return (
    <span className={`inline-flex flex-wrap items-center gap-2 ${className}`}>
      <Button type="button" variant={feedback === 'copied' ? 'primary' : variant} size={size} onClick={() => void handleCopy()}>
        {feedback === 'copied' ? <Check size={16} weight="bold" /> : <Copy size={16} />}
        {feedback === 'copied' ? 'Скопировано' : label}
      </Button>
      <span aria-live="polite" className={`text-xs ${feedback === 'manual' ? 'text-amber-700' : 'text-emerald-700'}`}>
        {feedback === 'copied' ? 'Скопировано в буфер обмена' : feedback === 'manual' ? 'Автокопирование недоступно — выделите текст и скопируйте вручную' : ''}
      </span>
    </span>
  )
}
