import { expect, test } from '@playwright/test'

test('keeps claims in speech order, preserves scroll and displays source links', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 480 })
  await page.goto('/')
  await expect(page.getByRole('button', { name: 'Start listening' })).toBeDisabled()
  await page.getByRole('button', { name: 'Try a sample town hall' }).click()

  const cards = page.locator('.card')
  await expect(cards.first()).toContainText('Checking…')
  await expect(cards.nth(1)).toContainText('Supported', { timeout: 9000 })
  await expect(cards.first()).toContainText('Checking…')

  const feed = page.getByRole('main')
  await feed.evaluate(element => { element.scrollTop = 0 })
  const jump = page.getByRole('button', { name: 'Jump to latest' })
  await expect(jump).toBeVisible()
  await expect.poll(() => feed.evaluate(element => element.scrollTop)).toBe(0)
  await jump.click()
  await expect.poll(() => feed.evaluate(element => element.scrollTop)).toBeGreaterThan(0)

  await expect(page.getByText('Session ended', { exact: true })).toBeVisible()
  await expect(cards.locator('blockquote')).toHaveText([
    /700,000 residents/, /federal minimum wage/, /435 seats/, /more people here/
  ])
  await expect(cards.first()).toContainText('Contradicted')
  await expect(cards.last()).toContainText('Unclear')
  await expect(cards.getByRole('link')).toHaveCount(0)
  await expect(cards.first().locator('.domains')).toContainText('census.gov')
  await expect(cards.first().locator('.brief')).toContainText('689,545')
  await cards.first().locator('summary').click()
  await expect(cards.first().getByRole('link', { name: 'U.S. Census Bureau' })).toHaveAttribute('href', /^https:\/\/www\.census\.gov\//)

  await page.getByRole('button', { name: 'Clear session' }).click()
  await expect(cards).toHaveCount(0)
  await expect(page.getByRole('heading', { name: 'Live fact checks' })).toBeVisible()
})

test('keeps accepted sample cards after Stop and clears the previous session', async ({ page }) => {
  await page.goto('/')
  await page.getByRole('button', { name: 'Try a sample town hall' }).click()
  const cards = page.locator('.card')
  await expect(cards.first()).toContainText('Checking…')
  await page.getByRole('button', { name: 'Stop sample' }).click()
  await expect(page.getByText('Finishing checks', { exact: true })).toBeVisible()
  await expect(cards.first()).toContainText('Contradicted', { timeout: 10000 })
  await expect(cards).toHaveCount(1)
  await expect(page.getByText('Session ended', { exact: true })).toBeVisible()

  await page.getByRole('button', { name: 'Replay sample' }).click()
  await expect(cards.first()).toContainText('Checking…')
  await expect(cards).toHaveCount(1)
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
      const tone = context.createOscillator()
      const gain = context.createGain()
      tone.connect(gain).connect(stream)
      gain.gain.setValueAtTime(0.2, context.currentTime)
      gain.gain.setValueAtTime(0, context.currentTime + 1.3)
      tone.start()
      tone.stop(context.currentTime + 1.4)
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

async function signIn(page, request, email) {
  await page.getByRole('button', { name: 'Continue with email' }).click()
  await page.getByLabel('Email address').fill(email)
  await page.getByRole('button', { name: 'Send code' }).click()
  await expect(page.getByLabel('Six-digit code')).toBeVisible()
  const message = await request.get('http://127.0.0.1:4177/?to=' + encodeURIComponent(email))
  expect(message.ok()).toBe(true)
  await page.getByLabel('Six-digit code').fill(await message.text())
  await page.getByRole('button', { name: 'Sign in', exact: true }).click()
  await expect(page.getByRole('button', { name: 'Start listening' })).toBeEnabled()
}

test('email sign-in, opt-in capture, private history, fresh home and deletion', async ({ page, request }, info) => {
  const email = info.project.name + '@example.test'
  const history = page.getByRole('button', { name: 'History', exact: true })
  const logOut = page.getByRole('button', { name: 'Log out' })
  const home = page.getByRole('button', { name: 'Start listening' })
  const saved = page.getByRole('dialog').locator('.card')
  await syntheticMic(page)
  await page.goto('http://127.0.0.1:4176/')
  await signIn(page, request, email)
  expect(await page.evaluate(() => Boolean(window.testMicTrack))).toBe(false)
  await home.click()
  await expect(page.locator('#cards')).toContainText('Checking…', { timeout: 10000 })
  await page.getByRole('button', { name: 'Stop listening' }).click()
  await expect(page.locator('#cards')).toContainText('Supported')
  await logOut.click()
  await expect(page.getByRole('link', { name: 'Continue with Google' })).toBeVisible()
  await expect(page.locator('.card')).toHaveCount(0)

  await page.getByRole('link', { name: 'Continue with Google' }).click()
  await history.click()
  await expect(page.getByText('Your completed live checks will appear here.')).toBeVisible()
  await page.getByRole('button', { name: 'Back' }).click()
  await logOut.click()
  await signIn(page, request, email)
  await expect(page.locator('#cards .card')).toHaveCount(0)
  await history.click()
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

test('sign-in controls fit tablet and desktop without horizontal scrolling', async ({ page }) => {
  await page.goto('http://127.0.0.1:4176/')
  for (const [width, height] of [[320, 568], [844, 390], [820, 1180], [1440, 900]]) {
    await page.setViewportSize({ width, height })
    await expect(page.getByRole('link', { name: 'Continue with Google' })).toBeInViewport()
    await expect(page.getByRole('button', { name: 'Continue with email' })).toBeInViewport()
    expect(await page.evaluate(() => document.body.scrollWidth <= window.innerWidth)).toBe(true)
  }
})
