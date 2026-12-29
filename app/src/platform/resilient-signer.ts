/**
 * bunker signer 셀프힐링 래퍼
 *
 * BunkerSigner는 두 가지 사각지대가 있다:
 *
 * 1. sendRequest에 타임아웃이 없다(shared의 SIGNER_PARAMS가 끈다) — 응답 이벤트가 안 오면 encrypt/decrypt/sign이
 *    영원히 pending. 발행은 "encrypting..."에서 멈추고, 수신 큐는 순차 처리라
 *    매달린 decrypt 하나가 뒤 이벤트 전부를 막는다 (실사고: 2026-08-05).
 * 2. 자기 전용 pool을 쓴다 — SyncEngine의 헬스체크/사다리가 공유 pool만 고치므로
 *    signer 연결이 죽으면 아무도 되살리지 않는다.
 *
 * 대응: 모든 RPC에 타임아웃을 걸고, 타임아웃이 나면 저장된 auth로 signer를
 * 통째로 재생성(새 pool 포함)한 뒤 한 번 재시도한다. 재생성은 connect RPC 없이
 * 로컬 구성만이라 싸다.
 *
 * 클립보드 싱크는 bunker가 자동승인이라는 전제 위에 있으므로(복사할 때마다 수동
 * 승인이면 애초에 못 쓴다) 타임아웃 20초는 "죽었다"의 신호로 충분하다.
 */
import type { BunkerSigner } from 'nostr-tools/nip46'
import type { SimplePool } from 'nostr-tools/pool'
import type { EventTemplate, VerifiedEvent } from 'nostr-tools/pure'
import { normalizeURL } from 'nostr-tools/utils'
import { createPool, restoreSigner, negotiateSessionRelays } from '@cliprelay/shared'
import { loadAuth, saveAuth } from '../store/auth-store'
import { logConn } from '../nostr/connlog'
import type { UniversalSigner } from './signer'

/**
 * 저장된 세션 릴레이를 정규형으로 맞추고 중복을 걷는다.
 *
 * 예전엔 여기서 부트스트랩 릴레이를 합쳤다(2026-08-12: switch_relays로 받은
 * 목록을 검증 없이 믿었다가 벙커와 어긋나 영구 불통 → 그물을 넓혀 막음).
 * 지금은 로그인 때 settleSessionRelays가 전환을 검증하고, 검증이 안 되면 옛
 * 목록과의 합집합을 저장한다. 즉 저장분이 곧 "벙커가 이 세션용으로 듣는 릴레이"라
 * 더 보탤 게 없다 — 벙커가 모르는 릴레이를 보태 봐야 듣는 쪽이 없다.
 */
function sessionRelays(stored: string[]): string[] {
  return [...new Set(stored.map(canonicalRelay))]
}
function canonicalRelay(url: string): string {
  try { return normalizeURL(url) } catch { return url }
}

const OP_TIMEOUT_MS = 20_000
/** 로그아웃 때 벙커의 ack를 기다리는 시간 — 안 와도 로그아웃은 진행한다 */
const LOGOUT_WAIT_MS = 4_000
/** kick(선제 재생성) 최소 간격 — 사다리 churn 중 15초마다 재생성하는 낭비 방지 */
const KICK_MIN_INTERVAL_MS = 60_000

export class SignerTimeoutError extends Error {
  constructor(what: string) {
    super(`${what} timed out after ${OP_TIMEOUT_MS / 1000}s`)
    this.name = 'SignerTimeoutError'
  }
}

function withTimeout<T>(run: Promise<T>, what: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new SignerTimeoutError(what)), OP_TIMEOUT_MS)
    run.then(
      v => { clearTimeout(timer); resolve(v) },
      e => { clearTimeout(timer); reject(e) },
    )
  })
}

class ResilientBunkerSigner implements UniversalSigner {
  private inner: BunkerSigner
  /** 우리가 만든 pool일 때만 보관 — 재생성 시 직접 destroy해야 하므로 */
  private innerPool: SimplePool | null
  private rebuilding: Promise<void> | null = null
  private lastRebuildAt: number = 0
  private closed = false

  constructor(inner: BunkerSigner, innerPool: SimplePool | null = null) {
    this.inner = inner
    this.innerPool = innerPool
  }

  signEvent(event: EventTemplate): Promise<VerifiedEvent> {
    return this.op('signEvent', s => s.signEvent(event))
  }

  nip44Encrypt(pubkey: string, plaintext: string): Promise<string> {
    return this.op('nip44Encrypt', s => s.nip44Encrypt(pubkey, plaintext))
  }

  nip44Decrypt(pubkey: string, ciphertext: string): Promise<string> {
    return this.op('nip44Decrypt', s => s.nip44Decrypt(pubkey, ciphertext))
  }

  close(): void {
    this.closed = true
    void this.inner.close().catch(() => {})
    try { this.innerPool?.destroy() } catch { /* ignore */ }
    this.innerPool = null
  }

  /**
   * 벙커에 세션 종료를 알린다 (NIP-46 logout). 벙커 쪽 연결 목록에 죽은 항목이
   * 쌓이지 않게 하려는 예의일 뿐이라, 답이 없어도 그냥 넘어간다.
   */
  async logout(): Promise<void> {
    try {
      await Promise.race([
        this.inner.logout(),
        new Promise(resolve => setTimeout(resolve, LOGOUT_WAIT_MS)),
      ])
    } catch { /* 벙커가 logout을 모르거나 닿지 않음 — 무시 */ }
  }

  /**
   * 벙커에게 선호 릴레이를 다시 묻고 바뀌었으면 따라간다 (앱을 켤 때마다).
   *
   * 유저가 벙커의 기본 릴레이를 바꿔도 로그아웃·재로그인 없이 다음 실행에서
   * 따라가게 하려는 것. 질문은 지금 세션 릴레이로 나가므로 그 릴레이들이 이미
   * 전부 죽었다면 닿지 않는다 — 그때는 재로그인이 필요하다.
   */
  async renegotiateRelays(): Promise<void> {
    const signer = this.inner
    const persist = async (relays: string[]) => {
      const auth = await loadAuth()
      // 그 사이 로그아웃했거나 다른 세션으로 바뀌었으면 건드리지 않는다
      if (!auth || auth.signerPubkey !== signer.bp.pubkey) return false
      await saveAuth({ ...auth, signerRelays: relays })
      return true
    }
    const result = await negotiateSessionRelays(signer, relays => {
      logConn(`signer relays switched late: ${relays.join(', ')}`)
      void persist(relays)
    })
    if (result.outcome === 'kept') return
    logConn(`signer relays ${result.outcome}: ${result.relays.join(', ')}`)
    if (!(await persist(result.relays))) return
    // 검증이 안 됐으면 지금 signer는 새 목록만 듣고 있다. 방금 저장한 합집합으로
    // 다시 만들어 옛 릴레이도 듣게 한다.
    if (result.outcome === 'unverified') await this.rebuild()
  }

  /**
   * 세션 릴레이별 소켓 연결 여부. 부작용 없음(연결을 새로 만들지 않는다).
   *
   * 소켓이 붙어 있다고 벙커가 그 릴레이를 듣고 있다는 보장은 없지만, 반대는
   * 확실하다 — 전부 끊겨 있으면 서명·복호화 요청이 나갈 길이 없다.
   */
  getRelayStatus(): Record<string, boolean> {
    // 로그인 직후의 signer는 nostr-tools가 만든 내부 pool을 쓴다 (타입상 private)
    const pool = this.innerPool ?? (this.inner as unknown as { pool?: SimplePool }).pool
    const live = pool?.listConnectionStatus() ?? new Map<string, boolean>()
    const status: Record<string, boolean> = {}
    for (const url of this.inner.bp.relays) {
      let key = url
      try { key = normalizeURL(url) } catch { /* 그대로 */ }
      status[url] = live.get(key) === true
    }
    return status
  }

  /**
   * 연결이 의심될 때 외부(SyncEngine 사다리)에서 호출 — signer pool을 선제 재생성.
   *
   * 클립보드 pool은 probe+사다리로 좀비를 잡아내지만 signer pool엔 그런 감시가
   * 없어서, 슬립 복귀 때 클립보드만 살아나고 signer는 좀비로 남는 사고가 났다
   * (2026-08-11: 수신은 되는데 encrypt/decrypt만 실패). 사다리가 "연결을 못
   * 믿겠다"고 판단한 시점이면 signer 연결도 못 믿는 게 맞다.
   */
  kick(reason: string): void {
    const now = Date.now()
    if (now - this.lastRebuildAt < KICK_MIN_INTERVAL_MS) return
    console.warn(`[signer] kicked (${reason}) — rebuilding bunker signer`)
    void this.rebuild().catch(err => console.warn('[signer] kick rebuild failed:', err))
  }

  private async op<T>(what: string, fn: (s: BunkerSigner) => Promise<T>): Promise<T> {
    const used = this.inner
    try {
      return await withTimeout(fn(used), what)
    } catch (err) {
      // 로그아웃으로 닫힌 것 — 여기서 재생성하면 아직 안 지워진 auth로 signer가
      // 되살아나 아무도 닫지 않는 소켓이 남는다
      if (this.closed) throw err
      // 타임아웃(20초 무응답)만이 아니라 빠른 실패도 rebuild 대상이다.
      // 좀비 pool에선 publish가 4.4초 만에 AggregateError로 거절되는데, 이걸
      // 타임아웃이 아니라고 그대로 던지면 rebuild가 영영 발동하지 않는다
      // (2026-08-11 실사고). 진짜 bunker 거절(권한 등)이어도 rebuild 후 한 번 더
      // 시도하고 같은 에러를 받게 되므로 손해는 중복 요청 1회뿐이다.
      //
      // 단, 그 사이 다른 요청이나 kick이 이미 재생성했으면 다시 부수지 않고 새
      // signer로 재시도만 한다. nostr-tools 2.26+의 close()는 대기 중인 요청을 전부
      // 즉시 거절하므로, 겹친 요청들이 여기로 한꺼번에 떨어진다 — 저마다 재생성하면
      // 서로의 재시도를 끊는다.
      if (this.inner === used) {
        const kind = err instanceof SignerTimeoutError ? 'timeout' : 'error'
        console.warn(`[signer] ${what} failed (${kind}) — rebuilding bunker signer:`, err)
        logConn(`signer ${what} failed (${kind}) — rebuilding`)
        await this.rebuild()
      }
      try {
        return await withTimeout(fn(this.inner), `${what} (retry)`)
      } catch (retryErr) {
        logConn(`signer ${what} failed after rebuild`)
        throw retryErr
      }
    }
  }

  /** 저장된 auth로 signer를 재생성. 동시 호출은 한 번의 재생성을 공유한다. */
  private rebuild(): Promise<void> {
    if (!this.rebuilding) {
      this.rebuilding = this.doRebuild().finally(() => { this.rebuilding = null })
    }
    return this.rebuilding
  }

  private async doRebuild(): Promise<void> {
    const auth = await loadAuth()
    if (!auth?.clientPrivkey || !auth.signerPubkey || !auth.signerRelays?.length) {
      throw new Error('cannot rebuild signer — stored auth incomplete')
    }

    void this.inner.close().catch(() => {})
    try { this.innerPool?.destroy() } catch { /* ignore */ }

    const pool = createPool()
    const relays = sessionRelays(auth.signerRelays)
    this.inner = restoreSigner(auth.clientPrivkey, auth.signerPubkey, relays, pool)
    this.innerPool = pool
    this.lastRebuildAt = Date.now()
    console.log('[signer] bunker signer rebuilt with fresh pool, relays:', relays)
    logConn(`signer pool rebuilt (${relays.length} relays)`)
  }
}

/**
 * 저장된 auth에서 셀프힐링 bunker signer 생성 (앱 부팅 세션 복원용).
 * ping/자동재연결이 켜진 전용 pool을 함께 만든다.
 */
export function restoreResilientSigner(
  clientPrivkeyHex: string,
  signerPubkey: string,
  signerRelays: string[],
): UniversalSigner {
  const pool = createPool()
  return new ResilientBunkerSigner(
    restoreSigner(clientPrivkeyHex, signerPubkey, sessionRelays(signerRelays), pool),
    pool,
  )
}

/**
 * 로그인 직후의 BunkerSigner를 감싼다. 이 signer의 내부 pool은 nostr-tools
 * 기본값(재연결 없음)이지만, 첫 타임아웃 때 rebuild가 튼튼한 pool로 교체한다.
 */
export function makeResilientSigner(inner: BunkerSigner): UniversalSigner {
  return new ResilientBunkerSigner(inner, null)
}
