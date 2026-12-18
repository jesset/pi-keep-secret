/**
 * systemone 候选抽取(judge 判定输入,纯函数)。
 *
 * 字符类、URL 区间感知、句读修剪、长度闸门的语义全部对齐参考实现
 * _extract_candidates;判定本身(凭据/普通串)归 T5 的 judge,本模块只负责
 * 「送什么去判」。中文等非 ASCII 文本不会整句命中,只抽出其中嵌入的
 * ASCII 串;低熵短串(纯数字密码、简单口令)靠 minLength(默认 6)进入
 * 候选,由 judge 结合上下文甄别。
 */

import type { Span } from "./span";

/** 候选在原文中的一次出现区间 [start, end)。 */
export interface CandidateOccurrence {
	start: number;
	end: number;
}

/** judge 候选:首个 [start, end) 区间 + 值 + 原文内全部出现区间(用于全量掩码)。 */
export interface Candidate {
	start: number;
	end: number;
	value: string;
	occurrences: CandidateOccurrence[];
}

/** ASCII 高熵候选串：容忍单字符符号前缀（如 !Pass123）及密码常见符号（含 ^!@#$%&* 等）。 */
const CANDIDATE_RE = /[!@#$%^*_~]?[A-Za-z0-9][A-Za-z0-9+/_:=.$!@#%&*^~-]*/g;

/** URI 区间：URL/连接串内部噪声不产碎片，凭据参数与 Basic Auth 密码单独抽取。 */
const URL_RE = /(?:[a-zA-Z][a-zA-Z0-9+.-]{1,15}:\/\/|www\.)[^\s<>"')\]]+/g;

/**
 * 凭据暗示查询/Fragment 参数名，容忍 -/_ 变体与大小写不敏感；其取值单独成候选。
 */
const URL_CRED_PARAM_RE =
	/[?&#](?:api[_-]?key|apikey|access[_-]?token|auth|bearer|client[_-]?secret|code|id[_-]?token|jwt|key|pass(?:w(?:or)?d)?|private[_-]?key|pwd|refresh[_-]?token|secret|session(?:[_-]?id|[_-]?token)?|sig|signature|token|x[_-]?api[_-]?key)=([A-Za-z0-9/_:=%.$!~*^+-]+)/gi;

/** URI Basic Auth / 连接串密码（scheme://user:password@host）：仅抽取密码段。 */
const URI_BASIC_AUTH_RE =
	/\b[a-zA-Z][a-zA-Z0-9+.-]{1,15}:\/\/[^\s:@/]{0,64}:([^\s@/]{1,512})(?=@[^\s/:]+)/g;

/** .env / 键值赋值形态（KEY=VALUE，排除尾部 base64 padding `=` 与 `==` 比较）。 */
const ENV_ASSIGN_RE = /^([A-Za-z_][A-Za-z0-9_.-]*)=([^=].*)$/;

/** 候选长度上限:超长连续段是 base64/数据载荷而非 credential(真 secret 不会上千字符)。 */
const MAX_CANDIDATE_LEN = 512;

/**
 * 抽取 ASCII 高熵候选串(去重保首现),供 systemone 逐个判定:
 *
 * - 跳过含省略号(.../…)的串:错误信息/日志里对凭据的缩略回显
 *   (如 LiteLLM 401 的 "sk-...8989"),不是完整凭据;
 * - 尾部修剪 ./:(句读卷入会显著降判定概率);= 与 ! 是合法 secret
 *   字符(base64 padding/密码符号),不修剪,span 相应收窄;
 * - 长度 >512 丢弃;URL 区间不产碎片候选,凭据暗示参数名的取值除外;
 * - 结果按 (start, end, value) 升序。
 */
export function extractCandidates(text: string, minLength = 6): Candidate[] {
	const urlSpans: Array<[number, number]> = [];
	for (const m of text.matchAll(URL_RE)) {
		const start = m.index ?? 0;
		urlSpans.push([start, start + m[0].length]);
	}
	const inUrl = (pos: number): boolean =>
		urlSpans.some(([s, e]) => s <= pos && pos < e);

	const byValue = new Map<string, Map<string, CandidateOccurrence>>();
	const record = (value: string, start: number, end: number): void => {
		let spans = byValue.get(value);
		if (spans === undefined) {
			spans = new Map();
			byValue.set(value, spans);
		}
		const key = `${start}:${end}`;
		if (!spans.has(key)) {
			spans.set(key, { start, end });
		}
	};

	// 凭据暗示参数值:区间在 URL/Fragment 内但单独成候选
	for (const m of text.matchAll(URL_CRED_PARAM_RE)) {
		const value = m[1];
		if (value.length < minLength || value.includes("...") || value.includes("…")) {
			continue;
		}
		const end = (m.index ?? 0) + m[0].length; // 捕获组在模式末尾,值区间的终点即匹配终点
		const start = end - value.length;
		record(value, start, end);
	}

	// URI Basic Auth / 连接串密码（如 https://user:pass@host、redis://:pass@host）
	for (const m of text.matchAll(URI_BASIC_AUTH_RE)) {
		const value = m[1];
		if (value.length < minLength || value.includes("...") || value.includes("…")) {
			continue;
		}
		const end = (m.index ?? 0) + m[0].length;
		const start = end - value.length;
		record(value, start, end);
	}

	for (const m of text.matchAll(CANDIDATE_RE)) {
		let start = m.index ?? 0;
		let value = m[0].replace(/[.:]+$/, "");
		if (!value) {
			continue;
		}
		if (inUrl(start)) {
			continue;
		}
		// .env / 配置赋值（KEY=VALUE）剥离键名，仅抽取右侧值作为候选（保留 base64 尾部 ==）
		const assign = ENV_ASSIGN_RE.exec(value);
		if (assign !== null) {
			start += assign[1].length + 1;
			value = assign[2];
		}
		if (value.length < minLength) {
			continue;
		}
		if (value.includes("...") || value.includes("…")) {
			continue;
		}
		if (value.length > MAX_CANDIDATE_LEN) {
			continue;
		}
		record(value, start, start + value.length);
	}

	const out: Candidate[] = [];
	for (const [value, spanMap] of byValue) {
		const occurrences = [...spanMap.values()].sort(
			(a, b) => a.start - b.start || a.end - b.end,
		);
		const first = occurrences[0];
		out.push({ start: first.start, end: first.end, value, occurrences });
	}
	return out.sort(
		(a, b) => a.start - b.start || a.end - b.end || (a.value < b.value ? -1 : a.value > b.value ? 1 : 0),
	);
}

/** 将候选列表的全部出现位置展开为 Span(相对原文加上 offset)。 */
export function candidateSpans(
	candidates: readonly Candidate[],
	detector: string,
	offset = 0,
): Span[] {
	const out: Span[] = [];
	for (const candidate of candidates) {
		for (const occ of candidate.occurrences) {
			out.push({ start: offset + occ.start, end: offset + occ.end, detector });
		}
	}
	return out;
}
