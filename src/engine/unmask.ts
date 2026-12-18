/** unmaskText 附加选项。 */
export interface UnmaskOptions {
	/** 伪值 → 截断前缀兜底所需的最小重叠长度（由注册表按模板静态前缀 + 哈希位计算）。 */
	minPrefixLengths?: ReadonlyMap<string, number>;
}

/** 截断前缀兜底的绝对最小重叠长度，防短伪值误伤普通结尾。 */
const MIN_TRUNCATED_OVERLAP = 4;
/** 触发截断前缀兜底所需的伪值最小总长度。 */
const MIN_TRUNCATED_PLACEHOLDER_LEN = 6;

function escapeRegex(value: string): string {
	return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function defaultMinOverlap(placeholder: string): number {
	if (placeholder.length < MIN_TRUNCATED_PLACEHOLDER_LEN) {
		return Number.POSITIVE_INFINITY;
	}
	let minOverlap = Math.max(
		MIN_TRUNCATED_OVERLAP,
		Math.min(20, Math.floor(placeholder.length / 2)),
	);
	// 独立调用（未提供模板元数据时）仍保护多行 PEM 静态头，要求至少覆盖首行后的 4 位哈希字符
	if (placeholder.startsWith("-----BEGIN ")) {
		const nl = placeholder.indexOf("\n");
		if (nl !== -1) {
			minOverlap = Math.max(minOverlap, nl + 1 + MIN_TRUNCATED_OVERLAP);
		}
	}
	return Math.min(minOverlap, placeholder.length);
}

/**
 * 伪值 → 真值还原:
 *
 * - 完整伪值: 按伪值长度降序构造单遍匹配，避免碰撞后缀（如 ph 与 phx）串号，
 *   也避免已还原真值被后续条目二次链式替换；
 * - 截断前缀兜底: 仅对最后一次完整匹配之后的未匹配尾部检查，要求尾部重叠
 *   达到安全阈值（覆盖静态模板前缀 + 足够哈希位），避免静态头（如 PEM BEGIN 行）
 *   或极短伪值触发误还原。
 */
export function unmaskText(
	text: string,
	tokens: Map<string, string>,
	options?: UnmaskOptions,
): string {
	if (tokens.size === 0 || text.length === 0) {
		return text;
	}
	const sortedKeys = [...tokens.keys()]
		.filter((k) => k.length > 0)
		.sort((a, b) => b.length - a.length);
	if (sortedKeys.length === 0) {
		return text;
	}

	// 单遍最长优先精确替换，同时记录未匹配尾部的起始位置
	const exactRe = new RegExp(sortedKeys.map(escapeRegex).join("|"), "g");
	let out = "";
	let lastIndex = 0;
	let matchedAny = false;
	for (const match of text.matchAll(exactRe)) {
		const index = match.index ?? 0;
		const hit = match[0];
		out += text.slice(lastIndex, index) + tokens.get(hit)!;
		lastIndex = index + hit.length;
		matchedAny = true;
	}

	const tail = matchedAny ? text.slice(lastIndex) : text;
	if (tail.length === 0) {
		return out;
	}

	// 仅在未匹配尾部检查截断前缀（按最长重叠优先匹配）
	let bestStart = -1;
	let bestLen = 0;
	let bestSecret: string | undefined;
	for (const placeholder of sortedKeys) {
		const minOverlap = options?.minPrefixLengths?.get(placeholder) ?? defaultMinOverlap(placeholder);
		if (minOverlap >= placeholder.length || tail.length < minOverlap) {
			continue;
		}
		const scanFrom = Math.max(0, tail.length - (placeholder.length - 1));
		for (let i = scanFrom; i < tail.length; i++) {
			const len = tail.length - i;
			if (len < minOverlap || len <= bestLen) {
				break;
			}
			const sub = tail.slice(i);
			if (placeholder.startsWith(sub)) {
				bestStart = i;
				bestLen = len;
				bestSecret = tokens.get(placeholder);
				break;
			}
		}
	}

	if (bestSecret !== undefined) {
		return out + tail.slice(0, bestStart) + bestSecret;
	}
	return matchedAny ? out + tail : text;
}
