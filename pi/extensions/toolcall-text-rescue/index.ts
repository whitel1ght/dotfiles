import type { ExtensionAPI } from "@earendil-works/pi-coding-agent"
import { rescueAssistantMessage } from "./rescue.ts"

export default function (pi: ExtensionAPI) {
	pi.on("message_end", (event) => {
		const message = event.message
		if (message.role !== "assistant") return
		const active = new Set(pi.getActiveTools())
		const tools = pi.getAllTools().filter((t) => active.has(t.name))
		const rescued = rescueAssistantMessage(message, tools, () => `atem_${crypto.randomUUID()}`)
		if (!rescued) return
		return { message: rescued as typeof message }
	})
}
