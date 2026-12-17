import en from './locales/en'
import ko from './locales/ko'
import ja from './locales/ja'
import zhCN from './locales/zh-CN'
import zhTW from './locales/zh-TW'
import es from './locales/es'
import fr from './locales/fr'
import de from './locales/de'
import pt from './locales/pt'
import ru from './locales/ru'
import ar from './locales/ar'
import hi from './locales/hi'
import id from './locales/id'
import vi from './locales/vi'
import th from './locales/th'
import tr from './locales/tr'
import it from './locales/it'
import pl from './locales/pl'
import nl from './locales/nl'
import uk from './locales/uk'

export const catalogs = {
  en,
  ko,
  ja,
  'zh-CN': zhCN,
  'zh-TW': zhTW,
  es,
  fr,
  de,
  pt,
  ru,
  ar,
  hi,
  id,
  vi,
  th,
  tr,
  it,
  pl,
  nl,
  uk,
}

export type Locale = keyof typeof catalogs
export type Language = 'auto' | Locale
export type MessageKey = keyof typeof en

export const nativeNames: Record<Locale, string> = {
  'en': 'English',
  'ko': '한국어',
  'ja': '日本語',
  'zh-CN': '简体中文',
  'zh-TW': '繁體中文',
  'es': 'Español',
  'fr': 'Français',
  'de': 'Deutsch',
  'pt': 'Português',
  'ru': 'Русский',
  'ar': 'العربية',
  'hi': 'हिन्दी',
  'id': 'Bahasa Indonesia',
  'vi': 'Tiếng Việt',
  'th': 'ไทย',
  'tr': 'Türkçe',
  'it': 'Italiano',
  'pl': 'Polski',
  'nl': 'Nederlands',
  'uk': 'Українська',
}

function isLocale(value: unknown): value is Locale {
  return typeof value === 'string' && Object.prototype.hasOwnProperty.call(catalogs, value)
}

export function isLanguage(value: unknown): value is Language {
  return value === 'auto' || isLocale(value)
}

export function resolveLocale(language: unknown, hostLocale?: string): Locale {
  if (language !== 'auto' && language != null) return isLocale(language) ? language : 'en'
  const [base, ...tags] = (hostLocale ?? '').trim().toLowerCase().split(/[-_]/)
  if (base === 'zh') {
    // Region follows the optional script. Ignore extension and private-use subtags.
    const region = tags[0]?.length === 4 ? tags[1] : tags[0]
    return tags[0] === 'hant' || ['tw', 'hk', 'mo'].includes(region) ? 'zh-TW' : 'zh-CN'
  }
  return isLocale(base) ? base : 'en'
}

export function translate(locale: Locale, key: MessageKey, args: Record<string, string | number> = {}): string {
  return (catalogs[locale][key] ?? en[key]).replace(/\{(\w+)\}/g, (match, name) => String(args[name] ?? match))
}
