import { ExecutionContext } from '@cloudflare/workers-types'
import { WorkerEntrypoint } from 'cloudflare:workers'
import { AutoRouter, error, IRequest } from 'itty-router'
import OpenAI from 'openai'
import { Environment } from './types'

// ---------------------------------------------------------------------------
// tldraw snapshot types (only the fields we need)
// ---------------------------------------------------------------------------

type TLStoreSnapshot = Record<string, TLRecord>

interface TLRecord {
	id: string
	typeName: string
	type?: string
	props?: Record<string, unknown>
	parentId?: string
}

interface NodeRecord extends TLRecord {
	typeName: 'shape'
	type: 'node'
	props: {
		node: {
			type: string
			userMessage?: string
			assistantMessage?: string
		}
	}
}

interface BindingRecord extends TLRecord {
	typeName: 'binding'
	type: 'connection'
	fromId: string
	toId: string
	props: {
		portId: string
		terminal: 'start' | 'end'
	}
}

// ---------------------------------------------------------------------------
// Request / Response types
// ---------------------------------------------------------------------------

interface SnapshotRequest {
	snapshot: TLStoreSnapshot
	nodeId: string
}

export interface SectionsResponse {
	sections: string[]
}

// ---------------------------------------------------------------------------
// Graph traversal
// ---------------------------------------------------------------------------

function getAncestorMessages(snapshot: TLStoreSnapshot, startingNodeId: string): NodeRecord[] {
    const records = snapshot

    const bindingsByToId = new Map<string, BindingRecord[]>()
    const bindingsByFromId = new Map<string, BindingRecord[]>()

    for (const record of Object.values(records)) {
        if (record.typeName !== 'binding') continue
        const binding = record as BindingRecord

        const byTo = bindingsByToId.get(binding.toId) ?? []
        byTo.push(binding)
        bindingsByToId.set(binding.toId, byTo)

        const byFrom = bindingsByFromId.get(binding.fromId) ?? []
        byFrom.push(binding)
        bindingsByFromId.set(binding.fromId, byFrom)
    }

    const chain: NodeRecord[] = []
    const visited = new Set<string>()

    function collectChain(nodeId: string): void {
        if (visited.has(nodeId)) return
        visited.add(nodeId)

        const node = records[nodeId]
        if (!node || node.typeName !== 'shape' || (node as NodeRecord).type !== 'node') return

        const inputBindings = (bindingsByToId.get(nodeId) ?? []).filter(
            (b) => b.props.terminal === 'end'
        )

        const endBinding = inputBindings[0]
        if (endBinding) {
            const startBinding = (bindingsByFromId.get(endBinding.fromId) ?? []).find(
                (b) => b.props.terminal === 'start'
            )
            if (startBinding) collectChain(startBinding.toId)
        }

        chain.push(node as NodeRecord)
    }

    collectChain(startingNodeId)
    return chain
}

// ---------------------------------------------------------------------------
// Split response into sections on ### headings
// ---------------------------------------------------------------------------

function splitIntoSections(text: string): string[] {
	const parts = text.split(/(?=###\s)/)
	const sections = parts.map((s) => s.trim()).filter((s) => s.length > 0)
	return sections.length > 1 ? sections : [text.trim()]
}

// ---------------------------------------------------------------------------
// Worker
// ---------------------------------------------------------------------------

export default class extends WorkerEntrypoint<Environment> {
	private readonly router = AutoRouter<IRequest, [env: Environment, ctx: ExecutionContext]>({
		catch: (e) => {
			console.error(e)
			return error(e)
		},
	})
		.post('/stream', (request, env) => this.stream(request, env))
		.post('/stream-from-snapshot', (request, env) => this.streamFromSnapshot(request, env))
		.post('/branch-from-snapshot', (request, env) => this.branchFromSnapshot(request, env))

	override fetch(request: IRequest): Promise<Response> {
		return this.router.fetch(request, this.env, this.ctx)
	}

	private getClient(env: Environment): OpenAI {
		return new OpenAI({ apiKey: env.OPENAI_API_KEY })
	}

	private async stream(request: IRequest, env: Environment): Promise<Response> {
		try {
			const messages = (await request.json()) as OpenAI.Chat.ChatCompletionMessageParam[]
			const client = this.getClient(env)

			const stream = await client.chat.completions.create({
				model: 'gpt-4o-mini',
				messages,
				stream: true,
			})

			const { readable, writable } = new TransformStream()
			const writer = writable.getWriter()
			const encoder = new TextEncoder()

			;(async () => {
				try {
					for await (const chunk of stream) {
						const text = chunk.choices[0]?.delta?.content ?? ''
						if (text) await writer.write(encoder.encode(text))
					}
				} finally {
					await writer.close()
				}
			})()

			return new Response(readable, {
				headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-cache' },
			})
		} catch (e) {
			console.error('Stream error:', e)
			return new Response('An internal server error occurred.', { status: 500 })
		}
	}

	private async streamFromSnapshot(request: IRequest, env: Environment): Promise<Response> {
		try {
			const { snapshot, nodeId } = (await request.json()) as SnapshotRequest

			if (!snapshot || !nodeId) {
				return new Response('Missing snapshot or nodeId', { status: 400 })
			}

			const ancestorNodes = getAncestorMessages(snapshot, nodeId)
			console.log('ancestorNodes:', JSON.stringify(ancestorNodes, null, 2))
			const messages: OpenAI.Chat.ChatCompletionMessageParam[] = []

			for (const node of ancestorNodes) {
				const { userMessage, assistantMessage } = node.props.node
				if (assistantMessage && assistantMessage.trim() && node.id !== nodeId) {
					messages.push({ role: 'assistant', content: assistantMessage })
				}
				if (userMessage && userMessage.trim()) {
					messages.push({ role: 'user', content: userMessage })
				}
			}

			if (messages.length === 0) {
				return new Response('No messages found in graph', { status: 400 })
			}

			const client = this.getClient(env)
			const stream = await client.chat.completions.create({
				model: 'gpt-4o-mini',
				messages,
				stream: true,
			})

			const { readable, writable } = new TransformStream()
			const writer = writable.getWriter()
			const encoder = new TextEncoder()

			;(async () => {
				try {
					for await (const chunk of stream) {
						const text = chunk.choices[0]?.delta?.content ?? ''
						if (text) await writer.write(encoder.encode(text))
					}
				} finally {
					await writer.close()
				}
			})()

			return new Response(readable, {
				headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-cache' },
			})
		} catch (e) {
			console.error('streamFromSnapshot error:', e)
			return new Response('An internal server error occurred.', { status: 500 })
		}
	}

	/**
	 * Generates a response and splits it into sections on ### headings.
	 * Returns JSON: { sections: string[] }
	 */
	private async branchFromSnapshot(request: IRequest, env: Environment): Promise<Response> {
		try {
			const { snapshot, nodeId } = (await request.json()) as SnapshotRequest

			if (!snapshot || !nodeId) {
				return new Response('Missing snapshot or nodeId', { status: 400 })
			}

			const ancestorNodes = getAncestorMessages(snapshot, nodeId)
			console.log('ancestorNodes:', JSON.stringify(ancestorNodes, null, 2))

			const messages: OpenAI.Chat.ChatCompletionMessageParam[] = []

			for (let i = 0; i < ancestorNodes.length; i++) {
				const node = ancestorNodes[i]
				const { userMessage, assistantMessage } = node.props.node
				const isCurrentNode = node.id === nodeId
				const isDirectParent = i === ancestorNodes.length - 2

				if (isCurrentNode) continue

				// For the direct parent, include assistantMessage even if it's a branch node
				if (isDirectParent && assistantMessage && assistantMessage.trim()) {
					messages.push({ role: 'assistant', content: assistantMessage })
				}

				if (userMessage && userMessage.trim()) {
					messages.push({ role: 'user', content: userMessage })
				}
			}

			// Add the current node's user message last
			const currentNode = ancestorNodes[ancestorNodes.length - 1]
			const currentUserMessage = currentNode?.props.node.userMessage
			if (currentUserMessage && currentUserMessage.trim()) {
				messages.push({ role: 'user', content: currentUserMessage })
			}

			if (messages.length === 0) {
				return new Response('No messages found in graph', { status: 400 })
			}
			console.log('messages being sent to OpenAI:', JSON.stringify(messages, null, 2))
			messages.unshift({
				role: 'system',
				content:
					'You are a helpful assistant. The user is asking a follow-up question about a specific section of a previous response. Focus ONLY on the content in the assistant message above — do not bring in other topics. Structure your response using ### headings. Use a maximum of 4 sections. Keep each section concise — 2 to 3 sentences. Only use ### headings, no other heading levels.',
			})

			const client = this.getClient(env)
			const result = await client.chat.completions.create({
				model: 'gpt-4o-mini',
				messages,
				stream: false,
			})

			const fullText = result.choices[0]?.message?.content ?? ''
			const sections = splitIntoSections(fullText)

			return new Response(JSON.stringify({ sections } satisfies SectionsResponse), {
				headers: { 'Content-Type': 'application/json' },
			})
		} catch (e) {
			console.error('branchFromSnapshot error:', e)
			return new Response('An internal server error occurred.', { status: 500 })
		}
	}
}