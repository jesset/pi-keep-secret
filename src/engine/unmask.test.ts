import { describe, expect, test } from "bun:test";
import { unmaskText } from "./unmask";

const SECRET = "sk-abcdefghijklmnopqrstuvwx";
const OTHER_SECRET = "ghp_abcdefghijklmnopqrstuvwxyz0123456789";
const PH_OPENAI = "sk-GYY3L4LYIDPR"; // 15 字符,min(20, 15/2)=7
const PH_GITHUB = "ghp_AOVPWAUNKOFQ";

describe("unmaskText", () => {
	test("完整伪值全串替换(语料 test_unmask_non_streaming)", () => {
		const tokens = new Map([[PH_OPENAI, SECRET]]);
		expect(unmaskText(`echo ${PH_OPENAI}`, tokens)).toBe(`echo ${SECRET}`);
	});

	test("同一伪值多次出现全部还原", () => {
		const tokens = new Map([[PH_OPENAI, SECRET]]);
		expect(unmaskText(`${PH_OPENAI} and ${PH_OPENAI}`, tokens)).toBe(`${SECRET} and ${SECRET}`);
	});

	test("多个伪值各自还原", () => {
		const tokens = new Map([
			[PH_OPENAI, SECRET],
			[PH_GITHUB, OTHER_SECRET],
		]);
		expect(unmaskText(`${PH_OPENAI} / ${PH_GITHUB}`, tokens)).toBe(`${SECRET} / ${OTHER_SECRET}`);
	});

	test("截断伪值前缀兜底(语料 test_unmask_truncated_placeholder)", () => {
		const tokens = new Map([[PH_OPENAI, SECRET]]);
		// max_tokens 截断:只剩伪值前 len-3 位,仍还原为完整真值
		const truncated = PH_OPENAI.slice(0, PH_OPENAI.length - 3);
		expect(unmaskText(`half ${truncated}`, tokens)).toBe(`half ${SECRET}`);
	});

	test("兜底阈值:尾部重叠 ≥ min(20, len/2) 才还原,差一位不还原", () => {
		const tokens = new Map([[PH_OPENAI, SECRET]]); // min overlap = min(20, 7) = 7
		expect(unmaskText(`x ${PH_OPENAI.slice(0, 7)}`, tokens)).toBe(`x ${SECRET}`);
		expect(unmaskText(`x ${PH_OPENAI.slice(0, 6)}`, tokens)).toBe(`x ${PH_OPENAI.slice(0, 6)}`);
	});

	test("无伪值文本零改动(幂等)", () => {
		const tokens = new Map([[PH_OPENAI, SECRET]]);
		expect(unmaskText("plain text", tokens)).toBe("plain text");
		expect(unmaskText("", tokens)).toBe("");
	});

	test("伪值出现在文本中间但被截断(非尾部)不触发兜底", () => {
		const tokens = new Map([[PH_OPENAI, SECRET]]);
		const truncated = PH_OPENAI.slice(0, 8);
		const text = `${truncated} tail`;
		expect(unmaskText(text, tokens)).toBe(text);
	});

	test("空 tokens 原样返回", () => {
		expect(unmaskText(`echo ${PH_OPENAI}`, new Map())).toBe(`echo ${PH_OPENAI}`);
	});

	test("哈希碰撞 x 后缀伪值还原不串号：ph 与 phx 同在时按最长优先单遍还原", () => {
		const tokens = new Map([
			["sk-G", SECRET],
			["sk-Gx", OTHER_SECRET],
		]);
		expect(unmaskText("use sk-Gx and sk-G", tokens)).toBe(`use ${OTHER_SECRET} and ${SECRET}`);
	});

	test("单遍还原不发生链式二次替换（真值内含另一伪值字面量不被再次改写）", () => {
		const secretContainingPh = `real-contains-${PH_GITHUB}-end`;
		const tokens = new Map([
			[PH_OPENAI, secretContainingPh],
			[PH_GITHUB, OTHER_SECRET],
		]);
		expect(unmaskText(`got ${PH_OPENAI}`, tokens)).toBe(`got ${secretContainingPh}`);
	});

	test("PEM 私钥伪值仅出现静态头（无哈希位）时不误还原，含足够哈希位才兜底还原", () => {
		const REAL_PEM = "-----BEGIN RSA PRIVATE KEY-----\nREALKEYDATA\n-----END RSA PRIVATE KEY-----";
		const PH_PEM = "-----BEGIN PRIVATE KEY-----\nGYY3L4LYIDPR\n-----END PRIVATE KEY-----";
		const tokens = new Map([[PH_PEM, REAL_PEM]]);

		// 纯静态头（27~28 字符，0 哈希位）绝不能触发私钥注入
		expect(unmaskText("example:\n-----BEGIN PRIVATE KEY-----", tokens)).toBe(
			"example:\n-----BEGIN PRIVATE KEY-----",
		);
		expect(unmaskText("example:\n-----BEGIN PRIVATE KEY-----\n", tokens)).toBe(
			"example:\n-----BEGIN PRIVATE KEY-----\n",
		);
		// 出现 4 位以上哈希段才允许截断还原
		expect(unmaskText("example:\n-----BEGIN PRIVATE KEY-----\nGYY3", tokens)).toBe(
			`example:\n${REAL_PEM}`,
		);
	});

	test("长静态前缀自定义模板经 minPrefixLengths 约束，纯前缀结尾不误还原", () => {
		const PH_LONG = "corp-prod-api-key-v1-GYY3L4LYIDPR";
		const tokens = new Map([[PH_LONG, SECRET]]);
		const minPrefixLengths = new Map([[PH_LONG, 25]]); // 21 静态前缀 + 4 哈希位
		expect(unmaskText("prefix corp-prod-api-key-v1-", tokens, { minPrefixLengths })).toBe(
			"prefix corp-prod-api-key-v1-",
		);
		expect(unmaskText("prefix corp-prod-api-key-v1-GYY3", tokens, { minPrefixLengths })).toBe(
			`prefix ${SECRET}`,
		);
	});

	test("极短伪值不触发截断前缀误还原（避免尾部单字符误伤）", () => {
		const tokens = new Map([["A", SECRET], ["sk-G", OTHER_SECRET]]);
		expect(unmaskText("hello world", tokens)).toBe("hello world");
		expect(unmaskText("prefix sk", tokens)).toBe("prefix sk");
	});
});
