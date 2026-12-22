import { createReadStream, createWriteStream } from "node:fs";
import { mkdir, stat, writeFile } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { basename, relative, resolve } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ReadableStream as WebReadableStream } from "node:stream/web";
import type { ExtensionContext } from "../core/extensions/types.ts";
import { getCaseDevApiKey } from "./casedev-cli.ts";

const DEFAULT_CASEDEV_API_BASE_URL = "https://api.case.dev";

export interface CaseDevVaultRecord {
	id: string;
	name: string;
	totalObjects?: number;
}

export interface CaseDevVaultObjectRecord {
	id: string;
	filename?: string;
	name?: string;
	path?: string;
	contentType?: string;
	sizeBytes?: number;
	ingestionStatus?: string;
}

/** One page of a vault's objects, and whether the listing is complete. */
export interface CaseDevVaultObjectPage {
	objects: CaseDevVaultObjectRecord[];
	/** True when more objects exist beyond this page: the list is incomplete. */
	hasMore: boolean;
	nextCursor: string | null;
	/** Objects matching the filters across every page, when Case.dev reported it. */
	total?: number;
}

export interface CaseDevVaultObjectPageParams {
	/** Objects per page, 1-200. */
	limit?: number;
	/** `nextCursor` from the previous page. */
	cursor?: string;
	/** Case-insensitive filename substring. */
	query?: string;
	/** Ask Case.dev for the total across pages (one extra aggregate). */
	includeTotal?: boolean;
}

/** Case.dev's maximum page size for its list endpoints. */
export const CASEDEV_MAX_PAGE_SIZE = 200;

/** Stops a misbehaving server from paging forever. 1000 x 200 = 200k rows. */
const MAX_PAGES = 1000;

export interface CaseDevVaultUploadParams {
	vaultId: string;
	filePath: string;
	name?: string;
	contentType?: string;
	path?: string;
	ingest?: boolean;
}

export interface CaseDevVaultReplaceParams {
	vaultId: string;
	objectId: string;
	filePath: string;
	contentType: string;
}

export interface CaseDevVaultDownloadParams {
	vaultId: string;
	objectId: string;
	outDir: string;
	filename?: string;
}

export interface CaseDevVaultReadTextParams {
	vaultId: string;
	objectId: string;
	outDir: string;
	filename?: string;
}

export interface CaseDevVaultSearchParams {
	query: string;
	method?: "hybrid" | "global" | "entity" | "fast" | "vector" | "graph" | "local";
	limit?: number;
	objectIds?: string[];
}

function getCaseDevApiBaseUrl(): string {
	return (
		process.env.CASEDEV_API_BASE_URL ||
		process.env.CASEDEV_BASE_URL ||
		process.env.CASE_API_URL ||
		DEFAULT_CASEDEV_API_BASE_URL
	).replace(/\/+$/, "");
}

function getCaseDevVercelProtectionHeaders(): Record<string, string> {
	const bypass = process.env.CASEDEV_VERCEL_PROTECTION_BYPASS;
	return bypass ? { "x-vercel-protection-bypass": bypass } : {};
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readVaultRecord(value: unknown): CaseDevVaultRecord | undefined {
	if (!isRecord(value)) return undefined;
	if (typeof value.id !== "string" || value.id.length === 0) return undefined;
	if (typeof value.name !== "string" || value.name.length === 0) return undefined;
	return {
		id: value.id,
		name: value.name,
		totalObjects: typeof value.totalObjects === "number" ? value.totalObjects : undefined,
	};
}

function readVaultObjectRecord(value: unknown): CaseDevVaultObjectRecord | undefined {
	if (!isRecord(value)) return undefined;
	const id = typeof value.id === "string" ? value.id : typeof value.objectId === "string" ? value.objectId : undefined;
	if (!id) return undefined;
	return {
		id,
		filename: typeof value.filename === "string" ? value.filename : undefined,
		name: typeof value.name === "string" ? value.name : undefined,
		contentType: typeof value.contentType === "string" ? value.contentType : undefined,
		sizeBytes: typeof value.sizeBytes === "number" ? value.sizeBytes : undefined,
		ingestionStatus: typeof value.ingestionStatus === "string" ? value.ingestionStatus : undefined,
		path:
			typeof value.path === "string"
				? value.path
				: typeof value.relativePath === "string"
					? value.relativePath
					: undefined,
	};
}

function collectVaultObjectRecords(value: unknown): CaseDevVaultObjectRecord[] {
	if (Array.isArray(value)) {
		return value
			.map(readVaultObjectRecord)
			.filter((record): record is CaseDevVaultObjectRecord => record !== undefined);
	}
	if (!isRecord(value)) return [];
	for (const key of ["objects", "items", "data", "results"]) {
		const records = collectVaultObjectRecords(value[key]);
		if (records.length > 0) return records;
	}
	const record = readVaultObjectRecord(value);
	return record ? [record] : [];
}

async function readResponseBody(response: Response): Promise<unknown> {
	const text = await response.text();
	if (!text) return {};
	const contentType = response.headers.get("content-type") ?? "";
	if (contentType.includes("application/json")) {
		return JSON.parse(text) as unknown;
	}
	try {
		return JSON.parse(text) as unknown;
	} catch {
		return text;
	}
}

function stringifyApiError(data: unknown): string {
	if (typeof data === "string") return data;
	if (isRecord(data)) {
		const message = data.error ?? data.message;
		if (typeof message === "string" && message.length > 0) return message;
	}
	return JSON.stringify(data);
}

export async function caseDevApiRequest<T = unknown>(
	ctx: ExtensionContext,
	method: string,
	path: string,
	options?: {
		body?: unknown;
		signal?: AbortSignal;
	},
): Promise<T> {
	const apiKey = await getCaseDevApiKey(ctx);
	const response = await fetch(`${getCaseDevApiBaseUrl()}${path}`, {
		method,
		headers: {
			Authorization: `Bearer ${apiKey}`,
			...getCaseDevVercelProtectionHeaders(),
			...(options?.body === undefined ? {} : { "Content-Type": "application/json" }),
		},
		body: options?.body === undefined ? undefined : JSON.stringify(options.body),
		signal: options?.signal,
	});
	const data = await readResponseBody(response);
	if (!response.ok) {
		throw new Error(`Case.dev API ${method} ${path} failed (${response.status}): ${stringifyApiError(data)}`);
	}
	return data as T;
}

interface ListPagination {
	hasMore: boolean;
	nextCursor: string | null;
}

/**
 * Case.dev list endpoints page with `pagination: { has_more, next_cursor }`.
 * A response without it comes from a server that does not page, and so holds
 * the whole list.
 */
function readPagination(data: unknown): ListPagination {
	const pagination = isRecord(data) && isRecord(data.pagination) ? data.pagination : undefined;
	const nextCursor = typeof pagination?.next_cursor === "string" ? pagination.next_cursor : null;
	return { hasMore: pagination?.has_more === true && nextCursor !== null, nextCursor };
}

/**
 * Fetch every page of a Case.dev list, following cursors to the end. Always
 * asks for full pages, so a list larger than the server's default page is never
 * silently cut short once Case.dev bounds its lists by default.
 */
async function collectAllPages<T>(
	fetchPage: (query: URLSearchParams) => Promise<unknown>,
	readItems: (data: unknown) => T[],
): Promise<T[]> {
	const items: T[] = [];
	const seen = new Set<string>();
	let cursor: string | null = null;
	for (let page = 0; page < MAX_PAGES; page += 1) {
		const query = new URLSearchParams({ limit: String(CASEDEV_MAX_PAGE_SIZE) });
		if (cursor) query.set("cursor", cursor);
		const data = await fetchPage(query);
		items.push(...readItems(data));
		const { hasMore, nextCursor } = readPagination(data);
		if (!hasMore) return items;
		if (seen.has(nextCursor!)) throw new Error("Case.dev pagination did not advance.");
		seen.add(nextCursor!);
		cursor = nextCursor;
	}
	throw new Error(`Case.dev list exceeded ${MAX_PAGES} pages.`);
}

export async function listCaseDevVaults(ctx: ExtensionContext): Promise<CaseDevVaultRecord[]> {
	return collectAllPages(
		(query) => caseDevApiRequest(ctx, "GET", `/vault?${query}`, { signal: ctx.signal }),
		(data) => {
			if (!isRecord(data) || !Array.isArray(data.vaults)) {
				throw new Error("Case.dev returned invalid vault list metadata.");
			}
			return data.vaults.map(readVaultRecord).filter((vault): vault is CaseDevVaultRecord => vault !== undefined);
		},
	);
}

export async function getCaseDevVault(ctx: ExtensionContext, vaultId: string): Promise<CaseDevVaultRecord> {
	const data = await caseDevApiRequest(ctx, "GET", `/vault/${encodeURIComponent(vaultId)}`, { signal: ctx.signal });
	const vault = readVaultRecord(data);
	if (!vault) {
		throw new Error("Case.dev returned invalid vault metadata.");
	}
	return vault;
}

/**
 * Every object in a vault, across all pages, oldest first. `query` narrows the
 * listing to filenames containing it; a Case.dev that predates the filter
 * returns the whole vault, so callers still match names themselves.
 */
export async function listCaseDevVaultObjects(
	ctx: ExtensionContext,
	vaultId: string,
	options?: { query?: string },
): Promise<CaseDevVaultObjectRecord[]> {
	return collectAllPages((query) => {
		if (options?.query) query.set("query", options.query);
		return caseDevApiRequest(ctx, "GET", `/vault/${encodeURIComponent(vaultId)}/objects?${query}`, {
			signal: ctx.signal,
		});
	}, collectVaultObjectRecords);
}

/**
 * One page of a vault's objects. For a caller — an agent — that must be told
 * when it is not seeing the whole vault, rather than handed everything.
 */
export async function listCaseDevVaultObjectsPage(
	ctx: ExtensionContext,
	vaultId: string,
	params: CaseDevVaultObjectPageParams = {},
): Promise<CaseDevVaultObjectPage> {
	const query = new URLSearchParams({ limit: String(params.limit ?? CASEDEV_MAX_PAGE_SIZE) });
	if (params.cursor) query.set("cursor", params.cursor);
	if (params.query) query.set("query", params.query);
	if (params.includeTotal) query.set("include_totals", "true");
	const data = await caseDevApiRequest(ctx, "GET", `/vault/${encodeURIComponent(vaultId)}/objects?${query}`, {
		signal: ctx.signal,
	});
	const records = collectVaultObjectRecords(data);
	if (!isRecord(data) || !isRecord(data.pagination)) {
		// A Case.dev that predates paging ignored limit, cursor and query and
		// returned the whole vault, so apply the filename filter here.
		const needle = params.query?.toLowerCase();
		const objects = needle
			? records.filter((object) => (object.filename ?? object.name ?? "").toLowerCase().includes(needle))
			: records;
		return { objects, hasMore: false, nextCursor: null, total: objects.length };
	}
	const { hasMore, nextCursor } = readPagination(data);
	const totals = isRecord(data.totals) ? data.totals : undefined;
	const total = typeof totals?.objects === "number" ? totals.objects : undefined;
	return { objects: records, hasMore, nextCursor, ...(total === undefined ? {} : { total }) };
}

export async function searchCaseDevVault(
	ctx: ExtensionContext,
	vaultId: string,
	params: CaseDevVaultSearchParams,
): Promise<unknown> {
	const body: Record<string, unknown> = {
		query: params.query,
	};
	if (params.method) body.method = params.method;
	if (params.limit !== undefined) body.topK = params.limit;
	if (params.objectIds && params.objectIds.length > 0) {
		body.filters = { object_id: params.objectIds.length === 1 ? params.objectIds[0] : params.objectIds };
	}
	return caseDevApiRequest(ctx, "POST", `/vault/${encodeURIComponent(vaultId)}/search`, {
		body,
		signal: ctx.signal,
	});
}

function safeOutputPath(outDir: string, filename: string): string {
	const root = resolve(outDir);
	const cleanName =
		basename(filename)
			.replace(/[\r\n]/g, "")
			.trim() || "download";
	const outputPath = resolve(root, cleanName);
	const rel = relative(root, outputPath);
	if (rel === "" || rel === ".." || rel.startsWith("../") || rel.startsWith("..\\")) {
		throw new Error(`Unsafe download filename: ${filename}`);
	}
	return outputPath;
}

export async function downloadCaseDevVaultObject(
	ctx: ExtensionContext,
	params: CaseDevVaultDownloadParams,
): Promise<{ objectId: string; path: string; bytes: number }> {
	const apiKey = await getCaseDevApiKey(ctx);
	const response = await fetch(
		`${getCaseDevApiBaseUrl()}/vault/${encodeURIComponent(params.vaultId)}/objects/${encodeURIComponent(params.objectId)}/download`,
		{
			method: "GET",
			headers: { Authorization: `Bearer ${apiKey}`, ...getCaseDevVercelProtectionHeaders() },
			signal: ctx.signal,
		},
	);
	if (!response.ok) {
		const body = await readResponseBody(response).catch(() => "");
		throw new Error(
			`Case.dev API GET /vault/${params.vaultId}/objects/${params.objectId}/download failed (${response.status}): ${stringifyApiError(body)}`,
		);
	}
	if (!response.body) {
		throw new Error(
			`Case.dev API GET /vault/${params.vaultId}/objects/${params.objectId}/download returned an empty body`,
		);
	}
	await mkdir(params.outDir, { recursive: true });
	const outputPath = safeOutputPath(params.outDir, params.filename ?? params.objectId);
	// Stream to disk: buffering the whole object holds the full file in memory
	// and gets the runtime OOM-killed on multi-GB originals (CD-1284).
	await pipeline(Readable.fromWeb(response.body as WebReadableStream<Uint8Array>), createWriteStream(outputPath));
	const stats = await stat(outputPath);
	return { objectId: params.objectId, path: outputPath, bytes: stats.size };
}

/**
 * Text up to this length (about four pages) is returned with the result. A
 * path alone costs the model two or three more steps to read the same text
 * back, and every step resends the whole conversation.
 */
const INLINE_TEXT_MAX_CHARS = 8_000;

export async function readCaseDevVaultObjectText(
	ctx: ExtensionContext,
	params: CaseDevVaultReadTextParams,
): Promise<{ objectId: string; path: string; chars: number; pageMarkers: number; note: string; text?: string }> {
	const payload = await caseDevApiRequest<{ text?: unknown; metadata?: { filename?: unknown } }>(
		ctx,
		"GET",
		`/vault/${encodeURIComponent(params.vaultId)}/objects/${encodeURIComponent(params.objectId)}/text`,
		{ signal: ctx.signal },
	);
	const text = typeof payload?.text === "string" ? payload.text : "";
	if (!text) {
		throw new Error(
			`Case.dev returned no extracted text for object ${params.objectId}; the object may not be ingested yet.`,
		);
	}
	const metadataFilename = typeof payload?.metadata?.filename === "string" ? payload.metadata.filename : undefined;
	const baseName = params.filename ?? metadataFilename ?? params.objectId;
	const filename = baseName.endsWith(".txt") ? baseName : `${baseName}.txt`;
	await mkdir(params.outDir, { recursive: true });
	const outputPath = safeOutputPath(params.outDir, filename);
	// The full text is written to disk deliberately: files on disk are outside
	// model context and cost nothing, and grep over the complete text is what
	// makes comprehensive large-document analysis possible. Context safety is
	// enforced where the cost is — per-result output caps on read/grep/bash —
	// not by truncating the file (which silently breaks any search past the
	// cut and does nothing for other large files in the workspace).
	await writeFile(outputPath, text, "utf8");
	const pageMarkers = (text.match(/^--- Page \d+ ---$/gm) ?? []).length;
	const inline = text.length <= INLINE_TEXT_MAX_CHARS;
	const usage = inline
		? "The full text is in `text` below; do not read the file again."
		: 'Locate content with `grep -n "pattern" <path>` and read only narrow line ranges around matches. Never page through the full text — it is too large for the conversation.';
	return {
		objectId: params.objectId,
		path: outputPath,
		chars: text.length,
		pageMarkers,
		note:
			(pageMarkers > 0
				? "Text contains --- Page N --- markers. Each marker starts page N, so a passage is on the page of the nearest marker above it; cite findings by that page number. "
				: "This document has no page markers, so it has no page numbers to cite. ") + usage,
		...(inline ? { text } : {}),
	};
}

/**
 * PUT a local file to a presigned URL, streaming it from disk.
 *
 * Deliberately not `fetch`: the previous implementation (readFile + typed-array
 * copy + fetch's own copy of buffer bodies) held ~4x the file size in the agent
 * process and OOM-killed the 4 GB sandbox on 700 MB+ deliverables (CD-1604).
 * A file-backed Blob body is no better on Node 22 — undici materializes the
 * whole Blob before writing (measured: live ArrayBuffers == file size). A
 * ReadableStream body would stream but forces chunked transfer encoding,
 * which presigned S3 PUTs reject. `http.request` with an explicit
 * Content-Length and a piped read stream is constant-memory (~50 MB peak at
 * 3 GB, measured) and honours socket backpressure.
 */
export async function putFileToPresignedUrl(params: {
	url: string;
	filePath: string;
	sizeBytes: number;
	contentType: string;
	signal?: AbortSignal;
}): Promise<{ ok: boolean; status: number; etag: string | null }> {
	const target = new URL(params.url);
	const request = target.protocol === "http:" ? httpRequest : httpsRequest;
	return new Promise((resolve, reject) => {
		const req = request(
			target,
			{
				method: "PUT",
				headers: { "Content-Type": params.contentType, "Content-Length": String(params.sizeBytes) },
				signal: params.signal,
			},
			(res) => {
				const status = res.statusCode ?? 0;
				const etagHeader = res.headers.etag;
				const etag = Array.isArray(etagHeader) ? (etagHeader[0] ?? null) : (etagHeader ?? null);
				// Drain the response so the socket is released.
				res.resume();
				res.on("end", () => resolve({ ok: status >= 200 && status < 300, status, etag }));
				res.on("error", reject);
			},
		);
		req.on("error", reject);
		pipeline(createReadStream(params.filePath), req).catch((error: unknown) => {
			req.destroy();
			reject(error);
		});
	});
}

/**
 * Overwrite an existing vault object's bytes in place, keeping its object id.
 * Uses the object's presigned PUT, so no new object is created. The object's
 * stored size and checksum metadata are not refreshed by Case.dev; downloads
 * redirect to the current S3 bytes and are unaffected.
 */
export async function replaceCaseDevVaultObjectContent(
	ctx: ExtensionContext,
	params: CaseDevVaultReplaceParams,
): Promise<{ vaultId: string; objectId: string; sizeBytes: number; replaced: true }> {
	const fileStats = await stat(params.filePath);
	const presigned = await caseDevApiRequest<Record<string, unknown>>(
		ctx,
		"POST",
		`/vault/${encodeURIComponent(params.vaultId)}/objects/${encodeURIComponent(params.objectId)}/presigned-url`,
		{
			body: {
				operation: "PUT",
				contentType: params.contentType,
				// Case.dev rejects sizeBytes < 1; an empty file is sent unsized.
				...(fileStats.size > 0 ? { sizeBytes: fileStats.size } : {}),
			},
			signal: ctx.signal,
		},
	);
	if (typeof presigned.presignedUrl !== "string") {
		throw new Error("Case.dev returned an invalid presigned PUT response.");
	}

	const uploadResponse = await putFileToPresignedUrl({
		url: presigned.presignedUrl,
		filePath: params.filePath,
		sizeBytes: fileStats.size,
		contentType: params.contentType,
		signal: ctx.signal,
	});
	if (!uploadResponse.ok) {
		throw new Error(`S3 replace failed with status ${uploadResponse.status}`);
	}
	return { vaultId: params.vaultId, objectId: params.objectId, sizeBytes: fileStats.size, replaced: true };
}

export async function uploadCaseDevVaultFile(
	ctx: ExtensionContext,
	params: CaseDevVaultUploadParams,
): Promise<unknown> {
	const fileStats = await stat(params.filePath);
	const contentType = params.contentType ?? "application/octet-stream";
	const filename = params.name ?? basename(params.filePath);
	const vaultPath = `/vault/${encodeURIComponent(params.vaultId)}`;
	const upload = await caseDevApiRequest<Record<string, unknown>>(ctx, "POST", `${vaultPath}/upload`, {
		body: {
			filename,
			contentType,
			sizeBytes: fileStats.size,
			auto_index: params.ingest !== false,
			...(params.path ? { path: params.path } : {}),
		},
		signal: ctx.signal,
	});
	const uploadUrl =
		typeof upload.uploadUrl === "string"
			? upload.uploadUrl
			: typeof upload.presignedUrl === "string"
				? upload.presignedUrl
				: typeof upload.url === "string"
					? upload.url
					: undefined;
	const objectId =
		typeof upload.objectId === "string"
			? upload.objectId
			: typeof upload.object_id === "string"
				? upload.object_id
				: typeof upload.id === "string"
					? upload.id
					: undefined;
	if (!uploadUrl || !objectId) {
		throw new Error("Case.dev returned an invalid vault upload response.");
	}

	const uploadResponse = await putFileToPresignedUrl({
		url: uploadUrl,
		filePath: params.filePath,
		sizeBytes: fileStats.size,
		contentType,
		signal: ctx.signal,
	});
	if (!uploadResponse.ok) {
		await caseDevApiRequest(ctx, "POST", `${vaultPath}/upload/${encodeURIComponent(objectId)}/confirm`, {
			body: {
				success: false,
				errorCode: `HTTP_${uploadResponse.status}`,
				errorMessage: `S3 upload failed with status ${uploadResponse.status}`,
			},
			signal: ctx.signal,
		}).catch(() => {});
		throw new Error(`S3 upload failed with status ${uploadResponse.status}`);
	}

	const confirm = await caseDevApiRequest(ctx, "POST", `${vaultPath}/upload/${encodeURIComponent(objectId)}/confirm`, {
		body: {
			success: true,
			sizeBytes: fileStats.size,
			etag: uploadResponse.etag ?? undefined,
		},
		signal: ctx.signal,
	});
	const ingest =
		params.ingest === false || typeof upload.next_step !== "string"
			? undefined
			: await caseDevApiRequest(ctx, "POST", `${vaultPath}/ingest/${encodeURIComponent(objectId)}`, {
					signal: ctx.signal,
				});

	return {
		vaultId: params.vaultId,
		objectId,
		filename,
		upload,
		confirm,
		ingest,
	};
}
