import { Text } from "@earendil-works/pi-tui";
import { type Static, Type } from "typebox";
import type { ExtensionContext, ToolDefinition } from "../core/extensions/types.ts";
import { getTextOutput } from "../core/tools/render-utils.ts";
import type { Theme } from "../modes/interactive/theme/theme.ts";
import {
	CASEDEV_MAX_PAGE_SIZE,
	type CaseDevVaultObjectRecord,
	downloadCaseDevVaultObject,
	getCaseDevVault,
	listCaseDevVaultObjects,
	listCaseDevVaultObjectsPage,
	listCaseDevVaults,
	readCaseDevVaultObjectText,
	searchCaseDevVault,
	uploadCaseDevVaultFile,
} from "./casedev-vault-api.ts";
import { formatDocxValidationIssues, validateDocxFile } from "./docx-validate.ts";
import { getAttachedVault } from "./vault-attachment.ts";

interface CaseDevToolDetails {
	command: string[];
	sources?: CaseDevVaultSource[];
}

/**
 * Structured source reference for downstream UIs (CD-1320). The model-visible
 * text payload is capped for context economy, so these ride `details`, which
 * flows verbatim into tool_execution_end events and persisted toolResult
 * messages without being billed as model context. Field names match the
 * consumer contract in c3 (lib/chat/sources.ts normalizeExplicitSources):
 * `type`, `object_id`, `title` are required for a vault source; `fullText`
 * feeds the citation verifier and must be real passage text, never a
 * truncated preview.
 */
interface CaseDevVaultSource {
	type: "vault";
	object_id: string;
	title: string;
	snippet?: string;
	fullText?: string;
	pages?: string;
	chunkIndices?: number[];
	totalChunks?: number;
}

const vaultListSchema = Type.Object({
	wide: Type.Optional(Type.Boolean({ description: "Include additional vault metadata." })),
});

const vaultGetSchema = Type.Object({
	vaultId: Type.Optional(Type.String({ description: "Case.dev vault ID. Defaults to the attached vault." })),
});

const vaultObjectListSchema = Type.Object({
	vaultId: Type.Optional(Type.String({ description: "Case.dev vault ID. Defaults to the attached vault." })),
	limit: Type.Optional(
		Type.Integer({
			minimum: 1,
			maximum: CASEDEV_MAX_PAGE_SIZE,
			description: `Objects per page, 1-${CASEDEV_MAX_PAGE_SIZE}. Defaults to ${CASEDEV_MAX_PAGE_SIZE}.`,
		}),
	),
	cursor: Type.Optional(
		Type.String({ description: "next_cursor from the previous call, to fetch the next page. Keep query unchanged." }),
	),
	query: Type.Optional(Type.String({ description: "Case-insensitive filename substring filter." })),
});

const vaultSearchSchema = Type.Object({
	query: Type.String({ description: "Search query." }),
	vaultId: Type.Optional(
		Type.String({ description: "Vault ID. Defaults to the attached/focused vault when available." }),
	),
	method: Type.Optional(
		Type.Union([
			Type.Literal("hybrid"),
			Type.Literal("global"),
			Type.Literal("entity"),
			Type.Literal("fast"),
			Type.Literal("vector"),
			Type.Literal("graph"),
			Type.Literal("local"),
		]),
	),
	limit: Type.Optional(Type.Number({ description: "Maximum number of results." })),
	objectIds: Type.Optional(Type.Array(Type.String({ description: "Restrict search to specific object IDs." }))),
});

const vaultUploadSchema = Type.Object({
	filePath: Type.String({ description: "Local file path to upload." }),
	vaultId: Type.Optional(Type.String({ description: "Destination vault ID. Defaults to the attached vault." })),
	name: Type.Optional(Type.String({ description: "Optional object filename override." })),
	filename: Type.Optional(Type.String({ description: "Optional object filename override." })),
	contentType: Type.Optional(Type.String({ description: "Optional MIME type override." })),
	path: Type.Optional(Type.String({ description: "Optional vault folder path, for example /Discovery/Depositions." })),
	ingest: Type.Optional(Type.Boolean({ description: "Whether to ingest/index the upload. Defaults to true." })),
	storageOnly: Type.Optional(Type.Boolean({ description: "Store the file without ingesting or indexing it." })),
	autoIndex: Type.Optional(Type.Boolean({ description: "Set false to skip ingestion/indexing for this upload." })),
});

const vaultDownloadSchema = Type.Object({
	vaultId: Type.Optional(Type.String({ description: "Source vault ID. Defaults to the attached vault." })),
	objectId: Type.Optional(Type.String({ description: "Object ID to download." })),
	path: Type.Optional(Type.String({ description: "Vault path prefix to download." })),
	outDir: Type.Optional(Type.String({ description: "Local output directory." })),
});

const vaultReadTextSchema = Type.Object({
	vaultId: Type.Optional(Type.String({ description: "Source vault ID. Defaults to the attached vault." })),
	objectId: Type.String({ description: "Object ID to read." }),
	outDir: Type.Optional(Type.String({ description: "Local output directory for the .txt file." })),
	filename: Type.Optional(Type.String({ description: "Optional local filename for the .txt file." })),
});

type VaultListInput = Static<typeof vaultListSchema>;
type VaultGetInput = Static<typeof vaultGetSchema>;
type VaultObjectListInput = Static<typeof vaultObjectListSchema>;
type VaultSearchInput = Static<typeof vaultSearchSchema>;
type VaultUploadInput = Static<typeof vaultUploadSchema>;
type VaultDownloadInput = Static<typeof vaultDownloadSchema>;
type VaultReadTextInput = Static<typeof vaultReadTextSchema>;

function splitEnvList(value: string | undefined): string[] {
	return (value ?? "")
		.split(",")
		.map((entry) => entry.trim())
		.filter((entry) => entry.length > 0);
}

function envVaultId(): string | undefined {
	const value = process.env.CASE_VAULT_ID?.trim();
	return value || undefined;
}

function assertAllowedVaultId(vaultId: string): string {
	const allowedVaultIds = splitEnvList(process.env.CASE_ALLOWED_VAULT_IDS);
	if (allowedVaultIds.length > 0 && !allowedVaultIds.includes(vaultId)) {
		throw new Error(`Vault ${vaultId} is not in CASE_ALLOWED_VAULT_IDS.`);
	}
	return vaultId;
}

function getRenderArgs(args: unknown): Record<string, unknown> {
	return typeof args === "object" && args !== null && !Array.isArray(args) ? (args as Record<string, unknown>) : {};
}

function renderCall(name: string, args: unknown, theme: Theme): Text {
	const summary = Object.entries(getRenderArgs(args))
		.filter(([, value]) => value !== undefined)
		.map(([key, value]) => `${key}=${Array.isArray(value) ? value.join(",") : String(value)}`)
		.join(" ");
	return new Text(
		theme.fg("toolTitle", theme.bold(name)) + (summary ? theme.fg("toolOutput", ` ${summary}`) : ""),
		0,
		0,
	);
}

function renderResult(result: {
	content: Array<{ type: string; text?: string; data?: string; mimeType?: string }>;
}): Text {
	const output = getTextOutput(result, false).trim();
	return new Text(output ? `\n${output}` : "", 0, 0);
}

function resultContent(
	command: string[],
	output: string,
	sources?: CaseDevVaultSource[],
): {
	content: Array<{ type: "text"; text: string }>;
	details: CaseDevToolDetails;
} {
	return {
		content: [{ type: "text", text: output }],
		details: sources && sources.length > 0 ? { command, sources } : { command },
	};
}

function jsonResult(command: string[], data: unknown, sources?: CaseDevVaultSource[]) {
	return resultContent(command, JSON.stringify(data, null, 2), sources);
}

function resolveVaultId(ctx: ExtensionContext, vaultId: string | undefined): string {
	if (vaultId) return assertAllowedVaultId(vaultId);
	const envDefaultVaultId = envVaultId();
	if (envDefaultVaultId) return assertAllowedVaultId(envDefaultVaultId);
	const attachedVault = getAttachedVault(ctx.sessionManager);
	if (attachedVault) return assertAllowedVaultId(attachedVault.id);
	throw new Error("No vaultId provided, CASE_VAULT_ID is not set, and no Case.dev vault is attached.");
}

function shouldSkipIngest(params: VaultUploadInput): boolean {
	return params.ingest === false || params.storageOnly === true || params.autoIndex === false;
}

async function executeVaultUpload(ctx: ExtensionContext, signal: AbortSignal | undefined, params: VaultUploadInput) {
	const vaultId = resolveVaultId(ctx, params.vaultId);
	const filename = params.name ?? params.filename;
	if (/\.docx$/i.test(params.filePath) || (filename && /\.docx$/i.test(filename))) {
		const issues = validateDocxFile(params.filePath);
		if (issues.length > 0) {
			throw new Error(
				`Refusing to upload ${filename ?? params.filePath}: the .docx failed structural validation and Microsoft Word would reject it.\n` +
					`${formatDocxValidationIssues(issues)}\n` +
					"Repair the listed parts in the local file, then run vault_upload again. " +
					"Do not re-upload the same bytes or hand the broken file to the user.",
			);
		}
	}
	const result = await uploadCaseDevVaultFile(
		{ ...ctx, signal },
		{
			vaultId,
			filePath: params.filePath,
			...(filename ? { name: filename } : {}),
			...(params.contentType ? { contentType: params.contentType } : {}),
			...(params.path ? { path: params.path } : {}),
			ingest: !shouldSkipIngest(params),
		},
	);
	return jsonResult(["POST", `/vault/${vaultId}/upload`], result);
}

function normalizeVaultPath(path: string): string {
	const trimmed = path.trim();
	if (!trimmed || trimmed === "/") return "/";
	const withLeadingSlash = trimmed.startsWith("/") ? trimmed : `/${trimmed}`;
	return withLeadingSlash.replace(/\/{2,}/g, "/").replace(/\/+$/, "");
}

/**
 * The payload the model reads for one page. A model handed 200 of 3,000 files
 * has no other signal that it is not seeing the whole vault, so an incomplete
 * page says so in plain words, next to the numbers.
 */
function describeObjectPage(
	vaultId: string,
	page: Awaited<ReturnType<typeof listCaseDevVaultObjectsPage>>,
	params: VaultObjectListInput,
) {
	const count = page.objects.length;
	const of = page.total === undefined ? "" : ` of ${page.total}`;
	const filter = params.query ? ` matching "${params.query}"` : "";
	return {
		vaultId,
		objects: page.objects,
		count,
		...(page.total === undefined ? {} : { total: page.total }),
		complete: !page.hasMore,
		has_more: page.hasMore,
		next_cursor: page.nextCursor,
		...(page.hasMore
			? {
					note: `INCOMPLETE: showing ${count}${of} objects${filter}. Call casedev_vault_object_list again with cursor="${page.nextCursor}"${params.query ? " and the same query" : ""} for the next page, pass query to filter by filename, or use casedev_vault_search to find content.`,
				}
			: {}),
	};
}

function objectMatchesPath(object: CaseDevVaultObjectRecord, requestedPath: string): boolean {
	const normalized = normalizeVaultPath(requestedPath);
	const candidates = [object.path, object.filename, object.name]
		.filter((value): value is string => typeof value === "string" && value.length > 0)
		.map(normalizeVaultPath);
	return candidates.some((candidate) => candidate === normalized || candidate.startsWith(`${normalized}/`));
}

async function downloadVaultPath(ctx: ExtensionContext, vaultId: string, path: string, outDir: string) {
	const objects = await listCaseDevVaultObjects(ctx, vaultId);
	const matches = objects.filter((object) => objectMatchesPath(object, path));
	if (matches.length === 0) {
		throw new Error(`No vault objects matched path prefix: ${path}`);
	}
	const downloads = [];
	for (const object of matches) {
		downloads.push(
			await downloadCaseDevVaultObject(ctx, {
				vaultId,
				objectId: object.id,
				outDir,
				filename: object.filename ?? object.name ?? object.id,
			}),
		);
	}
	return {
		vaultId,
		path,
		count: downloads.length,
		downloads,
	};
}

const DOWNLOAD_CONTENT_NOTE =
	"This is the original file (raw bytes). To read or analyze the document's content, use vault_read_text — it returns the extracted, page-numbered text.";

// Case.dev returns the passage of each chunk that matches the query, up to
// 2,000 characters. Cutting it further can remove the match itself. The result
// cap leaves room for ten full passages plus their metadata.
const SEARCH_SNIPPET_MAX_CHARS = 2_000;
const SEARCH_RESULT_MAX_CHARS = 28_000;
const SEARCH_RESULT_NOTE =
	"Each result shows the passage that best matches the query, not the whole document. If text_truncated is true, or before concluding that something is not in a document, use vault_read_text on it.";

function trimSearchText(value: unknown): unknown {
	if (typeof value === "string") {
		return value.length > SEARCH_SNIPPET_MAX_CHARS ? `${value.slice(0, SEARCH_SNIPPET_MAX_CHARS)}…` : value;
	}
	if (Array.isArray(value)) return value.map(trimSearchText);
	if (typeof value === "object" && value !== null) {
		const out: Record<string, unknown> = {};
		for (const [k, v] of Object.entries(value)) {
			out[k] = trimSearchText(v);
		}
		return out;
	}
	return value;
}

// Search results come back from the API with full chunk text — 50 results can
// be ~46K chars, and tool results are billed model context on every later
// call in the session. Trim snippets, then drop trailing results until the
// serialized payload fits the cap; the note steers agents to vault_read_text
// + grep for full passages (the file on disk is free; tool results are not).
function capSearchResult(data: unknown): { payload: unknown; omitted: number } {
	let payload = trimSearchText(data);
	let omitted = 0;
	const serialized = () => JSON.stringify(payload, null, 2).length;
	if (serialized() <= SEARCH_RESULT_MAX_CHARS) return { payload, omitted };
	if (typeof payload === "object" && payload !== null && !Array.isArray(payload)) {
		const record = { ...(payload as Record<string, unknown>) };
		for (const key of ["chunks", "results", "matches", "data"]) {
			const list = record[key];
			if (Array.isArray(list)) {
				const capped = [...list];
				while (
					capped.length > 1 &&
					JSON.stringify({ ...record, [key]: capped }, null, 2).length > SEARCH_RESULT_MAX_CHARS
				) {
					capped.pop();
					omitted += 1;
				}
				record[key] = capped;
				payload = record;
				break;
			}
		}
	}
	return { payload, omitted };
}

const SOURCE_SNIPPET_MAX_CHARS = 300;
const SOURCE_FULLTEXT_MAX_CHARS = 16_000;
const SOURCES_MAX = 20;

function sourceString(value: unknown): string | undefined {
	return typeof value === "string" && value.trim() ? value : undefined;
}

function sourceNumber(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function sourcePageRange(rec: Record<string, unknown>): string | undefined {
	const start = sourceNumber(rec.page_start) ?? sourceNumber(rec.pageStart);
	if (start === undefined) return undefined;
	const end = sourceNumber(rec.page_end) ?? sourceNumber(rec.pageEnd);
	return end !== undefined && end !== start ? `${start}–${end}` : `${start}`;
}

// One source per document, built from the UNCAPPED search payload: the text
// result drops snippets and trailing results to bound model context, but the
// sources drawer and the citation verifier need real passage text and page
// spans. The payload shape is provider JSON, so extraction is defensive —
// unknown shapes yield no sources, never an error.
function extractVaultSearchSources(data: unknown): CaseDevVaultSource[] {
	if (typeof data !== "object" || data === null || Array.isArray(data)) return [];
	const record = data as Record<string, unknown>;
	let list: unknown[] | undefined;
	for (const key of ["chunks", "results", "matches", "data"]) {
		const candidate = record[key];
		if (Array.isArray(candidate)) {
			list = candidate;
			break;
		}
	}
	if (!list) return [];
	const byObject = new Map<string, CaseDevVaultSource>();
	for (const item of list) {
		if (typeof item !== "object" || item === null || Array.isArray(item)) continue;
		const rec = item as Record<string, unknown>;
		const objectId =
			sourceString(rec.object_id) ??
			sourceString(rec.objectId) ??
			sourceString(rec.document_id) ??
			sourceString(rec.documentId);
		if (!objectId) continue;
		const text =
			sourceString(rec.text) ??
			sourceString(rec.content) ??
			sourceString(rec.chunk_text) ??
			sourceString(rec.snippet);
		const chunkIndex = sourceNumber(rec.chunk_index) ?? sourceNumber(rec.chunkIndex);
		const pages = sourcePageRange(rec);
		const existing = byObject.get(objectId);
		if (existing) {
			if (text && (existing.fullText?.length ?? 0) + text.length + 2 <= SOURCE_FULLTEXT_MAX_CHARS) {
				existing.fullText = existing.fullText ? `${existing.fullText}\n\n${text}` : text;
			}
			if (chunkIndex !== undefined) {
				existing.chunkIndices = [...(existing.chunkIndices ?? []), chunkIndex];
			}
			if (pages && existing.pages && !existing.pages.split(", ").includes(pages)) {
				existing.pages = `${existing.pages}, ${pages}`;
			}
			continue;
		}
		if (byObject.size >= SOURCES_MAX) continue;
		const source: CaseDevVaultSource = {
			type: "vault",
			object_id: objectId,
			title:
				sourceString(rec.filename) ??
				sourceString(rec.object_name) ??
				sourceString(rec.name) ??
				sourceString(rec.title) ??
				objectId,
		};
		if (text) {
			source.snippet = text.length > SOURCE_SNIPPET_MAX_CHARS ? `${text.slice(0, SOURCE_SNIPPET_MAX_CHARS)}…` : text;
			source.fullText = text.slice(0, SOURCE_FULLTEXT_MAX_CHARS);
		}
		if (pages) source.pages = pages;
		if (chunkIndex !== undefined) source.chunkIndices = [chunkIndex];
		const totalChunks = sourceNumber(rec.total_chunks) ?? sourceNumber(rec.totalChunks);
		if (totalChunks !== undefined) source.totalChunks = totalChunks;
		byObject.set(objectId, source);
	}
	return [...byObject.values()];
}

function searchToolResult(command: string[], data: unknown) {
	const { payload, omitted } = capSearchResult(data);
	const body: Record<string, unknown> = { note: SEARCH_RESULT_NOTE };
	if (omitted > 0) {
		body.omittedResults = `${omitted} result(s) omitted to bound output size — narrow the query or lower limit.`;
	}
	if (typeof payload === "object" && payload !== null && !Array.isArray(payload)) {
		Object.assign(body, payload as Record<string, unknown>);
	} else {
		body.results = payload;
	}
	return resultContent(command, JSON.stringify(body, null, 2), extractVaultSearchSources(data));
}

async function executeVaultReadText(
	ctx: ExtensionContext,
	signal: AbortSignal | undefined,
	params: VaultReadTextInput,
) {
	const vaultId = resolveVaultId(ctx, params.vaultId);
	const result = await readCaseDevVaultObjectText(
		{ ...ctx, signal },
		{
			vaultId,
			objectId: params.objectId,
			outDir: params.outDir ?? ctx.cwd,
			...(params.filename ? { filename: params.filename } : {}),
		},
	);
	const title =
		result.path
			.split(/[\\/]/)
			.pop()
			?.replace(/\.txt$/, "") || result.objectId;
	return jsonResult(["GET", `/vault/${vaultId}/objects/${params.objectId}/text`], result, [
		{ type: "vault", object_id: result.objectId, title },
	]);
}

export function createCaseDevVaultTools(): ToolDefinition[] {
	return [
		{
			name: "casedev_vault_list",
			label: "case.dev vault list",
			description: "List Case.dev vaults available to the configured Case.dev API key.",
			promptSnippet: "List Case.dev vaults available to the configured API key.",
			parameters: vaultListSchema,
			async execute(_toolCallId, params: VaultListInput, signal, _onUpdate, ctx) {
				const vaults = await listCaseDevVaults({ ...ctx, signal });
				return jsonResult(params.wide ? ["GET", "/vault", "--wide"] : ["GET", "/vault"], {
					vaults,
					total: vaults.length,
				});
			},
			renderCall: (args, theme) => renderCall("case.dev vault list", args, theme),
			renderResult,
		},
		{
			name: "casedev_vault_get",
			label: "case.dev vault get",
			description: "Get metadata for one Case.dev vault.",
			promptSnippet: "Get Case.dev vault metadata by vault ID.",
			parameters: vaultGetSchema,
			async execute(_toolCallId, params: VaultGetInput, signal, _onUpdate, ctx) {
				const vaultId = resolveVaultId(ctx, params.vaultId);
				const vault = await getCaseDevVault({ ...ctx, signal }, vaultId);
				return jsonResult(["GET", `/vault/${vaultId}`], vault);
			},
			renderCall: (args, theme) => renderCall("case.dev vault get", args, theme),
			renderResult,
		},
		{
			name: "casedev_vault_object_list",
			label: "case.dev vault objects",
			description: `List objects in a Case.dev vault, oldest first, up to ${CASEDEV_MAX_PAGE_SIZE} per call. If has_more is true the list is INCOMPLETE: fetch the next page with cursor, narrow it with query, or use casedev_vault_search before concluding anything about the whole vault.`,
			promptSnippet: "List objects in a Case.dev vault (paged; check has_more).",
			parameters: vaultObjectListSchema,
			async execute(_toolCallId, params: VaultObjectListInput, signal, _onUpdate, ctx) {
				const vaultId = resolveVaultId(ctx, params.vaultId);
				const page = await listCaseDevVaultObjectsPage({ ...ctx, signal }, vaultId, {
					limit: params.limit,
					cursor: params.cursor,
					query: params.query,
					includeTotal: true,
				});
				return jsonResult(["GET", `/vault/${vaultId}/objects`], describeObjectPage(vaultId, page, params));
			},
			renderCall: (args, theme) => renderCall("case.dev vault objects", args, theme),
			renderResult,
		},
		{
			name: "casedev_vault_search",
			label: "case.dev vault search",
			description: "Search Case.dev vault content with hybrid, vector, graph, keyword, or entity search.",
			promptSnippet: "Search Case.dev vault content.",
			promptGuidelines: [
				"Use casedev_vault_search for document-vault search before guessing about matter documents.",
			],
			parameters: vaultSearchSchema,
			async execute(_toolCallId, params: VaultSearchInput, signal, _onUpdate, ctx) {
				const vaultId = resolveVaultId(ctx, params.vaultId);
				const result = await searchCaseDevVault({ ...ctx, signal }, vaultId, params);
				return searchToolResult(["POST", `/vault/${vaultId}/search`], result);
			},
			renderCall: (args, theme) => renderCall("case.dev vault search", args, theme),
			renderResult,
		},
		{
			name: "casedev_vault_upload",
			label: "case.dev vault upload",
			description: "Upload a local file into a Case.dev vault.",
			promptSnippet: "Upload a local file into a Case.dev vault.",
			parameters: vaultUploadSchema,
			async execute(_toolCallId, params: VaultUploadInput, signal, _onUpdate, ctx) {
				return executeVaultUpload(ctx, signal, params);
			},
			renderCall: (args, theme) => renderCall("case.dev vault upload", args, theme),
			renderResult,
		},
		{
			name: "casedev_vault_download",
			label: "case.dev vault download",
			description:
				"Download an object or path prefix from a Case.dev vault as the ORIGINAL file (raw bytes, often a scanned PDF with no text layer). To read or analyze document CONTENT, use casedev_vault_read_text instead.",
			promptSnippet: "Download a Case.dev vault object or path prefix.",
			parameters: vaultDownloadSchema,
			async execute(_toolCallId, params: VaultDownloadInput, signal, _onUpdate, ctx) {
				if (!params.objectId && !params.path) {
					throw new Error("Provide objectId or path.");
				}
				const vaultId = resolveVaultId(ctx, params.vaultId);
				const scopedCtx = { ...ctx, signal };
				if (params.objectId) {
					const objects = await listCaseDevVaultObjects(scopedCtx, vaultId);
					const object = objects.find((item) => item.id === params.objectId);
					const result = await downloadCaseDevVaultObject(scopedCtx, {
						vaultId,
						objectId: params.objectId,
						outDir: params.outDir ?? ctx.cwd,
						filename: object?.filename ?? object?.name ?? params.objectId,
					});
					const payload =
						object?.ingestionStatus === "completed" ? { ...result, note: DOWNLOAD_CONTENT_NOTE } : result;
					return jsonResult(["GET", `/vault/${vaultId}/objects/${params.objectId}/download`], payload, [
						{
							type: "vault",
							object_id: params.objectId,
							title: object?.filename ?? object?.name ?? params.objectId,
						},
					]);
				}
				const result = await downloadVaultPath(scopedCtx, vaultId, params.path!, params.outDir ?? ctx.cwd);
				return jsonResult(["GET", `/vault/${vaultId}/objects`, "download-path", params.path!], result);
			},
			renderCall: (args, theme) => renderCall("case.dev vault download", args, theme),
			renderResult,
		},
		{
			name: "casedev_vault_read_text",
			label: "case.dev vault read text",
			description:
				"Write the full extracted text of an ingested Case.dev vault object into the workspace as a .txt file, page-numbered when the source is paginated. Short documents also come back in full in the result, so there is no need to open the file. For longer ones, locate content with grep -n and read only narrow line ranges around matches; never page the full text into the conversation.",
			promptSnippet: "Read a Case.dev vault object's extracted text (short ones inline, all into the workspace).",
			parameters: vaultReadTextSchema,
			async execute(_toolCallId, params: VaultReadTextInput, signal, _onUpdate, ctx) {
				return executeVaultReadText(ctx, signal, params);
			},
			renderCall: (args, theme) => renderCall("case.dev vault read text", args, theme),
			renderResult,
		},
		{
			name: "vault_list",
			label: "vault_list",
			description: "List the matter document vaults available to this worker.",
			promptSnippet: "List available case.dev vaults",
			parameters: vaultListSchema,
			async execute(_toolCallId, params: VaultListInput, signal, _onUpdate, ctx) {
				const vaults = await listCaseDevVaults({ ...ctx, signal });
				return jsonResult(params.wide ? ["GET", "/vault", "--wide"] : ["GET", "/vault"], {
					vaults,
					total: vaults.length,
				});
			},
			renderCall: (args, theme) => renderCall("vault_list", args, theme),
			renderResult,
		},
		{
			name: "vault_search",
			label: "vault_search",
			description: "Search matter documents in a vault. Use this before answering matter-document questions.",
			promptSnippet: "Search matter documents in a vault",
			parameters: vaultSearchSchema,
			async execute(_toolCallId, params: VaultSearchInput, signal, _onUpdate, ctx) {
				const vaultId = resolveVaultId(ctx, params.vaultId);
				const result = await searchCaseDevVault({ ...ctx, signal }, vaultId, params);
				return searchToolResult(["POST", `/vault/${vaultId}/search`], result);
			},
			renderCall: (args, theme) => renderCall("vault_search", args, theme),
			renderResult,
		},
		{
			name: "vault_upload",
			label: "vault_upload",
			description:
				"Upload a workspace file to a matter vault. Set storageOnly=true or autoIndex=false for generated deliverables that should land in the matter without ingestion.",
			promptSnippet: "Upload a workspace file to a matter vault",
			parameters: vaultUploadSchema,
			async execute(_toolCallId, params: VaultUploadInput, signal, _onUpdate, ctx) {
				return executeVaultUpload(ctx, signal, params);
			},
			renderCall: (args, theme) => renderCall("vault_upload", args, theme),
			renderResult,
		},
		{
			name: "vault_download",
			label: "vault_download",
			description:
				"Download a matter document's ORIGINAL file (raw bytes, often a scanned PDF with no text layer) into the workspace. Use for file manipulation: page extraction, format conversion, serving faithful copies. To read or analyze document CONTENT, use vault_read_text instead.",
			promptSnippet: "Download a matter document into the workspace",
			parameters: vaultDownloadSchema,
			async execute(_toolCallId, params: VaultDownloadInput, signal, _onUpdate, ctx) {
				if (!params.objectId && !params.path) {
					throw new Error("Provide objectId or path.");
				}
				const vaultId = resolveVaultId(ctx, params.vaultId);
				const scopedCtx = { ...ctx, signal };
				if (params.objectId) {
					const objects = await listCaseDevVaultObjects(scopedCtx, vaultId);
					const object = objects.find((item) => item.id === params.objectId);
					const result = await downloadCaseDevVaultObject(scopedCtx, {
						vaultId,
						objectId: params.objectId,
						outDir: params.outDir ?? ctx.cwd,
						filename: object?.filename ?? object?.name ?? params.objectId,
					});
					const payload =
						object?.ingestionStatus === "completed" ? { ...result, note: DOWNLOAD_CONTENT_NOTE } : result;
					return jsonResult(["GET", `/vault/${vaultId}/objects/${params.objectId}/download`], payload, [
						{
							type: "vault",
							object_id: params.objectId,
							title: object?.filename ?? object?.name ?? params.objectId,
						},
					]);
				}
				const result = await downloadVaultPath(scopedCtx, vaultId, params.path!, params.outDir ?? ctx.cwd);
				return jsonResult(["GET", `/vault/${vaultId}/objects`, "download-path", params.path!], result);
			},
			renderCall: (args, theme) => renderCall("vault_download", args, theme),
			renderResult,
		},
		{
			name: "vault_read_text",
			label: "vault_read_text",
			description:
				"Write the full extracted text of an ingested matter document into the workspace as a .txt file, page-numbered when the source is paginated. The right tool for comprehensively analyzing document content at any size. Short documents also come back in full in the result, so there is no need to open the file. For longer ones, locate content with grep -n and read only narrow line ranges around matches; never page the full text into the conversation.",
			promptSnippet: "Read a matter document's extracted text (short ones inline, all into the workspace)",
			promptGuidelines: [
				"Originals from vault_download are raw bytes and often scanned images; use vault_read_text for a bounded excerpt and targeted vault searches for additional context.",
			],
			parameters: vaultReadTextSchema,
			async execute(_toolCallId, params: VaultReadTextInput, signal, _onUpdate, ctx) {
				return executeVaultReadText(ctx, signal, params);
			},
			renderCall: (args, theme) => renderCall("vault_read_text", args, theme),
			renderResult,
		},
	];
}
