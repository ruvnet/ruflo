import { describe, it, expect } from "vitest";
import superjson from "superjson";
import { toPublicModel } from "../utils/publicModel";

const SECRET = "sk-live-should-never-leak";

const internalModel = {
	id: "org/model",
	name: "org/model",
	displayName: "Model",
	preprompt: "",
	multimodal: false,
	unlisted: false,
	hasInferenceAPI: false,
	isRouter: false,
	supportsTools: true,
	endpoints: [
		{
			type: "openai",
			baseURL: "http://10.0.0.5:8000/v1",
			apiKey: SECRET,
			defaultHeaders: { Authorization: `Bearer ${SECRET}` },
		},
	],
	getEndpoint: async () => undefined,
	providers: [{ provider: "acme", status: "live", supports_tools: true, api_key: SECRET }],
	parameters: { temperature: 0.2, max_tokens: 512, extra_body: { token: SECRET } },
	promptExamples: [{ title: "t", prompt: "p", hidden: SECRET }],
	prepromptUrl: "http://internal/preprompt",
};

describe("toPublicModel", () => {
	it("never serializes credentials, endpoints or unknown passthrough fields", () => {
		const out = toPublicModel(internalModel);
		const wire = superjson.stringify(out);
		expect(wire).not.toContain(SECRET);
		expect(wire).not.toContain("10.0.0.5");
		expect(out).not.toHaveProperty("endpoints");
		expect(out).not.toHaveProperty("getEndpoint");
		expect(out).not.toHaveProperty("prepromptUrl");
		expect(out.providers).toEqual([{ provider: "acme", status: "live", supports_tools: true }]);
		expect(out.parameters).toEqual({ temperature: 0.2, max_tokens: 512 });
	});

	it("keeps the public fields the client uses", () => {
		const out = toPublicModel(internalModel);
		expect(out.id).toBe("org/model");
		expect(out.displayName).toBe("Model");
		expect(out.supportsTools).toBe(true);
		expect(out.promptExamples).toEqual([{ title: "t", prompt: "p" }]);
	});
});
