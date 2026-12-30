export async function copyText(v: string) {
  if (navigator.clipboard?.writeText) await navigator.clipboard.writeText(v)
  else {
    // HTTP intranet origins don't have the secure-context Clipboard API.
    const focus = document.activeElement as HTMLElement | null
    const field = document.createElement('textarea')
    field.readOnly = true
    field.value = v
    field.style.cssText = 'position:fixed;top:0;left:0;opacity:0;pointer-events:none'
    ;(document.querySelector('dialog[open]') ?? document.body).append(field)
    try {
      field.select()
      if (!document.execCommand('copy')) throw Error()
    } finally {
      field.remove()
      focus?.focus({ preventScroll: true })
    }
  }
}
