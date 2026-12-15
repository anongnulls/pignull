import { describe, expect, it } from "vitest";
import { parseSkillBlock } from "../src/core/agent-session.ts";

describe("parseSkillBlock", () => {
	const header = '<skill name="review" location="guides/review">\n';

	it("keeps embedded examples and trims only the following user message", () => {
		const content = "  Example\n</skill>\nNext line  ";
		expect(parseSkillBlock(`${header}${content}\n</skill>\n\n  Explain this.\n`)).toEqual({
			name: "review",
			location: "guides/review",
			content,
			userMessage: "Explain this.",
		});
	});

	it("accepts an empty skill and rejects incomplete separators", () => {
		expect(parseSkillBlock(`${header}\n</skill>`)?.content).toBe("");
		expect(parseSkillBlock(`${header}Body\n</skill>\n\n`)).toBeNull();
		expect(parseSkillBlock(`${header}Body`)).toBeNull();
	});
});
