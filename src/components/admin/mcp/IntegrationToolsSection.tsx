'use client'

import { useState } from 'react'
import { Flask, MagnifyingGlass } from '@phosphor-icons/react'
import Button from '@/components/ui/Button'
import StatusMessage from '@/components/admin/StatusMessage'
import type { McpToolDto } from '@/lib/mcp/types'
import Badge from './Badge'
import ToolTestModal from './ToolTestModal'

type SectionNotice = { text: string; tone: 'success' | 'error' | 'info' }

export default function IntegrationToolsSection({
  integrationId,
  tools,
  savedTools,
  dirty,
  onChangeTools,
  onSaveTools,
  onSyncTools,
}: {
  integrationId: string
  tools: McpToolDto[]
  savedTools: McpToolDto[]
  dirty: boolean
  onChangeTools: (tools: McpToolDto[]) => void
  onSaveTools: () => Promise<{ ok: boolean; message?: string }>
  onSyncTools: () => Promise<{ ok: boolean; message: string }>
}) {
  const [filter, setFilter] = useState('')
  const [saving, setSaving] = useState(false)
  const [syncing, setSyncing] = useState(false)
  const [notice, setNotice] = useState<SectionNotice | null>(null)
  const [testingId, setTestingId] = useState<string | null>(null)

  const testingTool = tools.find((tool) => tool.id === testingId) ?? null
  const normalizedFilter = filter.trim().toLowerCase()
  const visibleTools = normalizedFilter
    ? tools.filter((tool) =>
      tool.name.toLowerCase().includes(normalizedFilter)
      || (tool.title ?? '').toLowerCase().includes(normalizedFilter)
      || tool.description.toLowerCase().includes(normalizedFilter),
    )
    : tools

  const enabledCount = tools.filter((tool) => tool.enabled).length
  const readCount = tools.filter((tool) => tool.isReadOnly).length

  const syncList = async () => {
    setSyncing(true)
    setNotice(null)
    try {
      const result = await onSyncTools()
      setNotice({
        text: result.ok && dirty
          ? `${result.message} Ваши несохранённые правки галочек оставлены поверх списка — нажмите «Сохранить изменения в ручках», чтобы применить их.`
          : result.message,
        tone: result.ok ? 'success' : 'error',
      })
    } catch (caught) {
      setNotice({ text: caught instanceof Error ? caught.message : 'Не удалось синхронизировать список ручек', tone: 'error' })
    } finally {
      setSyncing(false)
    }
  }

  const saveChanges = async () => {
    setSaving(true)
    setNotice(null)
    try {
      const result = await onSaveTools()
      if (result.ok) {
        setNotice({ text: 'Сохранено — изменения действуют сразу, даже для уже выданных токенов клиентов.', tone: 'success' })
      } else {
        setNotice({ text: result.message || 'Не удалось сохранить изменения в ручках — попробуйте ещё раз.', tone: 'error' })
      }
    } finally {
      setSaving(false)
    }
  }

  return (
    <section id="tools" className="admin-card scroll-mt-6 space-y-4" aria-labelledby="tools-title">
      <div className="flex flex-col justify-between gap-3 sm:flex-row sm:items-start">
        <div>
          <h2 id="tools-title" className="text-lg font-bold text-slate-950">2. Ручки внешнего MCP</h2>
          <p className="admin-card-description">Выберите, какие инструменты отдавать клиентам, и проверьте каждую ручку прямо из админки.</p>
        </div>
        <div className="flex flex-wrap gap-2">
          <Button type="button" variant="secondary" className="w-full sm:w-auto" onClick={() => void syncList()} disabled={syncing || saving}>
            {syncing ? 'Синхронизируем…' : 'Синхронизировать список'}
          </Button>
          <Button type="button" variant="primary" className="w-full sm:w-auto" onClick={() => void saveChanges()} disabled={!dirty || saving || syncing}>
            {saving ? 'Сохраняем…' : 'Сохранить изменения в ручках'}
          </Button>
        </div>
      </div>

      {dirty && (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-amber-200 bg-amber-50 px-3.5 py-2.5 text-xs text-amber-900">
          <span className="font-medium">Есть несохранённые изменения — они начнут работать только после нажатия «Сохранить изменения в ручках».</span>
          <Button type="button" variant="secondary" size="sm" onClick={() => onChangeTools(savedTools)} disabled={saving || syncing}>Сбросить несохранённые</Button>
        </div>
      )}

      {notice && (notice.tone === 'info'
        ? <p role="status" className="text-xs text-slate-600">{notice.text}</p>
        : <StatusMessage message={notice.text} tone={notice.tone} />)}

      {tools.length === 0 ? (
        <div className="space-y-3 rounded-2xl border border-dashed border-slate-300 bg-slate-50/60 p-6 text-center">
          <p className="text-sm font-medium text-slate-800">Ручки ещё не загружены. Подключите токен выше и нажмите «Синхронизировать список».</p>
          <p className="mx-auto max-w-xl text-xs leading-5 text-slate-500">
            Ручки приходят с внешнего MCP-сервера. По умолчанию включаются только ручки чтения, изменяющие ручки вы включаете сами галочками.
          </p>
          <Button type="button" variant="secondary" onClick={() => void syncList()} disabled={syncing}>
            {syncing ? 'Загружаем…' : 'Синхронизировать список'}
          </Button>
        </div>
      ) : (
        <>
          <div className="space-y-3 rounded-xl bg-slate-50 p-3 sm:p-4">
            <div className="flex flex-wrap items-end justify-between gap-3">
              <div className="w-full max-w-md">
                <label htmlFor="tools-filter-input" className="mb-1 flex items-center gap-1.5 text-xs font-medium text-slate-600"><MagnifyingGlass size={14} /> Фильтр по названию</label>
                <input
                  id="tools-filter-input"
                  type="search"
                  value={filter}
                  onChange={(e) => setFilter(e.target.value)}
                  placeholder="Найти ручку по названию…"
                  className="min-h-11 w-full rounded-xl border border-gray-300 bg-white px-3 py-2 text-sm text-slate-900 focus:border-blue-500 focus:outline-none focus:ring-2 focus:ring-blue-200"
                />
              </div>
              <div className="flex flex-wrap gap-2">
                <Button
                  type="button"
                  variant="secondary"
                  size="sm"
                  onClick={() => {
                    onChangeTools(tools.map((tool) => (tool.isReadOnly ? { ...tool, enabled: true } : tool)))
                    setNotice({ text: 'Все ручки чтения отмечены галочкой в списке — не забудьте сохранить изменения.', tone: 'info' })
                  }}
                >
                  Включить все чтения
                </Button>
                <Button
                  type="button"
                  variant="secondary"
                  size="sm"
                  onClick={() => {
                    onChangeTools(tools.map((tool) => ({ ...tool, enabled: false })))
                    setNotice({ text: 'Все галочки сняты в списке. Изменения вступят в силу после нажатия «Сохранить изменения в ручках».', tone: 'info' })
                  }}
                >
                  Выключить все
                </Button>
              </div>
            </div>
            <div className="flex flex-wrap justify-between gap-2 text-xs text-slate-500">
              <span>Включено: {enabledCount} из {tools.length} · чтение: {readCount}, изменения: {tools.length - readCount}</span>
              <span>Ручки чтения требуют scope <code className="font-mono">mcp:read</code>, изменения — <code className="font-mono">mcp:write</code>.</span>
            </div>
          </div>

          {visibleTools.length === 0 ? (
            <p className="rounded-xl bg-slate-50 p-4 text-center text-sm text-slate-500">По запросу «{filter}» ничего не найдено. Очистите фильтр выше.</p>
          ) : (
            <ul className="space-y-2">
              {visibleTools.map((tool) => (
                <li key={tool.id} className="rounded-xl border border-slate-200 p-3 transition-colors hover:border-slate-300 sm:p-4">
                  <div className="flex flex-col gap-3 lg:flex-row lg:items-center lg:justify-between">
                    <div className="min-w-0 flex-1 space-y-1.5">
                      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
                        <label className="flex min-h-11 cursor-pointer items-center gap-2 text-sm font-medium text-slate-700">
                          <input
                            type="checkbox"
                            checked={tool.enabled}
                            onChange={(e) => onChangeTools(tools.map((item) => (item.id === tool.id ? { ...item, enabled: e.target.checked } : item)))}
                            className="h-5 w-5 shrink-0 rounded border-slate-300 accent-blue-600"
                          />
                          Отдавать клиентам
                        </label>
                        <code className="break-all font-mono text-sm font-semibold text-slate-950">{tool.name}</code>
                        {tool.title && <span className="text-sm text-slate-600">{tool.title}</span>}
                      </div>
                      <div className="flex flex-wrap items-center gap-2 pl-0 sm:pl-7">
                        <Badge tone={tool.isReadOnly ? 'emerald' : 'amber'}>{tool.isReadOnly ? 'Чтение' : 'Изменение'}</Badge>
                        {tool.customized && <Badge tone="slate">Настроено вручную</Badge>}
                        <p className="w-full text-xs leading-5 text-slate-500">{tool.description || 'Описание не предоставлено сервисом'}</p>
                      </div>
                    </div>

                    <div className="flex flex-wrap items-center gap-2 lg:justify-end lg:pl-4">
                      <label htmlFor={`tool-kind-${tool.id}`} className="sr-only">Тип доступа для ручки {tool.name}</label>
                      <select
                        id={`tool-kind-${tool.id}`}
                        className="admin-select min-h-11"
                        style={{ width: 'auto', minWidth: '170px', maxWidth: '100%' }}
                        title="Какой scope нужен клиенту: Чтение = mcp:read, Изменение = mcp:write"
                        value={tool.isReadOnly ? 'read' : 'write'}
                        onChange={(e) => onChangeTools(tools.map((item) => (item.id === tool.id ? { ...item, isReadOnly: e.target.value === 'read' } : item)))}
                      >
                        <option value="read">Чтение</option>
                        <option value="write">Изменение</option>
                      </select>
                      <Button type="button" variant="secondary" className="shrink-0 whitespace-nowrap" onClick={() => setTestingId(tool.id)} disabled={saving || syncing}>
                        <Flask size={17} /> Проверить
                      </Button>
                    </div>
                  </div>
                </li>
              ))}
            </ul>
          )}

          <p className="text-xs leading-5 text-slate-500">
            По умолчанию ручки чтения включены, изменения выключены — отметьте нужные галочками и сохраните. При синхронизации ручки, которые вы уже настраивали вручную (метка «Настроено вручную»), сохраняют ваши галочки и тип доступа. Можно проверить («Проверить») любую ручку, даже выключенную для клиентов.
          </p>
        </>
      )}

      {testingTool && (
        <ToolTestModal integrationId={integrationId} tool={testingTool} onClose={() => setTestingId(null)} />
      )}
    </section>
  )
}
