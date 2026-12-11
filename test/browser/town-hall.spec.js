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
  await expect(cards.getByRole('link')).toHaveCount(4)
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

test('sends synthetic mic audio through the worklet and releases the track on Stop', async ({ page }) => {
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
  await expect(card.getByRole('link', { name: 'U.S. House of Representatives' })).toBeVisible()
  await expect(page.getByText('Session ended', { exact: true })).toBeVisible()
})
