import type { UpstreamAuthScheme } from './types'

/**
 * CLIENT-SIDE FORM FILL HINTS ONLY.
 * Never imported by backend services, routes or DB logic.
 * Selecting a template only populates visible form fields; the saved record is a generic integration.
 */
export type OAuthFormTemplate = {
  key: string
  label: string
  helpText?: string
  helpUrl?: string
  values: {
    name?: string
    description?: string
    upstreamUrl?: string
    upstreamAuthScheme?: UpstreamAuthScheme
    oauthClientId?: string
    authorizeUrl?: string
    tokenUrl?: string
    upstreamScopes?: string
    upstreamRedirectUri?: string
    userInfoUrl?: string
    extraAuthParams?: string
    providerAccessUrl?: string
  }
}

export const OAUTH_FORM_TEMPLATES: OAuthFormTemplate[] = [
  {
    key: 'manual',
    label: 'Заполнить вручную',
    values: {},
  },
  {
    key: 'yandex-mail-oauth-fields',
    label: 'Подсказка: Яндекс Почта (заполнить поля)',
    helpText:
      'Заполняет видимые поля настроек OAuth Яндекс Почты — после этого это обычное подключение, любое поле можно поменять. Для входа по коду вручную используется Redirect URI для ручного кода ниже; при своём OAuth-приложении Яндекса с возвратом на наш callback это поле можно очистить. Требуется подписка Яндекс 360.',
    helpUrl: 'https://yandex.ru/dev/yandex-360/mcp/ru/mail',
    values: {
      name: 'Яндекс Почта',
      description: 'Поиск и чтение писем, черновики и метки',
      upstreamUrl: 'https://mcp.360.yandex.net/v1/mail/mcp',
      upstreamAuthScheme: 'OAuth',
      oauthClientId: '355734217047470d8064b5dbbf579fee',
      authorizeUrl: 'https://oauth.yandex.ru/authorize',
      tokenUrl: 'https://oauth.yandex.ru/token',
      upstreamScopes: '',
      upstreamRedirectUri: 'https://oauth.yandex.ru/verification_code',
      userInfoUrl: 'https://login.yandex.ru/info?format=json',
      providerAccessUrl: 'https://id.yandex.ru/personal/data-access',
    },
  },
  {
    key: 'yandex-disk-oauth-fields',
    label: 'Подсказка: Яндекс Диск (заполнить поля)',
    helpText:
      'Заполняет поля настроек для официального MCP Яндекс Диска (публичные параметры из документации Яндекса). Требуется подписка Яндекс 360.',
    helpUrl: 'https://yandex.ru/dev/yandex-360/mcp/ru/disk',
    values: {
      name: 'Яндекс Диск',
      description: 'Файлы и папки Яндекс Диска',
      upstreamUrl: 'https://mcp.360.yandex.net/v1/disk/mcp',
      upstreamAuthScheme: 'OAuth',
      oauthClientId: 'da1cbaa895264f08a7f883ba39427032',
      authorizeUrl: 'https://oauth.yandex.ru/authorize',
      tokenUrl: 'https://oauth.yandex.ru/token',
      upstreamScopes: '',
      upstreamRedirectUri: 'https://oauth.yandex.ru/verification_code',
      userInfoUrl: 'https://login.yandex.ru/info?format=json',
      providerAccessUrl: 'https://id.yandex.ru/personal/data-access',
    },
  },
]

export function getFormTemplateByKey(key: string): OAuthFormTemplate | undefined {
  return OAUTH_FORM_TEMPLATES.find((t) => t.key === key)
}
