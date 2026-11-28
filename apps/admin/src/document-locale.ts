import { m } from '@/paraglide/messages.js'
import { getLocale } from '@/paraglide/runtime.js'

const title = m.app_title()
document.documentElement.lang = getLocale()
document.title = title

document.querySelector('meta[name="title"]')?.setAttribute('content', title)
document.querySelector('meta[name="description"]')?.setAttribute('content', m.app_description())

const loadingText = document.querySelector('#app-loading .app-loading__text')
if (loadingText) {
  loadingText.textContent = m.app_loading()
}
