import type { GETModelsResponse } from "$lib/server/api/types";

export type PublicModel = GETModelsResponse[number];

/**
 * Generation parameters a client may see. Everything else in the passthrough
 * `parameters` object stays server-side.
 */
const PUBLIC_PARAMETER_KEYS = [
	"temperature",
	"truncate",
	"max_tokens",
	"max_new_tokens",
	"max_completion_tokens",
	"stop",
	"top_p",
	"top_k",
	"frequency_penalty",
	"presence_penalty",
	"repetition_penalty",
] as const;

/** Provider fields a client may see (HF router metadata). */
const PUBLIC_PROVIDER_KEYS = [
	"provider",
	"status",
	"context_length",
	"pricing",
	"supports_tools",
	"supports_structured_output",
	"is_model_author",
] as const;

function pick<K extends string>(
	source: unknown,
	keys: readonly K[]
): Partial<Record<K, unknown>> | undefined {
	if (!source || typeof source !== "object") return undefined;
	const out: Partial<Record<K, unknown>> = {};
	for (const key of keys) {
		const value = (source as Record<string, unknown>)[key];
		if (value !== undefined) out[key] = value;
	}
	return out;
}

/**
 * Explicit public-field allowlist for a model. Internal model objects carry
 * `endpoints` (with `apiKey` defaulted from OPENAI_API_KEY / HF_TOKEN and
 * `defaultHeaders`), `getEndpoint`, and passthrough config that must never be
 * serialized to a client. Every API route that returns a model goes through here.
 */
export function toPublicModel(model: Record<string, unknown>): PublicModel {
	const providers = Array.isArray(model.providers)
		? (model.providers
				.map((p) => pick(p, PUBLIC_PROVIDER_KEYS))
				.filter((p) => p && typeof p.provider === "string") as PublicModel["providers"])
		: undefined;

	return {
		id: model.id as string,
		name: model.name as string,
		websiteUrl: model.websiteUrl as string | undefined,
		modelUrl: model.modelUrl as string | undefined,
		datasetName: model.datasetName as string | undefined,
		datasetUrl: model.datasetUrl as string | undefined,
		displayName: model.displayName as string,
		description: model.description as string | undefined,
		logoUrl: model.logoUrl as string | undefined,
		providers,
		promptExamples: Array.isArray(model.promptExamples)
			? model.promptExamples.map((e: { title: string; prompt: string }) => ({
					title: e.title,
					prompt: e.prompt,
				}))
			: undefined,
		parameters: (pick(model.parameters, PUBLIC_PARAMETER_KEYS) ?? {}) as PublicModel["parameters"],
		preprompt: model.preprompt as string | undefined,
		multimodal: Boolean(model.multimodal),
		multimodalAcceptedMimetypes: model.multimodalAcceptedMimetypes as string[] | undefined,
		supportsTools: Boolean(model.supportsTools),
		unlisted: Boolean(model.unlisted),
		hasInferenceAPI: Boolean(model.hasInferenceAPI),
		isRouter: Boolean(model.isRouter),
	};
}
