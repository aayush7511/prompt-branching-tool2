import { useCallback } from 'react'
import { createShapeId, T, TldrawUiButton, TldrawUiButtonIcon, TldrawUiInput, useEditor } from 'tldraw'
import { createOrUpdateConnectionBinding } from '../../connection/ConnectionBindingUtil'
import { getNextConnectionIndex } from '../../connection/keepConnectionsAtBottom'
import { DEFAULT_NODE_SPACING_PX, NODE_WIDTH_PX } from '../../constants'
import { getNodePorts } from '../nodePorts'
import { NodeShape } from '../NodeShapeUtil'
import { HandleIcon } from '../../components/icons/HandleIcon'
import { SendIcon } from '../../components/icons/SendIcon'
import ReactMarkdown from 'react-markdown'	
import {
	NodeComponentProps,
	NodeDefinition,
	shapeInputPort,
	shapeOutputPort,
	updateNode,
} from './shared'

/**
 * This node is a message from the user.
 */
export type MessageNode = T.TypeOf<typeof MessageNode>
export const MessageNode = T.object({
	type: T.literal('message'),
	userMessage: T.string,
	assistantMessage: T.string,
})

export class MessageNodeDefinition extends NodeDefinition<MessageNode> {
	static type = 'message'
	static validator = MessageNode
	title = 'Message'
	heading = 'Message'
	icon = (<SendIcon />)
	getDefault(): MessageNode {
		return {
			type: 'message',
			userMessage: 'hello',
			assistantMessage: '',
		}
	}
	getBodyWidthPx(_shape: NodeShape, _node: MessageNode): number {
		return NODE_WIDTH_PX
	}
	getBodyHeightPx(_shape: NodeShape, _node: MessageNode): number {
		const assistantMessage = _node.assistantMessage.trim()
		if (assistantMessage === '') return 54
		const size = this.editor.textMeasure.measureText(assistantMessage, {
			fontFamily: 'Inter',
			fontSize: 12,
			fontWeight: '500',
			fontStyle: 'normal',
			maxWidth: NODE_WIDTH_PX,
			lineHeight: 1.3,
			padding: '12px',
		})
		return 54 + size.h * 1.5 + 40
	}
	getPorts(shape: NodeShape, node: MessageNode) {
		return {
			input: shapeInputPort,
			output: {
				...shapeOutputPort,
				y: this.getBodyHeightPx(shape, node),
			},
		}
	}

	Component = MessageNodeComponent
}

function MessageNodeComponent({ node, shape }: NodeComponentProps<MessageNode>) {
	const editor = useEditor()

	const handleSend = useCallback(() => {
		const snapshot = editor.store.serialize() as Record<string, unknown>

		// Show loading state on current node
		updateNode<MessageNode>(editor, shape, (n) => ({
			...n,
			assistantMessage: '...',
		}))

		;(async () => {
			try {
				const response = await fetch('/branch-from-snapshot', {
					method: 'POST',
					headers: { 'Content-Type': 'application/json' },
					body: JSON.stringify({ snapshot, nodeId: shape.id }),
				})

				if (!response.ok) {
					const text = await response.text()
					console.error('Server error:', response.status, text)
					updateNode<MessageNode>(editor, shape, (n) => ({
						...n,
						assistantMessage: `Error: ${response.status} ${text}`,
					}))
					return
				}

				const { sections } = (await response.json()) as { sections: string[] }

				// Clear the loading indicator from the parent node
				updateNode<MessageNode>(editor, shape, (n) => ({
					...n,
					assistantMessage: '',
				}))

				// Get the parent node's bounds so we can position children below it
				const parentBounds = editor.getShapePageBounds(shape.id)
				if (!parentBounds) return

				const n = sections.length
				const totalWidth = n * NODE_WIDTH_PX + (n - 1) * DEFAULT_NODE_SPACING_PX
				const startX = parentBounds.midX - totalWidth / 2
				const y = parentBounds.bottom + DEFAULT_NODE_SPACING_PX * 2

				// Get the output port of the parent node
				const parentPorts = getNodePorts(editor, shape.id)
				const outputPort = Object.values(parentPorts).find((p) => p.terminal === 'start')
				if (!outputPort) return

				// Create one child node per section, all connected from the parent
				for (let i = 0; i < sections.length; i++) {
					const x = startX + i * (NODE_WIDTH_PX + DEFAULT_NODE_SPACING_PX)
					const childId = createShapeId()

					editor.createShape({
						id: childId,
						type: 'node',
						x,
						y,
						props: {
							node: {
								type: 'message',
								userMessage: '',
								assistantMessage: sections[i],
							},
						},
					})

					// Get the input port of the child node
					const childPorts = getNodePorts(editor, childId)
					const inputPort = Object.values(childPorts).find((p) => p.terminal === 'end')
					if (!inputPort) continue

					// Create a connection shape between parent and child
					const connectionId = createShapeId()
					editor.createShape({
						type: 'connection',
						id: connectionId,
						x: parentBounds.midX,
						y: parentBounds.bottom,
						index: getNextConnectionIndex(editor),
						props: { start: { x: 0, y: 0 }, end: { x: 0, y: 0 } },
					})

					// Bind the connection: start → parent output port
					createOrUpdateConnectionBinding(editor, connectionId, shape.id, {
						portId: outputPort.id,
						terminal: 'start',
					})

					// Bind the connection: end → child input port
					createOrUpdateConnectionBinding(editor, connectionId, childId, {
						portId: inputPort.id,
						terminal: 'end',
					})
				}
			} catch (e) {
				console.error(e)
				updateNode<MessageNode>(editor, shape, (n) => ({
					...n,
					assistantMessage: 'Error: failed to reach server.',
				}))
			}
		})()
	}, [editor, shape])

	const handleMessageChange = useCallback(
		(value: string) => {
			updateNode<MessageNode>(editor, shape, (n) => ({
				...n,
				userMessage: value,
			}))
		},
		[editor, shape]
	)

	return (
		<>
			<div
				style={{
					pointerEvents: 'auto',
					display: 'flex',
					flexDirection: 'column',
				}}
			>
				<div style={{ display: 'flex', flexDirection: 'row', alignItems: 'center' }}>
					<div
						style={{
							height: '100%',
							width: 32,
							paddingLeft: 4,
							display: 'flex',
							justifyContent: 'center',
							alignItems: 'center',
							cursor: 'grab',
						}}
					>
						<TldrawUiButtonIcon icon={<HandleIcon />} />
					</div>
					<div
						style={{ padding: '4px 0px 0px 4px', flexGrow: 2 }}
						onPointerDown={editor.markEventAsHandled}
					>
						<div style={{ padding: '0px 12px', borderRadius: 6, border: '1px solid #e2e8f0' }}>
							<TldrawUiInput
								value={node.userMessage}
								onValueChange={handleMessageChange}
								onComplete={handleSend}
							/>
						</div>
					</div>
					<div style={{ display: 'flex', justifyContent: 'flex-end', padding: '0px 0px' }}>
						<TldrawUiButton
							type="primary"
							onClick={handleSend}
							onPointerDown={editor.markEventAsHandled}
						>
							<TldrawUiButtonIcon icon={<SendIcon />} />
						</TldrawUiButton>
					</div>
				</div>
				<div>
					{node.assistantMessage && (
						<div style={{ padding: 4 }}>
							<div
								className="markdown"
								style={{
									padding: 8,
									lineHeight: '1.5',
									fontSize: '12px',
									borderRadius: 6,
									border: '1px solid #e2e8f0',
									fontFamily: 'Inter',
								}}
							>
								<ReactMarkdown>{node.assistantMessage}</ReactMarkdown>
							</div>
						</div>
					)}
				</div>
			</div>
		</>
	)
}