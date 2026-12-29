/**
 * QR 카메라 스캔 (Android 전용)
 *
 * WebView의 getUserMedia로 카메라를 열고 프레임을 순수 JS 디코더(qr)로 읽는다.
 * 권한 요청은 wry의 WebChromeClient가 처리한다 (매니페스트의 CAMERA 필요).
 *
 * tauri-plugin-barcode-scanner를 쓰지 않는 이유: Google ML Kit(Play 서비스)를 끌고
 * 와서 구글 없는 폰에서는 동작하지 않고, 추적 라이브러리로 분류된다.
 */
import decodeQR from 'qr/decode.js'

/** 카메라 권한 거부 — UI가 안내 문구를 분기할 수 있게 별도 타입 */
export class CameraPermissionError extends Error {
  constructor() {
    super('camera permission denied')
    this.name = 'CameraPermissionError'
  }
}

const CAMERA: MediaTrackConstraints = {
  facingMode: 'environment',
  width: { ideal: 1920 },
  height: { ideal: 1080 },
}
/** 프레임 사이 간격 — 디코딩이 메인 스레드에서 돌므로 UI에 숨 쉴 틈을 준다 */
const FRAME_GAP_MS = 60

/**
 * `video`에 카메라를 띄우고 QR 하나를 읽어 내용 문자열을 돌려준다.
 * 취소는 signal로 한다. 어떻게 끝나든 카메라는 꺼진다.
 */
export async function scanQR(video: HTMLVideoElement, signal: AbortSignal): Promise<string> {
  const stream = await openCamera()
  try {
    signal.throwIfAborted()
    video.srcObject = stream
    await video.play()
    const canvas = document.createElement('canvas')
    const ctx = canvas.getContext('2d', { willReadFrequently: true })
    if (!ctx) throw new Error('no 2d canvas')
    for (;;) {
      signal.throwIfAborted()
      // 가운데 정사각형만 읽는다 — 화면에 보이는 영역(object-fit: cover)과 같다
      const { videoWidth: w, videoHeight: h } = video
      const side = Math.min(w, h)
      if (side > 0) {
        if (canvas.width !== side) canvas.width = canvas.height = side
        ctx.drawImage(video, (w - side) >> 1, (h - side) >> 1, side, side, 0, 0, side, side)
        const text = decodeFrame(ctx.getImageData(0, 0, side, side))
        if (text) return text
      }
      await new Promise(resolve => setTimeout(resolve, FRAME_GAP_MS))
    }
  } finally {
    for (const track of stream.getTracks()) track.stop()
    video.srcObject = null
  }
}

async function openCamera(): Promise<MediaStream> {
  try {
    return await navigator.mediaDevices.getUserMedia({ audio: false, video: CAMERA })
  } catch (err) {
    if (err instanceof DOMException && err.name === 'NotAllowedError') throw new CameraPermissionError()
    throw err
  }
}

function decodeFrame(frame: ImageData): string | null {
  try {
    return decodeQR(frame)
  } catch {
    return null // 이 프레임엔 QR이 없거나 아직 못 읽는다
  }
}
