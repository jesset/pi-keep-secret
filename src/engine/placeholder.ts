import { createHash, createHmac } from "node:crypto";

/** RFC 4648 base32 字母表(大写,与 Python base64.b32encode 一致)。 */
const BASE32_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

/** 字节序列 → 无 padding 大写 base32(Python `b32encode(...).rstrip("=")`)。 */
function base32Encode(bytes: Uint8Array): string {
	let out = "";
	let bits = 0;
	let value = 0;
	for (const byte of bytes) {
		value = (value << 8) | byte;
		bits += 8;
		while (bits >= 5) {
			out += BASE32_ALPHABET[(value >>> (bits - 5)) & 31];
			bits -= 5;
		}
	}
	if (bits > 0) {
		out += BASE32_ALPHABET[(value << (5 - bits)) & 31];
	}
	return out;
}

/**
 * 伪值生成：
 * - 提供 `hmacKey` 时使用 HMAC-SHA256(hmacKey, secret)，在保持会话内确定性与
 *   Prompt Cache 前缀一致性的同时，防止低熵密码的离线字典逆推与跨会话关联；
 * - 未提供 `hmacKey` 时使用无密钥 SHA-256（纯函数引擎向后兼容与确定性基线）。
 */
export function makePlaceholder(
	secret: string,
	template = "{hash}",
	hashLength = 12,
	hmacKey?: Uint8Array | string,
): string {
	const digest =
		hmacKey !== undefined
			? createHmac("sha256", hmacKey).update(secret, "utf8").digest()
			: createHash("sha256").update(secret, "utf8").digest();
	return template.replaceAll("{hash}", base32Encode(digest).slice(0, hashLength));
}
