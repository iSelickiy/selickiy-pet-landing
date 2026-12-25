'use client'

import { useEffect, useRef, useState } from 'react'
import { Warning, X } from '@phosphor-icons/react'
import Button from '@/components/ui/Button'
import type { McpToolDto } from '@/lib/mcp/types'
import { apiFetch, getErrorMessage } from './api'
import Badge from './Badge'
import {
  getToolInputFields,
  getToolTestErrorHint,
  parseToolArguments,
  summarizeToolTestResponse,
  type ToolTestDisplayResult,
} from './helpers'

export default function ToolTestModal({
  integrationId,
  tool,
  onClose,
}: {
  integrationId: string
  tool: McpToolDto
  onClose: () => void
}) {
  const dialogRef = useRef<HTMLDialogElement>(null)
  const confirmRunRef = useRef<HTMLButtonElement>(null)
  const [argsText, setArgsText] = useState('{}')
  const [jsonError, setJsonError] = useState<string | null>(null)
  const [confirmStep, setConfirmStep] = useState(false)
  const [busy, setBusy] = useState(false)
  const [runError, setRunError] = useState<string | null>(null)
  const [resultView, setResultView] = useState<ToolTestDisplayResult | null>(null)

  useEffect(() => {
    const dialog = dialogRef.current
    if (dialog && !dialog.open) dialog.showModal()
  }, [])

  useEffect(() => {
    if (confirmStep) {
      confirmRunRef.current?.focus()
    }
  }, [confirmStep])

  const fields = getToolInputFields(tool.inputSchema, 10)
  const properties = tool.inputSchema && typeof tool.inputSchema.properties === 'object' && tool.inputSchema.properties !== null
    ? Object.keys(tool.inputSchema.properties as Record<string, unknown>)
    : []
  const extraFieldsCount = Math.max(0, properties.length - fields.length)

  const closeModal = () => {
    if (busy) return
    try {
      dialogRef.current?.close()
    } catch {
      // Диалог и так закроется при размонтировании
    }
    onClose()
  }

  const executeTool = async () => {
    const parsed = parseToolArguments(argsText)
    if (!parsed.ok) {
      setJsonError(parsed.error)
      setConfirmStep(false)
      return
    }
    setJsonError(null)
    setRunError(null)
    setConfirmStep(false)
    setBusy(true)
    try {
      const data = await apiFetch<unknown>(`/api/admin/mcp/integrations/${encodeURIComponent(integrationId)}/tools/test-call`, {
        method: 'POST',
        body: { toolName: tool.name, arguments: parsed.value },
        fallbackMessage: 'Не удалось выполнить тестовый вызов ручки',
      })
      setResultView(summarizeToolTestResponse(data))
    } catch (caught) {
      setResultView(null)
      setRunError(getErrorMessage(caught, 'Не удалось выполнить тестовый вызов ручки'))
    } finally {
      setBusy(false)
    }
  }

  const handleRunClick = () => {
    const parsed = parseToolArguments(argsText)
    if (!parsed.ok) {
      setJsonError(parsed.error)
      return
    }
    setJsonError(null)
    if (!tool.isReadOnly && !confirmStep) {
      setConfirmStep(true)
      return
    }
    void executeTool()
  }

  return (
    <dialog
      ref={dialogRef}
      aria-labelledby="tool-test-modal-title"
      onCancel={(event) => {
        event.preventDefault()
        closeModal()
      }}
      className="m-auto max-h-[90vh] w-[min(94vw,720px)] overflow-y-auto rounded-2xl border border-slate-200 bg-white p-0 shadow-2xl backdrop:bg-slate-950/55"
    >
      <div className="space-y-4 p-5 sm:p-6">
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0 space-y-1.5">
            <div className="flex flex-wrap items-center gap-2">
              <Badge tone={tool.isReadOnly ? 'emerald' : 'amber'}>{tool.isReadOnly ? 'Чтение' : 'Изменение'}</Badge>
              {tool.title && <span className="text-xs font-medium text-slate-500">{tool.title}</span>}
            </div>
            <h2 id="tool-test-modal-title" className="break-all font-mono text-base font-semibold text-slate-950 sm:text-lg">{tool.name}</h2>
          </div>
          <button
            type="button"
            onClick={closeModal}
            disabled={busy}
            aria-label="Закрыть окно проверки ручки"
            className="focus-ring flex h-11 w-11 shrink-0 items-center justify-center rounded-xl text-slate-500 hover:bg-slate-100 disabled:opacity-50"
          >
            <X size={22} />
          </button>
        </div>

        <p className="text-sm leading-6 text-slate-600">{tool.description || 'Описание не предоставлено сервисом'}</p>

        {!tool.isReadOnly && (
          <div role="note" className="flex items-start gap-2.5 rounded-xl border border-amber-200 bg-amber-50 p-3 text-xs leading-5 text-amber-900">
            <Warning size={20} weight="fill" className="mt-0.5 shrink-0 text-amber-600" />
            <span>Эта ручка может изменять или удалять данные во внешнем сервисе. Если не уверены в последствиях — проверяйте на тестовых записях.</span>
          </div>
        )}

        <div className="space-y-1.5">
          <label htmlFor="tool-test-args" className="text-sm font-medium text-gray-700">Аргументы (JSON)</label>
          <textarea
            id="tool-test-args"
            className={`admin-textarea font-mono text-xs ${jsonError ? 'border-red-500' : ''}`}
            rows={8}
            spellCheck={false}
            value={argsText}
            aria-invalid={Boolean(jsonError)}
            aria-describedby={jsonError ? 'tool-test-args-error' : undefined}
            onChange={(e) => {
              setArgsText(e.target.value)
              if (jsonError) setJsonError(null)
              if (confirmStep) setConfirmStep(false)
            }}
            disabled={busy}
          />
          {jsonError && <p id="tool-test-args-error" role="alert" className="text-xs text-red-600">{jsonError}</p>}
        </div>

        <details className="rounded-xl border border-slate-200 bg-slate-50/70 px-3 py-2">
          <summary className="flex min-h-11 cursor-pointer items-center text-xs font-medium text-slate-800">
            Поля и описание аргументов (inputSchema)
          </summary>
          {fields.length === 0 ? (
            <p className="pb-2 text-xs text-slate-500">Схема не описывает отдельных полей — можно вызвать ручку с <code className="font-mono">{'{}'}</code>.</p>
          ) : (
            <ul className="space-y-2 pb-2 pt-1 text-xs">
              {fields.map((field) => (
                <li key={field.name} className="rounded-lg bg-white p-2.5">
                  <div className="flex flex-wrap items-center gap-2">
                    <code className="break-all font-mono font-semibold text-slate-900">{field.name}</code>
                    <span className="rounded bg-slate-100 px-1.5 py-0.5 font-mono text-[11px] text-slate-600">{field.type}</span>
                    <span className={`text-[11px] font-medium ${field.required ? 'text-red-600' : 'text-slate-500'}`}>
                      {field.required ? 'обязательное' : 'необязательное'}
                    </span>
                  </div>
                  {field.description && <p className="mt-1 leading-5 text-slate-600">{field.description}</p>}
                </li>
              ))}
              {extraFieldsCount > 0 && <li className="text-slate-500">И ещё полей: {extraFieldsCount} — полная схема в JSON-описании инструмента на upstream.</li>}
            </ul>
          )}
        </details>

        {confirmStep && (
          <div
            role="group"
            aria-labelledby="tool-test-confirm-title"
            aria-describedby="tool-test-confirm-desc"
            className="space-y-3 rounded-xl border border-amber-300 bg-amber-50 p-4"
          >
            <p id="tool-test-confirm-title" className="text-sm font-medium text-amber-950">Подтверждаете выполнение изменяющей ручки?</p>
            <p id="tool-test-confirm-desc" className="text-xs leading-5 text-amber-900">Действие будет реально выполнено во внешнем сервисе с указанными выше аргументами.</p>
            <div className="flex flex-wrap gap-2">
              <button
                ref={confirmRunRef}
                type="button"
                onClick={() => void executeTool()}
                disabled={busy}
                className="focus-ring inline-flex min-h-11 items-center justify-center gap-2 rounded-xl bg-red-600 px-4 py-2 text-sm font-medium text-white transition-colors hover:bg-red-700 focus:outline-none focus-visible:ring-3 focus-visible:ring-blue-200 disabled:cursor-not-allowed disabled:opacity-50"
              >
                Да, выполнить
              </button>
              <Button type="button" variant="secondary" onClick={() => setConfirmStep(false)} disabled={busy}>Отмена</Button>
            </div>
          </div>
        )}

        {runError && (
          <div role="alert" className="rounded-xl bg-red-50 p-3 text-sm text-red-700">{runError}</div>
        )}

        {resultView && (
          <div className="space-y-2.5" aria-live="polite">
            {resultView.ok ? (
              <p className="rounded-xl bg-emerald-50 px-3 py-2 text-sm font-medium text-emerald-700">
                Вызов выполнен успешно{typeof resultView.durationMs === 'number' ? ` · ${resultView.durationMs} мс` : ''}
              </p>
            ) : (
              <div role="alert" className="space-y-1.5 rounded-xl border border-red-200 bg-red-50 p-3 text-sm text-red-700">
                <p className="font-semibold">
                  Ручка вернула ошибку{typeof resultView.durationMs === 'number' ? ` · ${resultView.durationMs} мс` : ''}
                </p>
                {resultView.errorText && <p className="break-words whitespace-pre-wrap leading-6">{resultView.errorText}</p>}
                {resultView.kind && <p className="text-xs leading-5">{getToolTestErrorHint(resultView.kind)}</p>}
              </div>
            )}

            <div className="space-y-1.5">
              <p className="text-xs font-medium text-slate-600">
                {resultView.ok ? 'Результат ручки:' : 'Ответ ручки (текст):'}
              </p>
              <pre className="max-h-72 overflow-auto whitespace-pre-wrap break-words rounded-xl bg-slate-950 p-3 text-xs text-slate-100">{resultView.displayText}</pre>
            </div>

            <details className="rounded-xl border border-slate-200 bg-slate-50 px-3 py-2">
              <summary className="flex min-h-11 cursor-pointer items-center text-xs font-medium text-slate-700">Полный ответ JSON (для отладки)</summary>
              <pre className="mb-2 max-h-60 overflow-auto whitespace-pre-wrap break-words rounded-xl bg-slate-950 p-3 text-xs text-slate-100">{resultView.rawJsonText}</pre>
            </details>
          </div>
        )}

        <div className="flex flex-wrap justify-end gap-3 border-t border-slate-100 pt-4">
          <Button type="button" variant="secondary" onClick={closeModal} disabled={busy} className="shrink-0">Закрыть</Button>
          {!confirmStep && (
            <Button type="button" variant="primary" onClick={handleRunClick} disabled={busy} className="shrink-0">
              {busy ? 'Выполняем…' : 'Выполнить'}
            </Button>
          )}
        </div>
      </div>
    </dialog>
  )
}
