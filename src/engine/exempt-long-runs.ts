import type { Span } from "./span";

/**
 * 超长连续编码载荷段：≥2048 的纯 Base64/Base64URL/十六进制字符段（可选尾部 padding）。
 * 排除 JSON/结构化分隔符（" { } : , . ? & 中段 = 等），避免压缩 JSON、超长 JWT、
 * 查询串或单行日志中的真实密钥被误豁免。
 */
const LONG_ENCODED_RUN_RE = /[A-Za-z0-9+/_-]{2048,}={0,2}/g;

/**
 * 长编码段豁免：完全落在 ≥2048 连续编码字符段内的命中被丢弃——对其内嵌
 * 替换会破坏内联 Base64/二进制数据（如内联图片中偶现 AIza/sk- 子串）。
 * 压缩 JSON、超长 JWT（含 `.`）、查询串与多行 PEM 私钥均不受影响。
 */
export function exemptLongRuns(text: string, spans: Span[]): Span[] {
	const longRuns: Array<[number, number]> = [];
	for (const m of text.matchAll(LONG_ENCODED_RUN_RE)) {
		const start = m.index ?? 0;
		longRuns.push([start, start + m[0].length]);
	}
	if (longRuns.length === 0) {
		return spans;
	}
	return spans.filter(
		(span) => !longRuns.some(([rs, re]) => rs <= span.start && span.end <= re),
	);
}
