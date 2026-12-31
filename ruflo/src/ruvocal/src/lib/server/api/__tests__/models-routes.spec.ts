import { describe, it, expect, vi } from "vitest";

const SECRET = "sk-route-sentinel-never-leak";

vi.mock("$lib/server/models", () => ({
	models: [
		{
			id: "org/model",
			name: "org/model",
			displayName: "Model",
			preprompt: "",
			multimodal: false,
			unlisted: false,
			hasInferenceAPI: false,
			isRouter: false,
			endpoints: [{ type: "openai", baseURL: "http://10.0.0.5/v1", apiKey: SECRET }],
			providers: [{ provider: "acme", api_key: SECRET }],
			parameters: { temperature: 0.1, secret_header: SECRET },
		},
	],
}));

import { GET as listGET } from "../../../../routes/api/v2/models/+server";
import { GET as nsGET } from "../../../../routes/api/v2/models/[namespace]/+server";
import { GET as nsModelGET } from "../../../../routes/api/v2/models/[namespace]/[model]/+server";

type Ev = Parameters<typeof nsModelGET>[0];
const ev = (params: Record<string, string>) => ({ params }) as unknown as Ev;

describe("model API routes never serialize provider credentials", () => {
	it("GET /api/v2/models", async () => {
		const body = await (await listGET(ev({}))).text();
		expect(body).toContain("org/model");
		expect(body).not.toContain(SECRET);
		expect(body).not.toContain("10.0.0.5");
	});

	it("GET /api/v2/models/:namespace/:model", async () => {
		const body = await (await nsModelGET(ev({ namespace: "org", model: "model" }))).text();
		expect(body).toContain("org/model");
		expect(body).not.toContain(SECRET);
		expect(body).not.toContain("endpoints");
	});

	it("GET /api/v2/models/:namespace (404s for unknown, never leaks)", async () => {
		await expect(nsGET(ev({ namespace: "nope" }))).rejects.toMatchObject({ status: 404 });
	});
});
