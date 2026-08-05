import type { Context, Message } from "./cursor/types.js";

function contentCharacters(content: Message["content"]): number {
	if (typeof content === "string") return content.length;
	let characters = 0;
	for (const item of content) {
		if (item.type === "text") characters += item.text.length;
		else if (item.type === "image") characters += item.data.length;
		else if (item.type === "thinking") characters += item.thinking.length;
		else if (item.type === "toolCall") characters += item.name.length + JSON.stringify(item.arguments).length;
	}
	return characters;
}

function messageTokens(message: Message): number {
	return Math.ceil(contentCharacters(message.content) / 4);
}

function overheadTokens(context: Context): number {
	let characters = context.systemPrompt?.reduce((total, prompt) => total + prompt.length, 0) ?? 0;
	for (const tool of context.tools ?? []) {
		characters += tool.name.length + tool.description.length + JSON.stringify(tool.parameters).length;
	}
	return Math.ceil(characters / 4);
}

function isTurnStart(message: Message): boolean {
	return message.role === "user" || message.role === "developer";
}

export function fitCursorHistory(context: Context, maxTokens: number): Context {
	const starts: number[] = [];
	for (let index = 0; index < context.messages.length; index++) {
		if (isTurnStart(context.messages[index])) starts.push(index);
	}
	if (starts.length === 0) return context;

	let firstRetainedTurn = starts.length - 1;
	let usedTokens = overheadTokens(context);
	const newestStart = starts[firstRetainedTurn];
	for (let index = newestStart; index < context.messages.length; index++) {
		usedTokens += messageTokens(context.messages[index]);
	}

	for (let turn = firstRetainedTurn - 1; turn >= 0; turn--) {
		const start = starts[turn];
		const end = starts[turn + 1];
		let turnTokens = 0;
		for (let index = start; index < end; index++) turnTokens += messageTokens(context.messages[index]);
		if (usedTokens + turnTokens > maxTokens) break;
		usedTokens += turnTokens;
		firstRetainedTurn = turn;
	}

	const firstMessage = starts[firstRetainedTurn];
	return firstMessage === 0 ? context : { ...context, messages: context.messages.slice(firstMessage) };
}
