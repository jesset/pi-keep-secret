/**
 * ticket #8 验收用例（接缝 1）：掩码压缩。正式扩展（extension/index.ts）
 * 装配出站掩码 + 回程还原 + 掩码压缩；断言只看外部行为——摘要「模型」
 * （假供应商）收到什么、session 落盘什么、故障回退是否可见。参考
 * GitHub issue jesset/pi-keep-secret#8 的 Acceptance criteria 逐条落成用例。
 */
import { join } from "node:path";
import { describe, expect, test } from "bun:test";
import { createMaskedCompactionExtension, type MaskedCompactionStatus } from "../src/compaction/index.ts";
/** 摘要调用重试次数（2 次重试 = 最多 3 次尝试；与扩展实现同锚）。 */
const SUMMARY_RETRIES = 2;
import {
	createHarnessSession,
	requestText,
	type HarnessSession,
	type ProviderRequest,
} from "../src/harness/fake-session.ts";
import { createEgressMaskingExtension, createMaskingPipeline } from "../src/masking/index.ts";
import { registerExtension } from "./helpers.ts";

/** 正式扩展入口（目录扩展 index.ts 工厂：出站掩码 + 掩码压缩共享注册表）。 */
const EXTENSION_ENTRY = join(import.meta.dir, "..", "extension", "index.ts");

/** 默认检测器格式的真值样本（形状对齐内置默认检测器集）。 */
const OPENAI_KEY = "sk-live-abcdefghijklmnopqrst";
/** 填充文本：让第二条 user 消息足够大，压缩 cut point 落在它身上（保留区从它起）。 */
const PAD = "context padding for cut point placement. ".repeat(24);

function seenSk(req: ProviderRequest): string {
	const match = requestText(req).match(/sk-[A-Z2-7]{12}/);
	if (!match) throw new Error("expected sk- placeholder in provider request");
	return match[0];
}

/** 会话条目里指定角色的全部 message entry id（按时间顺序）。 */
function messageEntryIds(h: HarnessSession, role: string): string[] {
	return h.session.sessionManager
		.getEntries()
		.filter((entry) => entry.type === "message" && entry.message.role === role)
		.map((entry) => entry.id);
}

/** 会话条目里的 compaction 条目（手动/自动压缩落盘结果）。 */
function compactionEntry(h: HarnessSession) {
	return h.session.sessionManager.getEntries().find((entry) => entry.type === "compaction");
}

describe("T6 掩码压缩：session_before_compact / session_before_tree", () => {
	test("手动压缩：摘要模型只见伪值，落盘 summary 还原真值，firstKeptEntryId 指向保留区", async () => {
		const h = await createHarnessSession({
			extensionPaths: [EXTENSION_ENTRY],
			settings: { compaction: { keepRecentTokens: 50 } },
		});
		try {
			let placeholder = "";
			h.provider.setScript([
				(req) => {
					placeholder = seenSk(req);
					return { text: "first ack" };
				},
				{ text: "second ack" },
				// 摘要「模型」回显伪值（它只见伪值，只能回显伪值）
				() => ({ text: `## Critical Context\n- 部署密钥 ${placeholder}` }),
				{ text: "post-compact ack" },
			]);
			await h.session.prompt(`deploy with ${OPENAI_KEY}`);
			await h.session.prompt(PAD);
			await h.session.compact();

			// 前三笔请求（两轮对话 + 掩码摘要）里摘要模型只见伪值
			const requests = h.provider.requests();
			expect(requests).toHaveLength(3);
			for (const request of requests) {
				expect(requestText(request)).not.toContain(OPENAI_KEY);
			}
			const summaryRequest = requestText(requests[2]!);
			expect(summaryRequest).toContain(placeholder);
			expect(summaryRequest).toContain("[User]:"); // 序列化对话进摘要提示词

			// pi 完全采用扩展结果：summary 还原真值、fromHook、firstKeptEntryId 正确
			const compaction = compactionEntry(h);
			expect(compaction).toBeDefined();
			expect(compaction?.summary).toContain(OPENAI_KEY);
			expect(compaction?.summary).not.toContain(placeholder);
			expect(compaction?.fromHook).toBe(true);
			expect(compaction?.firstKeptEntryId).toBe(messageEntryIds(h, "user")[1]);

			// 保留区本地真值不动：压缩后下一轮出站照常由 context 钩子掩码
			await h.session.prompt("continue");
			const after = h.provider.requests()[3]!;
			expect(requestText(after)).not.toContain(OPENAI_KEY);
			expect(requestText(after)).toContain(placeholder);
			expect(JSON.stringify(h.session.messages)).toContain(OPENAI_KEY);
		} finally {
			h.dispose();
		}
	});

	test("自动阈值压缩路径同样掩码", async () => {
		const h = await createHarnessSession({
			extensionPaths: [EXTENSION_ENTRY],
			// reserveTokens 贴近 contextWindow：一轮对话后即越过阈值触发自动压缩
			settings: { compaction: { keepRecentTokens: 50, reserveTokens: 127990 } },
		});
		try {
			let placeholder = "";
			h.provider.setScript([
				(req) => {
					placeholder = seenSk(req);
					return { text: "first ack" };
				},
				{ text: "second ack" },
				() => ({ text: `密钥记录 ${placeholder}` }),
			]);
			await h.session.prompt(`deploy with ${OPENAI_KEY}`);
			await h.session.prompt(PAD);
			// 第二轮结束后的阈值检查触发自动压缩（第三笔请求 = 掩码摘要）

			const requests = h.provider.requests();
			expect(requests).toHaveLength(3);
			for (const request of requests) {
				expect(requestText(request)).not.toContain(OPENAI_KEY);
			}
			expect(requestText(requests[2]!)).toContain(placeholder);

			const compaction = compactionEntry(h);
			expect(compaction).toBeDefined();
			expect(compaction?.fromHook).toBe(true);
			expect(compaction?.summary).toContain(OPENAI_KEY);
		} finally {
			h.dispose();
		}
	});

	test("迭代压缩：上一份 summary（本地真值）入摘要上下文前掩码，结果还原", async () => {
		const h = await createHarnessSession({
			extensionPaths: [EXTENSION_ENTRY],
			settings: { compaction: { keepRecentTokens: 50 } },
		});
		try {
			let placeholder = "";
			h.provider.setScript([
				(req) => {
					placeholder = seenSk(req);
					return { text: "first ack" };
				},
				{ text: "second ack" },
				// 第一次压缩摘要
				() => ({ text: `## Critical Context\n- 部署密钥 ${placeholder}` }),
				{ text: "continue ack" },
				{ text: "more work ack" },
				// 第二次压缩摘要（含 previousSummary）
				() => ({ text: `密钥仍是 ${placeholder}` }),
			]);
			await h.session.prompt(`deploy with ${OPENAI_KEY}`);
			await h.session.prompt(PAD);
			await h.session.compact();
			await h.session.prompt("continue with more work");
			await h.session.prompt(PAD); // 保留区再积累一轮，第二次压缩有可摘要内容
			await h.session.compact();

			// 第二次摘要请求（第 6 笔）：previousSummary（落盘真值）与新增消息均只见伪值
			const requests = h.provider.requests();
			expect(requests).toHaveLength(6);
			const secondSummary = requestText(requests[5]!);
			expect(secondSummary).not.toContain(OPENAI_KEY);
			expect(secondSummary).toContain(placeholder);
			expect(secondSummary).toContain("<previous-summary>");

			const compactions = h.session.sessionManager
				.getEntries()
				.filter((entry) => entry.type === "compaction");
			expect(compactions).toHaveLength(2);
			for (const entry of compactions) {
				expect(entry.summary).toContain(OPENAI_KEY); // 两代 summary 落盘均为真值
				expect(entry.summary).not.toContain(placeholder);
			}
		} finally {
			h.dispose();
		}
	});

	test("摘要模型故障：重试 2 次后取消本次压缩（绝不回退默认压缩，零真值出站）+ 告警计数可见", async () => {
		const pipeline = createMaskingPipeline();
		const status: MaskedCompactionStatus = { cancellations: 0, lastCancellationError: undefined };
		const h = await createHarnessSession({
			extensionFactories: [
				createEgressMaskingExtension({ pipeline }),
				createMaskedCompactionExtension({ pipeline, status }),
			],
			settings: { compaction: { keepRecentTokens: 50 } },
		});
		try {
			let placeholder = "";
			h.provider.setScript([
				(req) => {
					placeholder = seenSk(req);
					return { text: "first ack" };
				},
				{ text: "second ack" },
				// 首次 + 2 次重试全部失败（瞬时故障重试也救不回的场景）
				...Array.from({ length: 1 + SUMMARY_RETRIES }, () => ({
					error: "summarizer unavailable",
				})),
				{ text: "after ack" },
			]);
			await h.session.prompt(`deploy with ${OPENAI_KEY}`);
			await h.session.prompt(PAD);
			// 取消语义：pi 对 { cancel: true } 抛「Compaction cancelled」（与用户中止同路径）
			await expect(h.session.compact()).rejects.toThrow("Compaction cancelled");

			const requests = h.provider.requests();
			expect(requests).toHaveLength(2 + 1 + SUMMARY_RETRIES);
			// 全部请求（含重试的摘要尝试）零真值：掩码摘要只见伪值；不存在「回退
			// 默认压缩」的不掩码摘要请求（该路径已移除——spec 故事 24）
			for (const request of requests) {
				expect(requestText(request)).not.toContain(OPENAI_KEY);
			}
			for (const attempt of requests.slice(2)) {
				expect(requestText(attempt)).toContain(placeholder);
			}

			// 取消可见：状态计数与最近错误被记录（无 UI 的 harness 模式下即计数）
			expect(status.cancellations).toBe(1);
			expect(status.lastCancellationError).toContain("summarizer unavailable");

			// 会话继续不压缩：无 compaction 条目，下一轮对话照常出站且掩码
			expect(compactionEntry(h)).toBeUndefined();
			await h.session.prompt("continue");
			const after = h.provider.requests().at(-1)!;
			expect(requestText(after)).not.toContain(OPENAI_KEY);
			expect(requestText(after)).toContain(placeholder);
			expect(JSON.stringify(h.session.messages)).toContain(OPENAI_KEY); // 本地真值不动
		} finally {
			h.dispose();
		}
	});

	test("瞬时摘要故障被重试救回：第二次尝试成功，压缩照常完成", async () => {
		const pipeline = createMaskingPipeline();
		const status: MaskedCompactionStatus = { cancellations: 0, lastCancellationError: undefined };
		const h = await createHarnessSession({
			extensionFactories: [
				createEgressMaskingExtension({ pipeline }),
				createMaskedCompactionExtension({ pipeline, status }),
			],
			settings: { compaction: { keepRecentTokens: 50 } },
		});
		try {
			let placeholder = "";
			h.provider.setScript([
				(req) => {
					placeholder = seenSk(req);
					return { text: "first ack" };
				},
				{ text: "second ack" },
				{ error: "transient blip" }, // 首次摘要失败
				() => ({ text: `## Critical Context\n- 部署密钥 ${placeholder}` }), // 重试成功
			]);
			await h.session.prompt(`deploy with ${OPENAI_KEY}`);
			await h.session.prompt(PAD);
			await h.session.compact();

			// 重试生效：不取消、不计数，摘要两次尝试后成功落盘真值
			expect(h.provider.requests()).toHaveLength(4);
			expect(status.cancellations).toBe(0);
			expect(status.lastCancellationError).toBeUndefined();
			const compaction = compactionEntry(h);
			expect(compaction?.fromHook).toBe(true);
			expect(compaction?.summary).toContain(OPENAI_KEY);
		} finally {
			h.dispose();
		}
	});

	test("分支摘要（session_before_tree）：摘要模型只见伪值，分支摘要条目还原真值", async () => {
		const h = await createHarnessSession({ extensionPaths: [EXTENSION_ENTRY] });
		try {
			let placeholder = "";
			h.provider.setScript([
				{ text: "first ack" },
				(req) => {
					placeholder = seenSk(req);
					return { text: "second ack" };
				},
				() => ({ text: `分支里的密钥 ${placeholder}` }),
			]);
			await h.session.prompt("plain start");
			await h.session.prompt(`rotate to ${OPENAI_KEY}`);

			// 回退到第一条助手消息：被放弃分支 [u2, a2] 走分支摘要
			const assistantIds = messageEntryIds(h, "assistant");
			const result = await h.session.navigateTree(assistantIds[0]!, { summarize: true });

			const requests = h.provider.requests();
			expect(requests).toHaveLength(3);
			for (const request of requests) {
				expect(requestText(request)).not.toContain(OPENAI_KEY);
			}
			expect(requestText(requests[2]!)).toContain(placeholder);
			expect(result.cancelled).toBe(false);
			expect(result.summaryEntry?.summary).toContain(OPENAI_KEY);
			expect(result.summaryEntry?.summary).not.toContain(placeholder);
			expect(result.summaryEntry?.fromHook).toBe(true);
		} finally {
			h.dispose();
		}
	});

	test("分支摘要（session_before_tree）摘要故障：重试后取消本次摘要（不回退默认路径）", async () => {
		const pipeline = createMaskingPipeline();
		const status: MaskedCompactionStatus = { cancellations: 0, lastCancellationError: undefined };
		const h = await createHarnessSession({
			extensionFactories: [
				createEgressMaskingExtension({ pipeline }),
				createMaskedCompactionExtension({ pipeline, status }),
			],
		});
		try {
			h.provider.setScript([
				{ text: "first ack" },
			{ text: "second ack" },
			...Array.from({ length: 1 + SUMMARY_RETRIES }, () => ({
				error: "branch summarizer down",
			})),
		]);
			await h.session.prompt("plain start");
			await h.session.prompt(`rotate to ${OPENAI_KEY}`);

			const assistantIds = messageEntryIds(h, "assistant");
			const result = await h.session.navigateTree(assistantIds[0]!, { summarize: true });

			// 重试后取消：零真值出站、无摘要条目（不回退不掩码的默认分支摘要）
			const requests = h.provider.requests();
			expect(requests).toHaveLength(2 + 1 + SUMMARY_RETRIES);
			for (const request of requests) {
				expect(requestText(request)).not.toContain(OPENAI_KEY);
			}
			expect(result.cancelled).toBe(true);
			expect(result.summaryEntry).toBeUndefined();
			expect(status.cancellations).toBe(1);
			expect(status.lastCancellationError).toContain("branch summarizer down");
		} finally {
			h.dispose();
		}
	});

	test("溢出压缩窗口预算裁剪：超长待摘要对话自动裁剪至模型窗口内且全程掩码", async () => {
		const pipeline = createMaskingPipeline();
		const status: MaskedCompactionStatus = { cancellations: 0, lastCancellationError: undefined };
		const reg = registerExtension(createMaskedCompactionExtension({ pipeline, status }));
		const handlers = reg.events.get("session_before_compact") ?? [];
		expect(handlers).toHaveLength(1);

		let capturedPrompt = "";
		const bigHistory = Array.from({ length: 40 }, (_, i) => ({
			role: "user" as const,
			content: [{ type: "text" as const, text: `msg-${i} key=${OPENAI_KEY} ${"x".repeat(1500)}` }],
			timestamp: Date.now() + i,
		}));

		const fakeCtx = {
			hasUI: false,
			model: { id: "small-window-model", provider: "fake", contextWindow: 4096 },
			modelRegistry: {
				complete: async (_model: unknown, context: { messages: Array<{ content: unknown }> }) => {
					capturedPrompt = JSON.stringify(context.messages);
					const ph = capturedPrompt.match(/sk-[A-Z2-7]{12}/)?.[0] ?? "";
					return {
						stopReason: "stop",
						content: [{ type: "text", text: `## Goal\nSummary with ${ph}` }],
						usage: { input: 10, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 20, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
					};
				},
			},
			ui: { notify: () => {}, setStatus: () => {} },
		};

		const out = (await handlers[0]!(
			{
				type: "session_before_compact",
				preparation: {
					messagesToSummarize: bigHistory,
					turnPrefixMessages: [],
					isSplitTurn: false,
					firstKeptEntryId: "entry-keep-1",
					tokensBefore: 16000,
					previousSummary: undefined,
				},
				signal: new AbortController().signal,
			},
			fakeCtx as never,
		)) as { compaction?: { summary: string } };

		expect(out?.compaction).toBeDefined();
		expect(capturedPrompt).not.toContain(OPENAI_KEY);
		// 原始对话超过 60,000 字符；4096 token 窗口裁剪后应远小于原始长度（≤ ~12000 字符）
		expect(capturedPrompt.length).toBeLessThan(16000);
		expect(capturedPrompt).toContain("omitted to fit summarization context window");
		expect(out.compaction!.summary).toContain(OPENAI_KEY);
	});
});
