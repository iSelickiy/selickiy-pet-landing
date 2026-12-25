import type { UpstreamAuthScheme } from './types'

/**
 * CLIENT-SIDE FORM FILL HINTS ONLY.
 * Never imported by backend services, routes or DB logic.
 * Selecting a template only populates visible form fields; the saved record is a generic integration.
 * Never prefill third-party oauthClientId: «Войти через OAuth» uses OUR callback URL, which another
 * owner's OAuth app will not accept. Users either paste a ready token or enter their own client_id.
 */
export type OAuthFormTemplate = {
  key: string
  label: string
  helpText?: string
  helpUrl?: string
  tokenHelpUrl?: string
  tokenHelpLabel?: string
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
      'Заполняет адрес сервера, схему «OAuth» и адреса входа Яндекс Почты. Client ID и Client secret специально остаются пустыми. Самый простой путь: нажмите «Создать инструмент» (Client ID и Client secret можно не заполнять), а на открывшейся странице вставьте токен в открытый блок «Готовый токен доступа к сервису». Получить токен можно кнопкой на странице документации Яндекса (ссылка ниже). Для кнопки «Войти через OAuth» нужен свой Client ID из своего приложения на oauth.yandex.ru с нашим callback-адресом. Требуется подписка Яндекс 360.',
    helpUrl: 'https://yandex.ru/dev/yandex-360/mcp/ru/mail',
    tokenHelpUrl: 'https://oauth.yandex.ru/authorize?client_id=355734217047470d8064b5dbbf579fee&response_type=token',
    tokenHelpLabel: 'Получить готовый токен у Яндекса по официальной ссылке ↗',
    values: {
      name: 'Яндекс Почта',
      description: 'Поиск и чтение писем, черновики и метки',
      upstreamUrl: 'https://mcp.360.yandex.net/v1/mail/mcp',
      upstreamAuthScheme: 'OAuth',
      authorizeUrl: 'https://oauth.yandex.ru/authorize',
      tokenUrl: 'https://oauth.yandex.ru/token',
      upstreamScopes: '',
      userInfoUrl: 'https://login.yandex.ru/info?format=json',
      providerAccessUrl: 'https://id.yandex.ru/personal/data-access',
    },
  },
  {
    key: 'yandex-disk-oauth-fields',
    label: 'Подсказка: Яндекс Диск (заполнить поля)',
    helpText:
      'Заполняет адрес сервера, схему «OAuth» и адреса входа Яндекс Диска. Client ID и Client secret специально остаются пустыми. Самый простой путь: нажмите «Создать инструмент», а на открывшейся странице вставьте готовый токен в открытый блок «Готовый токен доступа к сервису» (получить его можно кнопкой на странице документации Яндекса ниже). Для «Войти через OAuth» укажите свой Client ID из своего OAuth-приложения. Требуется подписка Яндекс 360.',
    helpUrl: 'https://yandex.ru/dev/yandex-360/mcp/ru/disk',
    tokenHelpUrl: 'https://oauth.yandex.ru/authorize?client_id=da1cbaa895264f08a7f883ba39427032&response_type=token',
    tokenHelpLabel: 'Получить готовый токен у Яндекса по официальной ссылке ↗',
    values: {
      name: 'Яндекс Диск',
      description: 'Файлы и папки Яндекс Диска',
      upstreamUrl: 'https://mcp.360.yandex.net/v1/disk/mcp',
      upstreamAuthScheme: 'OAuth',
      authorizeUrl: 'https://oauth.yandex.ru/authorize',
      tokenUrl: 'https://oauth.yandex.ru/token',
      upstreamScopes: '',
      userInfoUrl: 'https://login.yandex.ru/info?format=json',
      providerAccessUrl: 'https://id.yandex.ru/personal/data-access',
    },
  },
]

export function getFormTemplateByKey(key: string): OAuthFormTemplate | undefined {
  return OAUTH_FORM_TEMPLATES.find((t) => t.key === key)
}
