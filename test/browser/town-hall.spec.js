import { expect, test } from '@playwright/test'

async function expectBeta(page) {
  const badge = page.locator('.top').getByText('Limited beta', { exact: true })
  await expect(badge).toBeVisible()
  await expect(badge).toBeInViewport({ ratio: 1 })
  expect(await page.locator('.top').evaluate(header => header.scrollWidth <= header.clientWidth)).toBe(true)
}

test('public privacy and terms links work before sign-in and keep the beta label in view', async ({ page }) => {
  const origin = 'http://127.0.0.1:4176'
  await page.setViewportSize({ width: 320, height: 568 })
  await page.goto(origin)
  await expect(page.getByRole('link', { name: 'Continue with Google' })).toBeVisible()
  for (const [label, path, title] of [
    ['Privacy Policy', '/privacy', 'Privacy Policy'],
    ['Terms', '/terms', 'Terms of Service']
  ]) {
    const link = page.getByRole('navigation', { name: 'Legal' }).getByRole('link', { name: label })
    await expect(link).toHaveAttribute('href', path)
    await expect(link).toBeInViewport({ ratio: 1 })
    const opened = page.waitForEvent('popup')
    await link.click()
    const policy = await opened
    await expect(policy).toHaveURL(origin + path)
    await expect(policy.getByRole('heading', { level: 1 })).toHaveText(title)
    await expect(policy.getByRole('link', { name: 'Back to app' })).toHaveAttribute('href', '/')
    await expect(policy.locator('a[href^="mailto:"]').first()).toBeVisible()
    await policy.getByRole('main').evaluate(el => { el.scrollTop = el.scrollHeight })
    await expectBeta(policy)
    expect(await policy.evaluate(() => document.body.scrollWidth <= window.innerWidth)).toBe(true)
    await policy.close()
  }
})

test('history opens without live access or a microphone prompt', async ({ page }) => {
  await syntheticMic(page)
  await page.goto('/')
  await expect(page.getByRole('button', { name: 'Start listening' })).toBeDisabled()
  await expect(page.locator('#session-status')).toBeHidden()
  await expectBeta(page)
  await expect(page.getByText(/sample|town hall/i)).toHaveCount(0)
  await page.getByRole('button', { name: 'Fact-check history' }).click()
  await expect(page.getByRole('dialog', { name: 'Fact-check history' })).toBeVisible()
  await expect(page.getByText('Your completed live checks will appear here.')).toBeVisible()
  await expect(page.getByRole('button', { name: 'Delete history' })).toBeHidden()
  expect(await page.evaluate(() => Boolean(window.testMicTrack))).toBe(false)
})

test('older local checks keep their dates and evidence after the upgrade', async ({ page }) => {
  let summaries = 0
  await page.route('**/history/summary', async route => {
    const { checks } = route.request().postDataJSON()
    expect(checks).toHaveLength(1)
    expect(Object.keys(checks[0]).sort()).toEqual(['excerpt', 'explanation', 'status'])
    summaries++
    await route.fulfill({ json: { summary: 'The available report backs the statement.' } })
  })
  await page.goto('/')
  await page.evaluate(async () => {
    await new Promise((resolve, reject) => {
      const request = indexedDB.open('factchecker', 1)
      request.onupgradeneeded = () => {
        const store = request.result.createObjectStore('checks', { autoIncrement: true })
        for (const i of [1, 2]) {
          store.add({
            heard: Date.UTC(2025, 0, 5, 10, i), excerpt: 'Claim ' + i,
            status: 'supported', explanation: 'Report ' + i + ' confirms this.', sources: []
          })
        }
      }
      request.onerror = () => reject(request.error)
      request.onsuccess = () => { request.result.close(); resolve() }
    })
  })
  await page.getByRole('button', { name: 'Fact-check history' }).click()
  const sessions = page.locator('.history-session > summary')
  await expect(sessions).toHaveCount(2)
  await expect(sessions.first().locator('time')).toHaveAttribute('datetime', '2025-01-05T10:02:00.000Z')
  await expect(page.locator('.session-summary')).toHaveText(Array(2).fill('The available report backs the statement.'))
  await expect(sessions.first()).not.toContainText('Report 2 confirms this.')
  await sessions.last().click()
  await expect(page.locator('#saved blockquote')).toHaveText('“Claim 1”')
  await expect(page.locator('#saved .card')).toContainText('Report 1 confirms this.')
  await page.reload()
  await page.getByRole('button', { name: 'Fact-check history' }).click()
  await expect(page.locator('.session-summary')).toHaveText(Array(2).fill('The available report backs the statement.'))
  expect(summaries).toBe(2)
})

test('local history pages by whole sessions newest first on a small phone', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 568 })
  await page.goto('/')
  await page.evaluate(async () => {
    const { saveLocalCheck } = await import('/local-history.js')
    const start = Date.UTC(2026, 2, 1)
    for (let i = 1; i <= 26; i++) {
      const heard = start + i * 1000
      const listening = new Date(heard).toISOString() + '/' + crypto.randomUUID()
      await saveLocalCheck({
        listening, position: 1, excerpt: 'Claim ' + i, heard, status: 'contradicted', explanation: 'Finding ' + i, sources: []
      })
      if (i === 2) await saveLocalCheck({
        listening, position: 2, excerpt: 'Another claim', heard, status: 'unclear', explanation: 'Too early.', sources: []
      })
    }
  })
  await page.getByRole('button', { name: 'Fact-check history' }).click()
  const saved = page.locator('.history-session > summary')
  await expect(saved).toHaveCount(25)
  await expect(saved.first()).toContainText('Summary unavailable')
  await saved.first().click()
  await expect(page.locator('#saved .card')).toContainText('Finding 26')
  await saved.first().click()
  await expect(saved.last()).toContainText('2 checks')
  await saved.last().click()
  await expect(page.locator('#saved .history-session[open] blockquote')).toHaveText(['“Another claim”', '“Claim 2”'])
  await saved.last().click()
  const more = page.getByRole('button', { name: 'Load earlier sessions' })
  await more.click()
  await expect(saved).toHaveCount(26)
  await saved.last().click()
  await expect(page.locator('#saved .card').last()).toContainText('Finding 1')
  await expect(more).toBeHidden()
  await expectBeta(page)
  const badge = await page.locator('.beta').boundingBox()
  expect((await page.getByRole('dialog').boundingBox()).y).toBeGreaterThanOrEqual(badge.y + badge.height)
  expect(await page.getByRole('dialog').evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true)
})

test('shows newest speech first and holds the reader’s place as checks arrive', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 390 })
  await syntheticMic(page)
  let socket
  await page.routeWebSocket('**/session?mode=live', route => {
    socket = route
    route.send(JSON.stringify({ type: 'ready' }))
  })
  const claim = (id, excerpt, interpretation) =>
    socket.send(JSON.stringify({ type: 'claim', id, excerpt, interpretation, atMs: Number(id) * 1000 }))
  const result = (id, status, explanation, sources = []) =>
    socket.send(JSON.stringify({ type: 'result', id, status, explanation, sources }))
  await page.goto('http://127.0.0.1:4175/')
  const history = page.getByRole('button', { name: 'Fact-check history' })
  await page.getByRole('button', { name: 'Start listening' }).click()
  await expect(page.getByText('Listening', { exact: true })).toBeVisible()
  await expect(history).toBeHidden()
  const activity = stage => socket.send(JSON.stringify({ type: 'activity', stage }))
  const copy = page.locator('#empty-copy')
  await expect(copy).toContainText('Waiting for speech')
  const progress = page.locator('#listening-progress')
  socket.send(JSON.stringify({ type: 'progress', seconds: 5, wordCount: 0, passages: 0 }))
  await expect(copy).toContainText('microphone is quiet')
  await expect(progress).toContainText('5s received · 0 words heard')
  activity('audio')
  await expect(copy).toContainText('Hearing audio')
  activity('brief')
  await expect(copy).toContainText('too short')
  activity('transcribing')
  await expect(copy).toContainText('Transcribing')
  activity('recovering')
  await expect(copy).toContainText('adjusted volume')
  activity('unheard')
  await expect(copy).toContainText('repeat the sentence')
  await expect(copy).not.toContainText('closer')
  activity('transcriptionFailed')
  await expect(copy).toContainText('Transcription failed')
  activity('noClaim')
  socket.send(JSON.stringify({ type: 'progress', seconds: 9, wordCount: 14, passages: 1 }))
  await expect(progress).toContainText('9s received · 14 words heard · 1 passage reviewed')
  await expect(copy).toContainText('No new public claim')
  await expect(page.locator('#cards .card')).toHaveCount(0)
  activity('listening')
  claim('1', 'The city opened 24 parks last year.')
  await expect(progress).toBeHidden()
  claim('2', 'The city has 54 schools.')
  claim('3', 'It grew faster.', 'The city grew faster than the county.')
  result('2', 'supported', 'The district lists 54 schools.')
  const cards = page.locator('#cards .card')
  await expect(cards.locator('blockquote')).toHaveText([/grew faster/, /54 schools/, /24 parks/])
  await expect(cards.nth(1)).toContainText('Supported')
  await expect(cards.first()).toContainText('Checking…')
  activity('brief')
  await expect(page.locator('#footnote')).toContainText('too short')
  activity('selecting')
  await expect(page.locator('#footnote')).toContainText('Looking for checkable claims')
  activity('listening')
  await expect(page.locator('#footnote')).not.toContainText('too short')

  const feed = page.getByRole('main')
  expect(await feed.evaluate(element => element.scrollTop)).toBe(0)
  await feed.evaluate(element => { element.scrollTop = element.scrollHeight })
  await expectBeta(page)
  const school = cards.filter({ hasText: '54 schools' })
  const priorTop = (await school.boundingBox()).y
  claim('4', 'This check will fail.')
  const jump = page.getByRole('button', { name: 'Jump to latest' })
  await expect(jump).toBeVisible()
  await expect(cards.first()).toContainText('will fail')
  await expect.poll(async () => Math.abs((await school.boundingBox()).y - priorTop)).toBeLessThan(2)
  result('3', 'unclear', 'The comparison year is missing.')
  await expect(cards.nth(1)).toContainText('Unclear')
  await expect.poll(async () => Math.abs((await school.boundingBox()).y - priorTop)).toBeLessThan(2)
  await jump.click()
  await expect.poll(() => feed.evaluate(element => element.scrollTop)).toBe(0)
  await expect(jump).toBeHidden()

  await page.getByRole('button', { name: 'Stop listening' }).click()
  await expect(page.getByText('Finishing checks', { exact: true })).toBeVisible()
  await expectBeta(page)
  const explanation = 'The city opened 12 parks.'
  const title = '市公园报告'
  result('1', 'contradicted', explanation, [{ title, url: 'https://city.example/parks', offset: explanation.length }])
  result('4', 'unavailable', 'Could not finish.')
  const recap = page.waitForRequest('**/history/summary')
  socket.send(JSON.stringify({ type: 'done' }))
  await expect(page.getByText('Session ended', { exact: true })).toBeVisible()
  await expectBeta(page)
  await expect(page.locator('#notice')).toBeHidden()
  expect((await recap).postDataJSON().checks[2].excerpt).toBe('The city grew faster than the county.')
  await expect(cards.locator('blockquote')).toHaveText([
    /will fail/, /grew faster/, /54 schools/, /24 parks/
  ])
  await expect(cards.last()).toContainText('Contradicted')
  await expect(cards.nth(1)).toContainText('Unclear')
  await expect(cards.nth(1)).toContainText('In context')
  await expect(cards.nth(1)).toContainText('The city grew faster than the county.')
  await expect(cards.getByRole('link')).toHaveCount(0)
  await expect(cards.last().locator('.domains')).toContainText('city.example')
  await expect(cards.last().locator('.brief')).toHaveText(explanation)
  await cards.last().locator('summary').click()
  await expect(cards.last().getByRole('link', { name: title })).toHaveAttribute('href', 'https://city.example/parks')

  const saved = page.getByRole('dialog').locator('.card')
  await history.click()
  const session = page.locator('.history-session > summary')
  await expect(session).toHaveCount(1)
  await expect(session).toContainText('3 checks')
  await expect(session).toContainText('1 supported')
  await expect(session).toContainText('1 contradicted')
  await expect(session).toContainText('1 unclear')
  await expect(session).toContainText('School counts matched records, but the city overstated park openings')
  await expect(session).not.toContainText('The city opened 12 parks.')
  await expect(session).not.toContainText('24 parks')
  await expect(session.locator('time')).toHaveAttribute('datetime', /^\d{4}-/)
  await expect(saved).toHaveCount(0)
  await session.click()
  await expect(saved.locator('blockquote')).toHaveText([/grew faster/, /54 schools/, /24 parks/])
  await expect(saved.last().locator('time')).toHaveAttribute('datetime', /^\d{4}-/)
  await expect(saved.last().locator('.brief')).toBeVisible()
  await expect(saved.last().locator('.brief')).toHaveText(explanation)
  await page.getByRole('button', { name: 'Back' }).click()
  await expect(cards).toHaveCount(4)
  await page.getByRole('button', { name: 'Clear session' }).click()
  await expect(cards).toHaveCount(0)
  await expect(page.getByRole('heading', { name: 'Live fact checks' })).toBeVisible()
  await page.reload()
  await history.click()
  await session.press('Enter')
  await expect(saved).toHaveCount(3)
  await expect(saved.first()).toContainText('The city grew faster than the county.')
  await expect(saved.first().locator('blockquote')).toHaveText('“It grew faster.”')
  await saved.last().locator('summary').click()
  await expect(saved.getByRole('link', { name: title })).toHaveAttribute('href', 'https://city.example/parks')
  page.once('dialog', dialog => dialog.dismiss())
  await page.getByRole('button', { name: 'Delete history' }).click()
  await expect(saved).toHaveCount(3)
  page.once('dialog', dialog => dialog.accept())
  await page.getByRole('button', { name: 'Delete history' }).click()
  await expect(saved).toHaveCount(0)
  await page.reload()
  await history.click()
  await expect(page.getByText('Your completed live checks will appear here.')).toBeVisible()
})

test('reports permission denial and lets the listener retry', async ({ page }) => {
  await page.addInitScript(() => {
    MediaDevices.prototype.getUserMedia = async () => {
      throw new DOMException('Permission denied', 'NotAllowedError')
    }
  })
  await page.goto('http://127.0.0.1:4175/')
  const start = page.getByRole('button', { name: 'Start listening' })
  await start.click()
  await expect(page.getByText(/Microphone permission was denied/)).toBeVisible()
  await expect(start).toBeEnabled()
})

test('a stalled audio worklet releases the mic without ever showing Listening', async ({ page }) => {
  await syntheticMic(page)
  await page.addInitScript(() => {
    window.AudioWorkletNode = class extends AudioWorkletNode {
      constructor(...args) {
        super(...args)
        this.port.close()
      }
    }
  })
  await page.goto('http://127.0.0.1:4175/')
  await page.getByRole('button', { name: 'Start listening' }).click()
  await expect.poll(() => page.evaluate(() => window.testMicTrack?.readyState)).toBe('live')
  await expect(page.locator('#session-status')).toHaveText('Starting')
  await expect(page.locator('#notice')).toContainText('No audio is reaching the app', { timeout: 9000 })
  await expect(page.locator('#session-status')).toBeHidden()
  await expect(page.getByRole('button', { name: 'Start listening' })).toBeEnabled()
  expect(await page.evaluate(() => window.testMicTrack.readyState)).toBe('ended')
})

async function syntheticMic(page) {
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'wakeLock', {
      value: {
        async request() {
          window.testScreenAwake = true
          return { async release() { window.testScreenAwake = false } }
        }
      }
    })
    MediaDevices.prototype.getUserMedia = async () => {
      const context = new AudioContext()
      const stream = context.createMediaStreamDestination()
      function speak(duration) {
        const tone = context.createOscillator()
        const gain = context.createGain()
        tone.connect(gain).connect(stream)
        gain.gain.setValueAtTime(0.2, context.currentTime)
        gain.gain.setValueAtTime(0, context.currentTime + duration)
        tone.start()
        tone.stop(context.currentTime + duration + 0.1)
      }
      if (!window.testSilent) speak(1.3)
      window.testFollowUp = () => speak(2.8)
      await context.resume()
      window.testMicTrack = stream.stream.getAudioTracks()[0]
      return stream.stream
    }
  })
}

test('sends synthetic mic audio through the worklet and releases the track on Stop', async ({ page }) => {
  await syntheticMic(page)
  await page.goto('http://127.0.0.1:4175/')
  await page.getByRole('button', { name: 'Start listening' }).click()
  await expect(page.getByText('Listening', { exact: true })).toBeVisible()
  const level = () => page.locator('#wave').evaluate(wave => Number(wave.style.getPropertyValue('--level')))
  await expect.poll(level).toBeGreaterThan(0.5)
  const card = page.locator('.card').first()
  await expect(card).toContainText('Checking…')
  expect(await page.evaluate(() => window.testMicTrack.readyState)).toBe('live')
  await expect.poll(() => page.evaluate(() => window.testScreenAwake)).toBe(true)

  await page.getByRole('button', { name: 'Stop listening' }).click()
  expect(await page.evaluate(() => window.testMicTrack.readyState)).toBe('ended')
  await expect.poll(() => page.evaluate(() => window.testScreenAwake)).toBe(false)
  await expect(card).toContainText('Supported')
  await card.locator('summary').click()
  await expect(card.getByRole('link', { name: 'U.S. House of Representatives' })).toBeVisible()
  await expect(page.getByText('Session ended', { exact: true })).toBeVisible()
  expect(await level()).toBe(0)
  // Keep the new session silent. Even a quick Stop can flush enough audio for a second check.
  await page.evaluate(() => { window.testSilent = true })
  await page.getByRole('button', { name: 'Start new session' }).click()
  await expect(page.getByText('Listening', { exact: true })).toBeVisible()
  await expect.poll(level).toBe(0.18)
  await expect(page.locator('#cards .card')).toHaveCount(0)
  await page.getByRole('button', { name: 'Stop listening' }).click()
  await page.getByRole('button', { name: 'Fact-check history' }).click()
  await expect(page.locator('.history-session')).toHaveCount(1)
  await page.locator('.history-session > summary').click()
  await expect(page.getByRole('dialog').locator('.card')).toContainText('435 seats')
})

test('Stop before a pause releases the microphone and still checks the final speech', async ({ page }) => {
  await syntheticMic(page)
  let frames = 0
  page.on('websocket', socket => socket.on('framesent', ({ payload }) => {
    if (typeof payload !== 'string') frames++
  }))
  await page.goto('http://127.0.0.1:4175/')
  await page.getByRole('button', { name: 'Start listening' }).click()
  await expect.poll(() => frames).toBeGreaterThanOrEqual(6)
  await expect(page.locator('.card')).toHaveCount(0)
  await page.getByRole('button', { name: 'Stop listening' }).click()
  expect(await page.evaluate(() => window.testMicTrack.readyState)).toBe('ended')
  await expect(page.locator('#session-status')).toHaveText('Finishing checks')
  await expect(page.locator('.card')).toContainText('Supported')
  await expect(page.locator('#session-status')).toHaveText('Session ended')
})

async function signIn(page, account) {
  await page.getByRole('link', { name: 'Continue with Google' }).click()
  await page.getByLabel('Test account').fill(account)
  await page.getByRole('button', { name: 'Continue' }).click()
  await expect(page.getByRole('button', { name: 'Start listening' })).toBeEnabled()
}

for (const signedIn of [false, true]) {
  const storage = signedIn ? 'account' : 'local'
  test('a follow-up keeps its own evidence in the feed and ' + storage + ' history', async ({ page }, info) => {
    let summaryRequests = 0
    page.on('request', request => {
      if (request.url().endsWith('/history/summary')) summaryRequests++
    })
    await page.setViewportSize({ width: 360, height: 740 })
    await syntheticMic(page)
    await page.goto(signedIn ? 'http://127.0.0.1:4176/' : 'http://127.0.0.1:4175/')
    if (signedIn) await signIn(page, 'follow-' + info.project.name)
    await page.getByRole('button', { name: 'Start listening' }).click()
    const cards = page.locator('#cards .card')
    await expect(cards.first()).toContainText('Supported', { timeout: 10000 })
    const first = await cards.first().textContent()
    await page.evaluate(() => window.testFollowUp())
    await expect(cards.first()).toContainText('Checking…', { timeout: 10000 })
    await expect(cards.first()).toContainText('All 435 House seats belong to one state.')
    await page.getByRole('button', { name: 'Stop listening' }).click()
    await expect(page.locator('#session-status')).toHaveText('Session ended')
    await expect(cards.last()).toHaveText(first)

    async function checkPair(pair) {
      await expect(pair).toHaveCount(2)
      await expect(pair.last()).toContainText('Supported')
      await expect(pair.first()).toContainText('Contradicted')
      await expect(pair.locator('blockquote')).toHaveText(['“All of them in one state.”', '“The House has 435 seats.”'])
      await expect(pair.first()).toContainText('Follow-up')
      await expect(pair.first()).toContainText('All 435 House seats belong to one state.')
      await pair.first().locator('summary').click()
      await expect(pair.first().getByRole('link')).toHaveAttribute('href', 'https://www.census.gov/')
    }
    await checkPair(cards)
    const recap = 'The House seat count was accurate, but the distribution was wrong.'
    // Read storage before the listener has ever opened history.
    await expect.poll(() => page.evaluate(async account => {
      const { items } = account
        ? await (await fetch('/history')).json()
        : await (await import('/local-history.js')).localHistoryPage(null, false)
      return items.find(item => item.position === 2)?.summary
    }, signedIn)).toBe(recap)
    await page.reload()
    await page.getByRole('button', { name: 'Fact-check history' }).click()
    const session = page.locator('.history-session > summary')
    await expect(session).toContainText(recap)
    expect(summaryRequests).toBe(signedIn ? 0 : 1)
    await session.click()
    await checkPair(page.locator('#saved .card'))
    expect(await page.getByRole('dialog').evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true)
  })
}

test('Google sign-in, opt-in capture, private history, fresh home and deletion', async ({ page }, info) => {
  const history = page.getByRole('button', { name: 'Fact-check history' })
  const logOut = page.getByRole('button', { name: 'Log out' })
  const home = page.getByRole('button', { name: 'Start listening' })
  const saved = page.getByRole('dialog').locator('.card')
  await syntheticMic(page)
  await page.goto('http://127.0.0.1:4176/')
  await signIn(page, info.project.name)
  await expectBeta(page)
  await expect(page.getByRole('navigation', { name: 'Legal' }).getByRole('link')).toHaveCount(2)
  expect(await page.evaluate(() => Boolean(window.testMicTrack))).toBe(false)
  await home.click()
  await expect(page.locator('#cards')).toContainText('Checking…', { timeout: 10000 })
  await page.getByRole('button', { name: 'Stop listening' }).click()
  await expect(page.locator('#cards')).toContainText('Supported')
  await logOut.click()
  await expect(page.getByRole('link', { name: 'Continue with Google' })).toBeVisible()
  await expect(history).toBeHidden()
  await expect(page.locator('.card')).toHaveCount(0)

  await signIn(page, 'other-' + info.project.name)
  await history.click()
  await expect(page.getByText('Your completed live checks will appear here.')).toBeVisible()
  await page.getByRole('button', { name: 'Back' }).click()
  await logOut.click()
  await signIn(page, info.project.name)
  await expect(page.locator('#cards .card')).toHaveCount(0)
  await history.click()
  const session = page.locator('.history-session > summary')
  await expect(session).toContainText('The legal size of the House matches the reported seat count.')
  await expect(session).not.toContainText('Federal law sets 435 full-voting seats.')
  await session.click()
  await expect(saved).toHaveCount(1)
  await expect(saved).toContainText('435 seats')
  await saved.locator('summary').click()
  await expect(saved.getByRole('link')).toHaveAttribute('href', /^https:\/\/www\.house\.gov\//)
  await saved.locator('summary').press('Enter')
  await expect(saved.getByRole('link')).toHaveCount(0)
  page.once('dialog', dialog => dialog.accept())
  await page.getByRole('button', { name: 'Delete history' }).click()
  await expect(saved).toHaveCount(0)
  await page.getByRole('button', { name: 'Back' }).click()
  await page.reload()
  await expect(home).toBeEnabled()
  await history.click()
  await expect(page.getByText('Your completed live checks will appear here.')).toBeVisible()
})

test('Google is the only sign-in option, with a retry after cancellation', async ({ page }) => {
  await page.goto('http://127.0.0.1:4176/')
  await expect(page.getByText('Continue with email')).toHaveCount(0)
  await expect(page.locator('#email-dialog')).toHaveCount(0)
  await page.getByRole('link', { name: 'Continue with Google' }).click()
  await page.getByRole('button', { name: 'Continue' }).click()
  await expect(page.locator('#notice')).toHaveText('Google sign-in didn’t finish. Please try again.')
  await expect(page.getByRole('button', { name: 'Start listening' })).toBeHidden()
  await expect(page).toHaveURL('http://127.0.0.1:4176/')
  for (const [width, height] of [[320, 568], [844, 390], [820, 1180], [1440, 900]]) {
    await page.setViewportSize({ width, height })
    await expectBeta(page)
    await expect(page.getByRole('link', { name: 'Continue with Google' })).toBeInViewport()
    expect(await page.evaluate(() => document.body.scrollWidth <= window.innerWidth)).toBe(true)
  }
})
