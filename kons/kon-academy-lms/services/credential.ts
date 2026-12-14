/**
 * Certificates you can check without asking us
 * ============================================================================
 *
 * Two things, each useful on its own:
 *
 *   · `certificateHash`: the SHA-256 of the facts a certificate states (who, which course and
 *     version, when). Stored when it is issued and shown on verification: a PDF whose facts were
 *     edited no longer matches.
 *   · `signCredential`: the certificate as an Open Badges 3.0 credential (a W3C Verifiable
 *     Credential 2.0), signed with Ed25519 under the `eddsa-jcs-2022` cryptosuite. The issuer is a
 *     `did:key`, so whoever holds the credential checks it with the public key inside the
 *     identifier itself: no request to this server, and no host name an attacker could set.
 *
 * The canonical form is JCS (RFC 8785) for the JSON these documents contain: object keys sorted by
 * UTF-16 code units, no spaces, strings and numbers as `JSON.stringify` writes them.
 */
import {
  createHash,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  sign as edSign,
  verify as edVerify,
  type KeyObject,
} from "node:crypto";

// ── Canonical JSON (JCS) ─────────────────────────────────────────────────────

export function canonicalJson(value: unknown): string {
  if (value === null || typeof value === "boolean" || typeof value === "string") {
    return JSON.stringify(value);
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new TypeError("JCS: numbers must be finite");
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(",")}}`;
  }
  throw new TypeError(`JCS: cannot encode a ${typeof value}`);
}

const sha256 = (data: string | Buffer) => createHash("sha256").update(data).digest();

// ── The facts and their hash ─────────────────────────────────────────────────

export interface CertifiedFacts {
  code: string;
  userId: string;
  userName: string | null;
  courseId: string;
  courseName: string;
  courseVersion: number | null;
  completedAt: string | null;
  issuedAt: string;
  expiresAt: string | null;
}

/** SHA-256 (hex) of the facts in canonical form. */
export function certificateHash(facts: CertifiedFacts): string {
  return sha256(canonicalJson(facts)).toString("hex");
}

// ── base58btc and multibase ──────────────────────────────────────────────────

const B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";

export function base58btc(bytes: Uint8Array): string {
  let n = 0n;
  for (const b of bytes) n = (n << 8n) | BigInt(b);
  let out = "";
  while (n > 0n) {
    out = B58[Number(n % 58n)] + out;
    n /= 58n;
  }
  for (const b of bytes) {
    if (b !== 0) break;
    out = "1" + out;
  }
  return out;
}

export function fromBase58btc(text: string): Uint8Array {
  let n = 0n;
  for (const ch of text) {
    const i = B58.indexOf(ch);
    if (i < 0) throw new TypeError("not base58btc");
    n = n * 58n + BigInt(i);
  }
  const bytes: number[] = [];
  while (n > 0n) {
    bytes.unshift(Number(n & 0xffn));
    n >>= 8n;
  }
  for (const ch of text) {
    if (ch !== "1") break;
    bytes.unshift(0);
  }
  return Uint8Array.from(bytes);
}

/** The multicodec prefix of an Ed25519 public key. */
const ED25519_PUB = [0xed, 0x01];

// ── Keys ─────────────────────────────────────────────────────────────────────

export interface IssuerKeyPair {
  /** `z6Mk…`: the public key as a Multikey (multibase base58btc of multicodec + key). */
  publicKeyMultibase: string;
  /** PKCS#8 DER, base64: what gets sealed. */
  privateKeyPkcs8: string;
}

export function generateIssuerKey(): IssuerKeyPair {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  return {
    publicKeyMultibase: multibaseOf(publicKey),
    privateKeyPkcs8: privateKey.export({ format: "der", type: "pkcs8" }).toString("base64"),
  };
}

function multibaseOf(publicKey: KeyObject): string {
  const x = publicKey.export({ format: "jwk" }).x;
  if (!x) throw new Error("not an Ed25519 public key");
  const raw = Buffer.from(x, "base64url");
  return "z" + base58btc(Uint8Array.from([...ED25519_PUB, ...raw]));
}

function publicKeyOf(multibase: string): KeyObject {
  if (!multibase.startsWith("z")) throw new TypeError("expected base58btc multibase");
  const bytes = fromBase58btc(multibase.slice(1));
  if (bytes.length !== 34 || bytes[0] !== ED25519_PUB[0] || bytes[1] !== ED25519_PUB[1]) {
    throw new TypeError("not an Ed25519 Multikey");
  }
  return createPublicKey({
    key: { kty: "OKP", crv: "Ed25519", x: Buffer.from(bytes.slice(2)).toString("base64url") },
    format: "jwk",
  });
}

/** `did:key` of a public key, and the id of its verification method. */
export function didKeyOf(publicKeyMultibase: string): { did: string; verificationMethod: string } {
  const did = `did:key:${publicKeyMultibase}`;
  return { did, verificationMethod: `${did}#${publicKeyMultibase}` };
}

// ── The credential ───────────────────────────────────────────────────────────

export interface CredentialInput extends CertifiedFacts {
  courseDescription?: string | null;
  contentHash: string;
}

/** The Open Badges 3.0 credential of a certificate, before it is signed. */
export function openBadgeCredential(input: CredentialInput, issuerDid: string) {
  return {
    "@context": [
      "https://www.w3.org/ns/credentials/v2",
      "https://purl.imsglobal.org/spec/ob/v3p0/context-3.0.3.json",
    ],
    id: `urn:kitsuden:academy:certificate:${input.code}`,
    type: ["VerifiableCredential", "OpenBadgeCredential"],
    issuer: { id: issuerDid, type: ["Profile"], name: "Kitsuden Academy" },
    validFrom: input.issuedAt,
    ...(input.expiresAt ? { validUntil: input.expiresAt } : {}),
    name: input.courseName,
    credentialSubject: {
      type: ["AchievementSubject"],
      ...(input.userName ? { name: input.userName } : {}),
      achievement: {
        id: `urn:kitsuden:academy:course:${input.courseId}:v${input.courseVersion ?? 0}`,
        type: ["Achievement"],
        name: input.courseName,
        description: input.courseDescription || input.courseName,
        criteria: {
          narrative: "Completed every topic, quiz and task of the course, and its survey.",
        },
      },
    },
    evidence: [
      {
        id: `urn:kitsuden:academy:certificate-hash:${input.contentHash}`,
        type: ["Evidence"],
        name: "SHA-256 of the certified facts",
      },
    ],
  };
}

type Doc = Record<string, unknown>;

function hashData(proofConfig: Doc, document: Doc): Buffer {
  return Buffer.concat([sha256(canonicalJson(proofConfig)), sha256(canonicalJson(document))]);
}

/** Signs `document` with `eddsa-jcs-2022` and returns it with its `proof`. */
export function signCredential(
  document: Doc,
  key: { publicKeyMultibase: string; privateKeyPkcs8: string },
  created: Date = new Date()
): Doc {
  const { verificationMethod } = didKeyOf(key.publicKeyMultibase);
  const proofConfig: Doc = {
    type: "DataIntegrityProof",
    cryptosuite: "eddsa-jcs-2022",
    created: created.toISOString().replace(/\.\d{3}Z$/, "Z"),
    verificationMethod,
    proofPurpose: "assertionMethod",
    "@context": document["@context"],
  };
  const privateKey = createPrivateKey({
    key: Buffer.from(key.privateKeyPkcs8, "base64"),
    format: "der",
    type: "pkcs8",
  });
  const signature = edSign(null, hashData(proofConfig, document), privateKey);
  const { "@context": _ctx, ...proof } = proofConfig;
  return { ...document, proof: { ...proof, proofValue: "z" + base58btc(signature) } };
}

/** Checks a credential signed by `signCredential` against the key in its `did:key`. */
export function verifyCredential(signed: Doc): boolean {
  try {
    const { proof, ...document } = signed as Doc & { proof?: Doc };
    if (!proof || proof.cryptosuite !== "eddsa-jcs-2022") return false;
    const vm = String(proof.verificationMethod ?? "");
    const match = /^did:key:(z[1-9A-HJ-NP-Za-km-z]+)#\1$/.exec(vm);
    if (!match) return false;
    const issuer = (document.issuer as { id?: string } | undefined)?.id;
    if (issuer !== `did:key:${match[1]}`) return false;
    const { proofValue, ...rest } = proof;
    if (typeof proofValue !== "string" || !proofValue.startsWith("z")) return false;
    const proofConfig = { ...rest, "@context": document["@context"] };
    return edVerify(
      null,
      hashData(proofConfig, document),
      publicKeyOf(match[1]),
      Buffer.from(fromBase58btc(proofValue.slice(1)))
    );
  } catch {
    return false;
  }
}
