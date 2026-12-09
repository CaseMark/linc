import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { afterEach, describe, expect, test, vi } from "vitest";
import type { ExtensionContext } from "../src/core/extensions/types.ts";
import type { SessionEntry } from "../src/core/session-manager.ts";
import {
	buildConferState,
	buildSystemOneQuestions,
	type ConferConfig,
	callSystemOne,
	createConferTool,
	getConferConfig,
} from "../src/linc/confer.ts";

const config: ConferConfig = {
	apiKey: "test-key",
	baseUrl: "https://decisions.example.test/v1/systemone",
	model: "decision-models/test",
	timeoutMs: 1_000,
	maxContextChars: 2_000,
	maxPartChars: 300,
};

function messageEntries(messages: AgentMessage[]): SessionEntry[] {
	return messages.map((message, index) => ({
		type: "message",
		id: `m${index + 1}`,
		parentId: index === 0 ? null : `m${index}`,
		timestamp: new Date(message.timestamp).toISOString(),
		message,
	}));
}

function extensionContext(messages: AgentMessage[]): ExtensionContext {
	const entries = messageEntries(messages);
	return {
		sessionManager: {
			getEntries: () => entries,
			getLeafId: () => entries[entries.length - 1]?.id ?? null,
		},
	} as unknown as ExtensionContext;
}

function messages(): AgentMessage[] {
	return [
		{
			role: "user",
			content: [{ type: "text", text: "Build a chronology from the records." }],
			timestamp: 1,
		},
		{
			role: "assistant",
			content: [
				{ type: "thinking", thinking: "private reasoning that should not be shared" },
				{ type: "text", text: "I will inspect the available records." },
				{ type: "toolCall", id: "t1", name: "vault_search", arguments: { query: "treatment" } },
			],
			api: "openai-completions",
			provider: "test",
			model: "test-model",
			usage: {
				input: 1,
				output: 1,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 2,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "toolUse",
			timestamp: 2,
		},
		{
			role: "toolResult",
			toolCallId: "t1",
			toolName: "vault_search",
			content: [
				{ type: "text", text: "Found discharge summary" },
				{ type: "image", data: "base64-image-data-that-should-not-appear", mimeType: "image/png" },
			],
			isError: false,
			timestamp: 3,
		},
	];
}

describe("linc confer", () => {
	afterEach(() => {
		vi.unstubAllEnvs();
		vi.unstubAllGlobals();
	});

	test("config is opt-in and uses the Baseten key fallback", () => {
		vi.stubEnv("BASETEN_API_KEY", "key");
		expect(getConferConfig()).toBeUndefined();
		vi.stubEnv("LINC_CONFER", "1");
		expect(getConferConfig()).toMatchObject({ apiKey: "key", model: "decision-models/baseten-bison-latest" });
	});

	test("builds loose bounded state with provenance, excluding private reasoning and image payloads", () => {
		const state = buildConferState(messages(), {
			maxChars: 2_000,
			maxPartChars: 300,
		});
		expect(state).toContain("EVIDENCE PROVENANCE");
		expect(state).toContain("EARLIEST USER MESSAGE");
		expect(state).toContain("user: Build a chronology");
		expect(state).toContain("agent: I will inspect");
		expect(state).toContain("[toolCall vault_search");
		expect(state).toContain("tool[vault_search]: Found discharge summary");
		expect(state).toContain("[image image/png]");
		expect(state).not.toContain("private reasoning");
		expect(state).not.toContain("base64-image-data");
		expect(state.length).toBeLessThanOrEqual(2_000);
	});

	test("agent-provided state can be evaluated without recent conversation", () => {
		const state = buildConferState(messages(), {
			maxChars: 1_000,
			maxPartChars: 300,
			extraState: "Candidate A is better supported than candidate B.",
			includeRecentContext: false,
		});
		expect(state).toContain("STATE PROVIDED BY AGENT");
		expect(state).toContain("Candidate A");
		expect(state).not.toContain("RECENT STREAM");
	});

	test("builds typed System One questions and validates criteria", () => {
		expect(
			buildSystemOneQuestions([
				{ id: "ready", type: "noul", instructions: "Is the work ready?" },
				{
					id: "route",
					type: "choice",
					instructions: "What next?",
					criteria: { continue: "Continue", ask: "Ask the user" },
				},
				{
					id: "progress",
					type: "score",
					instructions: "How much progress?",
					criteria: ["none", "some", "strong"],
				},
			]),
		).toEqual({
			ready: { type: "noul", instructions: "Is the work ready?" },
			route: {
				type: "choice",
				instructions: "What next?",
				criteria: { continue: "Continue", ask: "Ask the user" },
			},
			progress: {
				type: "score",
				instructions: "How much progress?",
				criteria: ["none", "some", "strong"],
			},
		});
		expect(() => buildSystemOneQuestions([{ id: "route", type: "choice", instructions: "What next?" }])).toThrow(
			/at least two options/,
		);
		expect(() =>
			buildSystemOneQuestions([
				{
					id: "progress",
					type: "score",
					instructions: "How much progress?",
					criteria: { low: "Low", high: "High" },
				},
			]),
		).toThrow(/ordered criteria/);
	});

	test("sends the System One request shape and returns typed answers", async () => {
		const fetchFn = vi.fn(
			async (_input: unknown, _init?: RequestInit) =>
				new Response(
					JSON.stringify({
						model: "decision-models/test-response",
						answers: { ready: { type: "noul", noul: 0.91 } },
						usage: { input_tokens: 100, output_tokens: 1 },
					}),
					{ status: 200, headers: { "content-type": "application/json" } },
				),
		);

		const response = await callSystemOne(
			"loose state",
			{ ready: { type: "noul", instructions: "Is it ready?" } },
			config,
			undefined,
			fetchFn as unknown as typeof fetch,
		);

		expect(response.answers.ready?.noul).toBe(0.91);
		expect(fetchFn).toHaveBeenCalledWith(
			config.baseUrl,
			expect.objectContaining({
				method: "POST",
				headers: expect.objectContaining({ Authorization: "Bearer test-key" }),
			}),
		);
		const body = JSON.parse(String((fetchFn.mock.calls[0]?.[1] as RequestInit).body));
		expect(body).toEqual({
			model: config.model,
			state: "loose state",
			questions: { ready: { type: "noul", instructions: "Is it ready?" } },
		});
	});

	test("tool executes dynamic questions against loose session context without duplicating state in details", async () => {
		const fetchFn = vi.fn(
			async (_input: unknown, _init?: RequestInit) =>
				new Response(
					JSON.stringify({
						model: "decision-models/test-response",
						answers: {
							ready: { type: "noul", noul: 0.87 },
							next: {
								type: "choice",
								choice: "draft",
								probabilities: { draft: 0.7, search: 0.3 },
							},
						},
						usage: { input_tokens: 300, output_tokens: 2 },
					}),
					{ status: 200, headers: { "content-type": "application/json" } },
				),
		);
		const tool = createConferTool(config, fetchFn as unknown as typeof fetch);

		const result = await tool.execute(
			"call-1",
			{
				questions: [
					{ id: "ready", type: "noul", instructions: "Is there enough evidence to draft?" },
					{
						id: "next",
						type: "choice",
						instructions: "What should happen next?",
						criteria: { draft: "Draft now", search: "Search more" },
					},
				],
			},
			undefined,
			undefined,
			extensionContext(messages()),
		);

		const firstContent = result.content[0];
		expect(firstContent?.type).toBe("text");
		if (firstContent?.type === "text") {
			expect(firstContent.text).toContain('"noul": 0.87');
		}
		expect(result.details).toMatchObject({
			kind: "linc.confer",
			questionCount: 2,
			latencyMs: expect.any(Number),
			usage: { input_tokens: 300, output_tokens: 2 },
		});
		expect(result.details).not.toHaveProperty("state");
		const requestBody = JSON.parse(String((fetchFn.mock.calls[0]?.[1] as RequestInit).body));
		expect(requestBody.state).toContain("Build a chronology");
		expect(requestBody.state).toContain("Found discharge summary");
		expect(requestBody.questions.next.type).toBe("choice");
	});
});
