import { i18next } from '@main/i18n'
import type {
  HextechLobby,
  HextechLobbyProvider,
  HextechRoomError,
  HextechRoomEvent
} from '@shared/types/hextech-room'
import axios from 'axios'
import { observable } from 'mobx'
import fs from 'node:fs'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import YAML from 'yaml'

import { DEFAULT_POLICY, evaluateJoinedLobby, evaluateLobby } from './eligibility'
import {
  HextechLobbyApiProvider,
  normalizeBrowserLobby,
  normalizeJoinedLobby
} from './lobby-provider'
import { SearchController } from './search-controller'
import { HextechRoomSearchFlowController } from './search-flow-controller'
import { HextechRoomSettings, HextechRoomState } from './state'

vi.mock('@main/i18n', async () => ({ i18next: (await import('i18next')).default }))

beforeAll(async () => {
  await i18next.init({
    lng: 'zh-CN',
    fallbackLng: 'zh-CN',
    interpolation: { escapeValue: false },
    defaultNS: 'main',
    resources: {
      en: { main: YAML.parse(fs.readFileSync('src/shared/i18n/en/main.yaml', 'utf8')) },
      'zh-CN': { main: YAML.parse(fs.readFileSync('src/shared/i18n/zh-CN/main.yaml', 'utf8')) }
    }
  })
})

const candidate = (id = 'room', players = 2): HextechLobby => ({
  id,
  mapId: 12,
  maxHumanPlayers: 10,
  playerCount: players,
  requiresPassword: false,
  joinable: true
})
const joined = (id = 'room', players = 3, invites = 0): HextechLobby => ({
  ...candidate(id, players),
  joined: true,
  gameMode: 'KIWI',
  inviteCount: invites
})

class Provider implements HextechLobbyProvider {
  rows = [candidate()]
  room: HextechLobby | undefined
  joins: string[] = []
  left = 0
  listReads = 0
  joinFailure?: HextechRoomError
  currentPlayers = 3
  async currentLobby() {
    return this.room
  }
  async listLobbies() {
    this.listReads += 1
    return this.rows
  }
  async joinLobby(id: string) {
    this.joins.push(id)
    if (this.joinFailure) throw this.joinFailure
    this.room = joined(id, this.currentPlayers)
  }
  async leaveLobby() {
    this.left += 1
    this.room = undefined
  }
}

describe('custom room search behavior', () => {
  const controllers: SearchController[] = []
  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-11-15T12:00:00Z'))
  })
  afterEach(() => {
    controllers.forEach((controller) => controller.stop())
    controllers.length = 0
    vi.useRealTimers()
  })
  function search(
    provider: Provider,
    options: ConstructorParameters<typeof SearchController>[1] = {}
  ) {
    const controller = new SearchController(provider, { attemptGapMs: 0, ...options })
    controllers.push(controller)
    return controller
  }

  it('probes stale small browser counts and verifies real membership', async () => {
    const provider = new Provider()
    provider.currentPlayers = 8
    const controller = search(provider)
    await controller.start()
    expect(provider.joins).toEqual(['room'])
    expect(controller.status()).toMatchObject({ state: 'joined', belowFloor: false })
    expect(provider.left).toBe(0)
  })

  it('retries an unchanged small room on the next sweep', async () => {
    const provider = new Provider()
    const controller = search(provider, {
      stallTimeoutMs: 0,
      intervalMs: 500,
      sweepIntervalMs: 1000,
      maxSweepIntervalMs: 1000
    })
    await controller.start()
    expect(provider.left).toBe(1)
    await vi.advanceTimersByTimeAsync(999)
    expect(provider.joins).toEqual(['room'])
    await vi.advanceTimersByTimeAsync(1)
    expect(provider.joins).toEqual(['room', 'room'])
    expect(provider.left).toBe(2)
  })

  it('tries a changed room immediately with the latest population', async () => {
    const provider = new Provider()
    const controller = search(provider, { stallTimeoutMs: 0 })
    await controller.start()
    provider.rows = [candidate('room', 3)]
    controller.acceptLobbyListPush(provider.rows)
    await vi.advanceTimersByTimeAsync(200)
    expect(provider.joins).toHaveLength(2)
    provider.rows = [candidate('room', 4)]
    provider.currentPlayers = 5
    controller.acceptLobbyListPush(provider.rows)
    await vi.advanceTimersByTimeAsync(200)
    expect(provider.joins).toHaveLength(3)
    expect(controller.state).toBe('joined')
  })

  it.each(['PARTY_INVITE_LIMIT', 'PARTY_SIZE_LIMIT', 'INVALID_GAME_VERSION'])(
    'retries a room rejected with %s on the next sweep',
    async (code) => {
      const provider = new Provider()
      provider.joinFailure = Object.assign(new Error(code), { skip: true, status: 400 })
      const controller = search(provider, {
        intervalMs: 500,
        sweepIntervalMs: 1000,
        maxSweepIntervalMs: 1000
      })
      await controller.start()
      expect(provider.joins).toEqual(['room'])
      await vi.advanceTimersByTimeAsync(1000)
      expect(provider.joins).toEqual(['room', 'room'])
    }
  )

  it('tries a new room immediately while unchanged failures are backing off', async () => {
    const provider = new Provider()
    provider.joinFailure = Object.assign(new Error('busy'), { skip: true, status: 400 })
    const controller = search(provider)
    await controller.start()
    provider.rows = [candidate(), candidate('new', 8)]
    controller.acceptLobbyListPush(provider.rows)
    await vi.advanceTimersByTimeAsync(200)
    expect(provider.joins).toEqual(['room', 'new'])
  })

  it('coalesces duplicate snapshots without repeated join attempts', async () => {
    const provider = new Provider()
    provider.joinFailure = Object.assign(new Error('busy'), { skip: true })
    const controller = search(provider)
    await controller.start()
    for (let index = 0; index < 50; index++) controller.acceptLobbyListPush(provider.rows)
    await vi.advanceTimersByTimeAsync(200)
    expect(provider.joins).toHaveLength(1)
  })

  it('never abandons a room the user entered manually when population stalls', async () => {
    const provider = new Provider()
    provider.room = joined()
    const controller = search(provider, { stallTimeoutMs: 1000 })
    await controller.start()
    await vi.advanceTimersByTimeAsync(1500)
    expect(provider.left).toBe(0)
    expect(controller.running).toBe(false)
  })

  it('never leaves a manually entered room when its invitations become exhausted', async () => {
    const provider = new Provider()
    provider.room = joined()
    const controller = search(provider, { stallTimeoutMs: 1000 })
    await controller.start()
    provider.room = joined('room', 3, 50)
    controller.acceptLobbyPush(provider.room)
    await vi.advanceTimersByTimeAsync(1500)
    expect(provider.left).toBe(0)
    expect(controller.running).toBe(false)
  })

  it.each([0, 50])(
    'stops when the user switches rooms during watching (%s invitations)',
    async (invites) => {
      const provider = new Provider()
      provider.currentPlayers = 8
      const controller = search(provider, { stallTimeoutMs: 1000 })
      await controller.start()
      provider.room = joined('manual-room', 2, invites)
      controller.acceptLobbyPush(provider.room)
      await vi.advanceTimersByTimeAsync(2000)
      expect(provider.left).toBe(0)
      expect(provider.room?.id).toBe('manual-room')
      expect(provider.joins).toEqual(['room'])
      expect(controller.running).toBe(false)
    }
  )

  it('preserves a different current room returned during join verification', async () => {
    const provider = new Provider()
    provider.joinLobby = async (id) => {
      provider.joins.push(id)
      provider.room = joined('manual-room', 2, 50)
    }
    const controller = search(provider, { stallTimeoutMs: 0 })
    await controller.start()
    await vi.advanceTimersByTimeAsync(2000)
    expect(provider.left).toBe(0)
    expect(provider.room?.id).toBe('manual-room')
    expect(provider.joins).toEqual(['room'])
    expect(controller.running).toBe(false)
  })

  it('ignores a list response that arrives after stop', async () => {
    const provider = new Provider()
    let resolve!: (rows: HextechLobby[]) => void
    provider.listLobbies = () =>
      new Promise((done) => {
        resolve = done
      })
    const controller = search(provider)
    const started = controller.start()
    await vi.advanceTimersByTimeAsync(0)
    controller.stop()
    resolve(provider.rows)
    await started
    expect(provider.joins).toHaveLength(0)
    expect(controller.state).toBe('idle')
  })

  async function continueSearch(controller: SearchController) {
    const result = await controller.leave({ forContinue: true })
    if (!result.left) throw new Error(result.lastError)
    await controller.start({ afterLeave: { lobbyId: result.lobbyId } })
  }

  it('skips explicitly left room IDs across continues and reopens them on a new search', async () => {
    const provider = new Provider()
    provider.rows = [candidate('room', 9), candidate('next', 7)]
    provider.currentPlayers = 8
    const controller = search(provider, { intervalMs: 500 })
    await controller.start()
    await continueSearch(controller)
    expect(provider.joins).toEqual(['room', 'next'])
    await continueSearch(controller)
    expect(controller.status()).toMatchObject({ state: 'searching', eligibleCount: 0 })

    // A new population, a repeated GET, and a new push do not undo the explicit skip.
    provider.rows = [candidate('room', 8), candidate('next', 9)]
    controller.acceptLobbyListPush(provider.rows)
    await vi.advanceTimersByTimeAsync(5_000)
    expect(provider.joins).toEqual(['room', 'next'])
    provider.rows.push(candidate('fresh', 4))
    controller.acceptLobbyListPush(provider.rows)
    await vi.advanceTimersByTimeAsync(200)
    expect(provider.joins).toEqual(['room', 'next', 'fresh'])

    await controller.leave()
    await controller.start()
    expect(provider.joins.at(-1)).toBe('next')
  })

  it('remembers the joined room when the pre-leave membership read is temporarily empty', async () => {
    const provider = new Provider()
    provider.rows = [candidate('old', 9), candidate('next', 7)]
    const controller = search(provider)
    await controller.start()
    vi.spyOn(provider, 'currentLobby').mockResolvedValueOnce(undefined)
    await continueSearch(controller)
    expect(provider.joins).toEqual(['old', 'next'])
  })

  it('retries a failed list read at the advertised interval', async () => {
    const provider = new Provider()
    vi.spyOn(provider, 'listLobbies').mockRejectedValueOnce(new Error('timed out'))
    const controller = search(provider, { intervalMs: 500 })
    await controller.start()
    await vi.advanceTimersByTimeAsync(499)
    expect(provider.joins).toHaveLength(0)
    await vi.advanceTimersByTimeAsync(1)
    expect(provider.joins).toEqual(['room'])
  })

  it('continues through the real command, API adapter, and pushed room list', async () => {
    const originalRoom = {
      partyId: 'room',
      gameConfig: { mapId: 12, gameMode: 'KIWI' },
      members: Array(8).fill({})
    }
    const browserRoom = (partyId: string) => ({
      partyId,
      lobbyName: '10钢',
      mapId: 12,
      maxPlayerSlots: 10,
      filledPlayerSlots: 8,
      hasPassword: false
    })
    let current: typeof originalRoom | undefined = originalRoom
    const calls: string[] = []
    const handlers = new Map<string, (event: unknown) => void>()
    const adapter = vi.fn(async (config) => {
      const path = config.url
      const method = config.method
      calls.push(`${method} ${path}`)
      const respond = (status: number, data?: unknown) => ({
        status,
        data,
        config,
        headers: {},
        statusText: ''
      })
      if (method === 'get' && /\/v[12]\/lobby$/.test(path))
        return current ? respond(200, current) : respond(404)
      if (method === 'delete' && path === '/lol-lobby/v2/lobby') {
        current = undefined
        return respond(204)
      }
      if (method === 'post' && path === '/lol-lobby/v1/custom-games/refresh') return respond(204)
      if (method === 'get' && path === '/lol-lobby/v1/custom-games')
        return respond(200, [browserRoom('room')])
      if (method === 'post' && path === '/lol-lobby/v2/party/next/join') {
        current = { ...originalRoom, partyId: 'next' }
        return respond(204)
      }
      throw new Error(`Unexpected request: ${method} ${path}`)
    })
    type Dependencies = ConstructorParameters<typeof HextechRoomSearchFlowController>
    const league = {
      state: observable({ connectionState: 'connected' }),
      http: axios.create({ adapter }),
      data: { gameflow: observable({ phase: 'Lobby' }) },
      events: {
        on(uri: string, handler: (event: unknown) => void) {
          handlers.set(uri, handler)
          return () => handlers.delete(uri)
        }
      }
    }
    const state = new HextechRoomState()
    const flow = new HextechRoomSearchFlowController(
      league as unknown as Dependencies[0],
      new HextechRoomSettings(),
      state,
      { warn: vi.fn() } as unknown as Dependencies[3]
    )
    flow.watch()
    try {
      await flow.command('continue')
      expect(state.status).toMatchObject({ state: 'searching', eligibleCount: 0 })
      const uri = '/lol-lobby/v1/custom-games'
      handlers.get(uri)?.({
        uri,
        eventType: 'Update',
        data: [browserRoom('room'), browserRoom('next')]
      })
      await vi.advanceTimersByTimeAsync(200)
      expect(state.status?.state).toBe('joined')
      expect(calls.filter((call) => call.endsWith('/join'))).toEqual([
        'post /lol-lobby/v2/party/next/join'
      ])
      expect(calls.filter((call) => call === 'get /lol-lobby/v1/custom-games')).toHaveLength(1)
    } finally {
      flow.dispose()
    }
  })

  it('waits for delayed leave confirmation, then immediately searches for a different room', async () => {
    const provider = new Provider()
    // The room was entered manually and was never observed by this search instance.
    provider.room = joined('room', 8)
    provider.rows = [candidate('room', 9), candidate('next', 7)]
    provider.leaveLobby = async () => {
      setTimeout(() => {
        provider.room = undefined
      }, 350)
    }
    const controller = search(provider)
    const resumed = continueSearch(controller)
    await vi.advanceTimersByTimeAsync(499)
    expect(provider.joins).toEqual([])
    expect(provider.listReads).toBe(0)
    await vi.advanceTimersByTimeAsync(1)
    await resumed
    expect(provider.joins).toEqual(['next'])
  })

  it('does not search while the client continues to report the room after leave', async () => {
    const provider = new Provider()
    provider.room = joined()
    provider.leaveLobby = async () => {}
    const controller = search(provider)
    const resumed = continueSearch(controller)
    await vi.advanceTimersByTimeAsync(2_000)
    await resumed
    expect(provider.joins).toEqual([])
    expect(provider.listReads).toBe(0)
    expect(controller.status()).toMatchObject({ running: false, lastError: expect.any(String) })
  })

  it('cannot begin a delayed leave after the Continue command is invalidated', async () => {
    const provider = new Provider()
    const controller = search(provider)
    let resolve!: (room: HextechLobby) => void
    provider.currentLobby = () =>
      new Promise((done) => {
        resolve = done
      })
    let active = true
    const pending = controller.leave({ forContinue: true, isCurrent: () => active })
    active = false
    resolve(joined())
    expect(await pending).toMatchObject({ left: false })
    expect(provider.left).toBe(0)
  })

  it('rechecks membership rather than joining again after a timed-out join', async () => {
    const provider = new Provider()
    const join = provider.joinLobby.bind(provider)
    provider.joinLobby = async (id) => {
      await join(id)
      throw new Error('join response timed out')
    }
    provider.currentPlayers = 8
    const controller = search(provider, { intervalMs: 500 })
    await controller.start()
    await vi.advanceTimersByTimeAsync(1_000)
    expect(provider.joins).toEqual(['room'])
    expect(controller.state).toBe('joined')
  })

  it('wakes as soon as a refreshed list becomes available even without a socket push', async () => {
    const provider = new Provider()
    provider.rows = []
    let completeRefresh!: (updated: boolean) => void
    const browser = Object.assign(provider, {
      refreshLobbyList: () =>
        new Promise<boolean>((done) => {
          completeRefresh = done
        })
    })
    const controller = search(browser, { intervalMs: 2_000 })
    await controller.start()
    expect(provider.listReads).toBe(1)
    provider.rows = [candidate('fresh')]
    completeRefresh(true)
    await vi.advanceTimersByTimeAsync(200)
    expect(provider.joins).toEqual(['fresh'])
    expect(provider.listReads).toBe(2)
  })

  it.each([0, 350])(
    'tries the next candidate without adding a fixed delay to a %i ms rejection',
    async (rejectionDuration) => {
      const provider = new Provider()
      const baseJoin = provider.joinLobby.bind(provider)
      const timed: { id: string; at: number }[] = []
      const startedAt = Date.now()
      provider.rows = [candidate('gone', 9), candidate('open', 7)]
      provider.joinLobby = async (id) => {
        timed.push({ id, at: Date.now() - startedAt })
        if (id === 'gone') {
          if (rejectionDuration)
            await new Promise((resolve) => setTimeout(resolve, rejectionDuration))
          throw Object.assign(new Error('room closed'), { skip: true })
        }
        await baseJoin(id)
      }
      const controller = search(provider, { attemptGapMs: undefined })
      const started = controller.start()
      await vi.advanceTimersByTimeAsync(Math.max(200, rejectionDuration))
      await started
      expect(timed).toEqual([
        { id: 'gone', at: 0 },
        { id: 'open', at: Math.max(200, rejectionDuration) }
      ])
      expect(controller.state).toBe('joined')
    }
  )

  it('reports a failed leave so continue cannot silently re-adopt the room', async () => {
    const provider = new Provider()
    const events: HextechRoomEvent[] = []
    const controller = search(provider, { emit: (event) => events.push(event) })
    await controller.start()
    provider.leaveLobby = async () => {
      throw new Error('client busy')
    }
    expect(await controller.leave()).toMatchObject({ left: false, lastError: 'client busy' })
    expect(events.at(-1)?.type).toBe('error')
  })

  it('uses the selected app language for rejection explanations and room details', async () => {
    const previousLanguage = i18next.language
    try {
      for (const [language, explanation, roomDetails] of [
        ['zh-CN', '邀请名额已满（上限 50），无法加入', '2/10 人'],
        ['en', 'Cannot join; invitation capacity is full (limit 50)', 'Players 2/10']
      ]) {
        await i18next.changeLanguage(language)
        const provider = new Provider()
        provider.joinFailure = Object.assign(new Error('PARTY_INVITE_LIMIT'), { skip: true })
        const events: HextechRoomEvent[] = []
        const controller = search(provider, { emit: (event) => events.push(event) })
        await controller.start()
        const rejected = events.find((event) => event.type === 'skipped')
        expect(rejected?.message).toBe(explanation)
        expect(rejected?.selectedSummary).toContain(roomDetails)
        controller.stop()
      }
    } finally {
      await i18next.changeLanguage(previousLanguage)
    }
  })
})

describe('LCU lobby adaptation', () => {
  it('distinguishes player capacity and reserved spectator seats', () => {
    const lobby = normalizeJoinedLobby({
      partyId: 'room',
      gameConfig: { mapId: 12, gameMode: 'KIWI', maxLobbySize: 14, spectatorPolicy: 'AllAllowed' },
      members: [{}, {}, { isSpectator: true }]
    })
    expect(lobby).toMatchObject({
      playerCount: 2,
      maxHumanPlayers: 10,
      spectatorCount: 1,
      maxSpectators: 4
    })
    expect(evaluateJoinedLobby(lobby).eligible).toBe(true)
  })

  it('rejects unknown passwords but keeps stale low populations eligible for one probe', () => {
    const raw = { partyId: 'room', mapId: 12, maxPlayerSlots: 10, filledPlayerSlots: 1 }
    expect(evaluateLobby(normalizeBrowserLobby(raw)).eligible).toBe(false)
    expect(
      evaluateLobby(normalizeBrowserLobby({ ...raw, hasPassword: false }), DEFAULT_POLICY).eligible
    ).toBe(true)
  })

  it('keeps a stale 404 room from aborting the search but backs off on rate limits', async () => {
    const request = vi.fn()
    const provider = new HextechLobbyApiProvider(
      () =>
        ({ request }) as unknown as ReturnType<
          ConstructorParameters<typeof HextechLobbyApiProvider>[0]
        >
    )
    request.mockResolvedValue({ status: 404, data: {} })
    await expect(provider.joinLobby('gone')).rejects.toMatchObject({ status: 404, skip: true })
    expect(request).toHaveBeenCalledTimes(2)
    request.mockResolvedValue({ status: 429, data: {} })
    await expect(provider.joinLobby('rate-limited')).rejects.toMatchObject({
      status: 429,
      skip: false
    })
    expect(request).toHaveBeenCalledTimes(3)
  })

  it('uses the authenticated client, falls back only on missing endpoints, and forwards cancellation', async () => {
    const request = vi
      .fn()
      .mockResolvedValueOnce({ status: 404, data: {} })
      .mockResolvedValueOnce({ status: 200, data: [{ partyId: 'room', filledPlayerSlots: 2 }] })
    const provider = new HextechLobbyApiProvider(
      () =>
        ({ request }) as unknown as ReturnType<
          ConstructorParameters<typeof HextechLobbyApiProvider>[0]
        >
    )
    const abort = new AbortController()
    expect(await provider.listLobbies({ signal: abort.signal })).toHaveLength(1)
    expect(request).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        url: '/lol-lobby/v1/custom-games',
        signal: abort.signal,
        timeout: 2500
      })
    )
    expect(request).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ url: '/lol-lobby/v2/custom-games' })
    )
    request.mockResolvedValueOnce({ status: 401, data: { message: 'expired' } })
    await expect(provider.listLobbies()).rejects.toMatchObject({ fatal: true, status: 401 })
    expect(request).toHaveBeenCalledTimes(3)
  })
})
