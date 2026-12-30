import type { NonceEnvelopeBlock, NoncePromptEnvelope } from "../security/contracts.ts";

const NONCE_BYTES = 16;
const CONTROL_AND_BREAK_RE = /[\r\n\u2028\u2029\p{Cc}]+/gu;

function generateRandomHexNonce(): string {
  const bytes = new Uint8Array(NONCE_BYTES);
  globalThis.crypto.getRandomValues(bytes);
  let hex = "";
  for (const byte of bytes) {
    hex += byte.toString(16).padStart(2, "0");
  }
  return hex;
}

export function escapeXmlEntities(text: string): string {
  return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

function escapeXmlAttribute(value: string): string {
  const cleaned = value.replace(CONTROL_AND_BREAK_RE, " ").trim() || "unknown";
  return escapeXmlEntities(cleaned).replaceAll('"', "&quot;").replaceAll("'", "&#39;");
}

export function createNoncePromptEnvelope(): NoncePromptEnvelope {
  const nonce = generateRandomHexNonce();
  return {
    nonce,
    wrap(block: NonceEnvelopeBlock): string {
      const source = escapeXmlAttribute(block.label);
      const tag = block.trust === "trusted" ? `trusted_${nonce}` : `untrusted_${nonce}`;
      const body =
        block.trust === "trusted" ? block.content.trim() : escapeXmlEntities(block.content.trim());
      return `<${tag} source="${source}">\n${body}\n</${tag}>`;
    },
    containsNonce(text: string): boolean {
      return text.includes(nonce);
    },
  };
}
