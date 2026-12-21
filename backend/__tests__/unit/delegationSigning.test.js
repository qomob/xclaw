// Ed25519 约定/回执签名机制测试
import { describe, test, expect } from '@jest/globals';
import {
  generateSigningKeyPair,
  publicKeyFromPrivate,
  keyIdForPublicKey,
  keyIdForPrivateKey,
  signAgreementDigest,
  verifyAgreementSignature,
  signReceiptDigest,
  verifyReceiptSignature,
  getSigningConfig,
} from '../../domains/delegation/signing.js';
import { buildReceipt } from '../../domains/delegation/receipt.js';
import { loadSampleCases } from '../../../scripts/delegation/baseline.mjs';

describe('delegation signing', () => {
  test('key pair derives public key and stable key id', () => {
    const pair = generateSigningKeyPair();
    expect(pair.alg).toBe('ed25519');
    expect(publicKeyFromPrivate(pair.private_key)).toBe(pair.public_key);
    expect(keyIdForPrivateKey(pair.private_key)).toBe(keyIdForPublicKey(pair.public_key));
    expect(keyIdForPublicKey(pair.public_key)).toMatch(/^ed25519:[a-f0-9]{16}$/);
  });

  test('agreement signature verifies and tampering fails', () => {
    const pair = generateSigningKeyPair();
    const digest = 'a'.repeat(64);
    const sig = signAgreementDigest(digest, pair.private_key);
    expect(verifyAgreementSignature(digest, sig, pair.public_key)).toBe(true);
    expect(verifyAgreementSignature('b'.repeat(64), sig, pair.public_key)).toBe(false);
    expect(verifyAgreementSignature(digest, sig, generateSigningKeyPair().public_key)).toBe(false);
  });

  test('receipt digest signature is domain-separated from agreement signature', () => {
    const pair = generateSigningKeyPair();
    const cases = loadSampleCases();
    const receipt = buildReceipt(cases[0].snapshot, cases[0].facts, cases[0].asOf, { revision: 1 });
    const sig = signReceiptDigest(receipt.digest, pair.private_key);
    expect(verifyReceiptSignature(receipt.digest, sig, pair.public_key)).toBe(true);
    expect(verifyAgreementSignature(receipt.digest, sig, pair.public_key)).toBe(false);
  });

  test('getSigningConfig reads env and returns null when unset', () => {
    expect(getSigningConfig({})).toBeNull();
    const pair = generateSigningKeyPair();
    const cfg = getSigningConfig({ DELEGATION_SIGNING_KEY: pair.private_key });
    expect(cfg.publicKey).toBe(pair.public_key);
    expect(cfg.keyId).toBe(keyIdForPublicKey(pair.public_key));
    expect(cfg.alg).toBe('ed25519');
  });
});
