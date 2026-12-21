#!/usr/bin/env node
// 生成 V5 约定/回执签名密钥对（Ed25519）
// 用法：node scripts/delegation/generate-signing-key.mjs
import { generateSigningKeyPair, keyIdForPublicKey } from '../../backend/domains/delegation/signing.js';

const pair = generateSigningKeyPair();
console.log(JSON.stringify({
  alg: pair.alg,
  key_id: keyIdForPublicKey(pair.public_key),
  DELEGATION_SIGNING_KEY: pair.private_key,
  DELEGATION_SIGNING_PUBLIC_KEY: pair.public_key,
}, null, 2));
