// 约定与回执的 Ed25519 签名（V5：客户/服务商可离线核验不可抵赖证明）
//
// 私钥格式：PKCS#8 DER 的 base64url；公钥格式：SPKI DER 的 base64url。
// 签名对象是规范化后的 { kind, digest }，不改变正文摘要本身。
import crypto from 'node:crypto';
import { canonicalize } from './acceptance.js';

export const SIGNING_ALG = 'ed25519';

export function generateSigningKeyPair() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  return {
    alg: SIGNING_ALG,
    public_key: publicKey.export({ type: 'spki', format: 'der' }).toString('base64url'),
    private_key: privateKey.export({ type: 'pkcs8', format: 'der' }).toString('base64url'),
  };
}

function loadPrivateKey(privateKeyB64) {
  return crypto.createPrivateKey({
    key: Buffer.from(String(privateKeyB64), 'base64url'),
    format: 'der',
    type: 'pkcs8',
  });
}

function loadPublicKey(publicKeyB64) {
  return crypto.createPublicKey({
    key: Buffer.from(String(publicKeyB64), 'base64url'),
    format: 'der',
    type: 'spki',
  });
}

export function publicKeyFromPrivate(privateKeyB64) {
  const pub = crypto.createPublicKey(loadPrivateKey(privateKeyB64));
  return pub.export({ type: 'spki', format: 'der' }).toString('base64url');
}

export function keyIdForPublicKey(publicKeyB64) {
  const digest = crypto.createHash('sha256').update(String(publicKeyB64)).digest('hex');
  return `ed25519:${digest.slice(0, 16)}`;
}

export function keyIdForPrivateKey(privateKeyB64) {
  return keyIdForPublicKey(publicKeyFromPrivate(privateKeyB64));
}

export function signingPayload(kind, digest) {
  return { kind, digest };
}

export function signDigest(kind, digest, privateKeyB64) {
  if (!privateKeyB64) throw new Error('private key is required');
  const data = Buffer.from(JSON.stringify(canonicalize(signingPayload(kind, digest))), 'utf8');
  return crypto.sign(null, data, loadPrivateKey(privateKeyB64)).toString('base64url');
}

export function verifyDigestSignature(kind, digest, signatureB64, publicKeyB64) {
  try {
    if (!signatureB64 || !publicKeyB64) return false;
    const data = Buffer.from(JSON.stringify(canonicalize(signingPayload(kind, digest))), 'utf8');
    return crypto.verify(
      null,
      data,
      loadPublicKey(publicKeyB64),
      Buffer.from(String(signatureB64), 'base64url')
    );
  } catch (_) {
    return false;
  }
}

export function signAgreementDigest(digest, privateKeyB64) {
  return signDigest('agreement', digest, privateKeyB64);
}

export function verifyAgreementSignature(digest, signature, publicKeyB64) {
  return verifyDigestSignature('agreement', digest, signature, publicKeyB64);
}

export function signReceiptDigest(digest, privateKeyB64) {
  return signDigest('receipt', digest, privateKeyB64);
}

export function verifyReceiptSignature(digest, signature, publicKeyB64) {
  return verifyDigestSignature('receipt', digest, signature, publicKeyB64);
}

/**
 * 从环境变量读取部署签名配置。未配置时返回 null（调用方决定是否降级为不签名）。
 */
export function getSigningConfig(env = process.env) {
  const privateKey = env.DELEGATION_SIGNING_KEY;
  if (!privateKey) return null;
  const publicKey = env.DELEGATION_SIGNING_PUBLIC_KEY || publicKeyFromPrivate(privateKey);
  return {
    alg: SIGNING_ALG,
    privateKey,
    publicKey,
    keyId: env.DELEGATION_SIGNING_KEY_ID || keyIdForPublicKey(publicKey),
  };
}
