(() => {
  'use strict'

  const root = document.querySelector('[data-meta-callback-platform]')
  const title = document.querySelector('#callback-title')
  const message = document.querySelector('#callback-message')
  const returnLink = document.querySelector('#callback-return')
  const platform = root?.dataset.metaCallbackPlatform
  const params = new URLSearchParams(window.location.search)
  const code = params.get('code')
  const oauthState = params.get('state')
  const providerError = params.get('error')
  window.history.replaceState({}, document.title, window.location.pathname)

  function finish(heading, text, success = false) {
    title.textContent = heading
    message.textContent = text
    returnLink.hidden = false
    returnLink.className = success
      ? 'button button-primary button-block callback-return'
      : 'button button-secondary button-block callback-return'
  }

  async function readJson(response) {
    try { return await response.json() } catch { return {} }
  }

  async function completeAuthorization() {
    if (!['instagram', 'facebook'].includes(platform)) {
      finish('Invalid authorization page', 'Return to the console and restart authorization.')
      return
    }
    if (providerError || !code || code.length > 4096 || !oauthState || oauthState.length > 512) {
      finish('Authorization incomplete', 'Authorization was canceled or left unfinished. Return to the console and try again.')
      return
    }

    let initialResponse
    try {
      initialResponse = await fetch('/admin/api/meta', { credentials: 'same-origin' })
    } catch {
      finish('Connection unavailable', 'Return to the console and try again later.')
      return
    }
    const initial = await readJson(initialResponse)
    if (initialResponse.status === 401) {
      finish('Sign in again', 'Your admin session expired. Sign in and restart authorization.')
      return
    }
    if (!initialResponse.ok || typeof initial.csrf !== 'string' || !initial.csrf) {
      finish('Unable to verify authorization', 'Return to the console and restart authorization.')
      return
    }

    let response
    try {
      response = await fetch('/admin/api/meta', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ action: 'complete-oauth', platform, code, state: oauthState, csrf: initial.csrf })
      })
    } catch {
      finish('Connection unavailable', 'Return to the console and try again later.')
      return
    }
    await readJson(response)
    if (response.status === 401) {
      finish('Sign in again', 'Your admin session expired. Sign in and restart authorization.')
      return
    }
    if (!response.ok) {
      finish('Authorization failed', 'The authorization details may have expired or already been used. Return to the console and start again.')
      return
    }
    finish(
      'Authorization complete',
      platform === 'facebook' ? 'Return to the console and select the Facebook Page to connect.' : 'Instagram professional account connected.',
      true
    )
  }

  completeAuthorization()
})()
