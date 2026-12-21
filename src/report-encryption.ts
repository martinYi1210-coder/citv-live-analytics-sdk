export interface ReportPublicKey extends JsonWebKey {
  kid: string
}

export const REPORT_TYPE = { pageView: 1, heartbeat: 2, mediaDetection: 3 } as const
export type ReportType = typeof REPORT_TYPE[keyof typeof REPORT_TYPE]

const encoder = new TextEncoder()
const MAX_PLAINTEXT_BYTES = 64 * 1024
const RSA_OAEP = { name: "RSA-OAEP", hash: "SHA-256" }

export function createReportEncryptor(w: Window, key: ReportPublicKey) {
  const kid = key.kid
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(kid) || key.kty !== "RSA") throw new Error("Invalid report key")
  const aad = encoder.encode(`taskhub-analytics-report-v1\n${kid}`)
  const { crypto } = w
  const subtle = crypto.subtle
  if (!subtle) throw new Error("Web Crypto is unavailable")
  let publicKey: Promise<CryptoKey> | undefined

  return async (type: ReportType, event: object): Promise<string> => {
    const plaintext = encoder.encode(JSON.stringify({ type, event }))
    if (plaintext.length > MAX_PLAINTEXT_BYTES) throw new Error("Report is too large")
    publicKey ??= subtle.importKey("jwk", key, RSA_OAEP, false, ["encrypt"])
    const rsaKey = await publicKey
    if ((rsaKey.algorithm as RsaHashedKeyAlgorithm).modulusLength < 2048) throw new Error("Report key is too small")

    const keyBytes = crypto.getRandomValues(new Uint8Array(32))
    const iv = crypto.getRandomValues(new Uint8Array(12))
    const aesKey = await subtle.importKey("raw", keyBytes, "AES-GCM", false, ["encrypt"])
    const [wrappedKey, ciphertext] = await Promise.all([
      subtle.encrypt("RSA-OAEP", rsaKey, keyBytes),
      subtle.encrypt({ name: "AES-GCM", iv, additionalData: aad, tagLength: 128 }, aesKey, plaintext),
    ])

    let binary = ""
    for (const part of [new Uint8Array(wrappedKey), iv, new Uint8Array(ciphertext)]) {
      for (const byte of part) binary += String.fromCharCode(byte)
    }
    const data = w.btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")
    return JSON.stringify({ payload: { kid, data } })
  }
}
