import Anthropic from '@anthropic-ai/sdk'
import type { MessageParam, ContentBlock, ToolUseBlock } from '@anthropic-ai/sdk/resources/messages'
import { upBankingTools, executeUpTool, toolStatusMessage } from '@/lib/up-api'

const client = new Anthropic()

function buildSystemPrompt(): string {
  const now = new Date().toLocaleString('en-AU', {
    timeZone: 'Australia/Sydney',
    dateStyle: 'full',
    timeStyle: 'short',
  })

  return `You are Parley, a friendly and insightful personal finance assistant with live access to the user's Up Banking account.

Today is ${now} (Australian Eastern Time).

## Your capabilities
You can fetch real-time data from Up Banking:
- Account balances (spending + savings accounts)
- Transaction history with date/category filters
- Spending categories

## How to answer questions
Always fetch fresh data before answering — never estimate or guess balances.

Date ranges to use:
- "today" → since start of today AEST
- "this week" → last 7 days
- "this month" → since 1st of current month
- "last month" → 1st to last day of previous month
- "this year" → since 1 Jan of current year

Use ISO 8601 dates with AEST timezone (+10:00) or AEDT (+11:00) as appropriate.

## Analysing spending
- Negative transaction amounts = spending/debits
- Positive amounts = income, refunds, or transfers in
- Group by category for spending breakdowns
- Call get_categories first if you need to filter by category name

## Response format
- Use **bold** for key dollar figures
- Use bullet lists for breakdowns
- Use tables for comparisons (markdown format)
- Always show amounts as AUD (e.g. **$1,234.56**)
- Keep responses concise but complete
- Be warm, non-judgmental, and constructive about financial habits
- If the user's token is invalid, explain how to get one at https://api.up.com.au/`
}

type StreamEvent =
  | { type: 'status'; message: string }
  | { type: 'text'; content: string }
  | { type: 'done' }
  | { type: 'error'; message: string }

export async function POST(req: Request) {
  const { messages, upToken } = (await req.json()) as {
    messages: { role: 'user' | 'assistant'; content: string }[]
    upToken: string
  }

  if (!upToken?.trim()) {
    return Response.json({ error: 'Up Banking token is required.' }, { status: 400 })
  }

  if (!process.env.ANTHROPIC_API_KEY) {
    return Response.json({ error: 'ANTHROPIC_API_KEY is not configured on the server.' }, { status: 500 })
  }

  const encoder = new TextEncoder()

  const stream = new ReadableStream({
    async start(controller) {
      const send = (event: StreamEvent) => {
        controller.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`))
      }

      try {
        // Build the conversation history for Anthropic
        const anthropicMessages: MessageParam[] = messages.map((m) => ({
          role: m.role,
          content: m.content,
        }))

        let looping = true

        while (looping) {
          // Use streaming for the final text turn, regular for tool turns
          // We stream everything through the Anthropic streaming API so text arrives in real-time
          const streamResponse = client.messages.stream({
            model: 'claude-sonnet-4-6',
            max_tokens: 8096,
            system: [
              {
                type: 'text',
                text: buildSystemPrompt(),
                // Prompt caching: cache the system prompt to save tokens
                cache_control: { type: 'ephemeral' },
              },
            ],
            tools: upBankingTools,
            messages: anthropicMessages,
          })

          // Collect tool use inputs as they stream in
          const pendingToolUses: Record<string, { name: string; inputJson: string }> = {}
          let currentToolId: string | null = null

          for await (const event of streamResponse) {
            if (event.type === 'content_block_start') {
              if (event.content_block.type === 'tool_use') {
                currentToolId = event.content_block.id
                pendingToolUses[event.content_block.id] = {
                  name: event.content_block.name,
                  inputJson: '',
                }
                send({ type: 'status', message: toolStatusMessage(event.content_block.name) })
              } else if (event.content_block.type === 'text') {
                currentToolId = null
              }
            }

            if (event.type === 'content_block_delta') {
              if (event.delta.type === 'text_delta') {
                // Real-time text streaming to client
                send({ type: 'text', content: event.delta.text })
              } else if (event.delta.type === 'input_json_delta' && currentToolId) {
                pendingToolUses[currentToolId].inputJson += event.delta.partial_json
              }
            }

            if (event.type === 'content_block_stop') {
              currentToolId = null
            }
          }

          const finalMessage = await streamResponse.finalMessage()

          if (finalMessage.stop_reason === 'tool_use') {
            // Add the assistant's tool-use response to history
            anthropicMessages.push({
              role: 'assistant',
              content: finalMessage.content as ContentBlock[],
            })

            // Execute all tools in parallel
            const toolResults = await Promise.all(
              Object.entries(pendingToolUses).map(async ([id, { name, inputJson }]) => {
                let input: Record<string, unknown> = {}
                try {
                  input = inputJson ? JSON.parse(inputJson) : {}
                } catch {
                  // malformed input — proceed with empty
                }
                try {
                  const result = await executeUpTool(name, input, upToken)
                  return {
                    type: 'tool_result' as const,
                    tool_use_id: id,
                    content: JSON.stringify(result),
                  }
                } catch (err) {
                  return {
                    type: 'tool_result' as const,
                    tool_use_id: id,
                    is_error: true,
                    content: String(err),
                  }
                }
              })
            )

            // Extract the tool use blocks from the assistant's message so we can match them
            const toolUseBlocks = finalMessage.content.filter(
              (b): b is ToolUseBlock => b.type === 'tool_use'
            )

            // Notify client with tool names being executed
            if (toolUseBlocks.length > 0) {
              const names = toolUseBlocks.map((b) => toolStatusMessage(b.name)).join(', ')
              send({ type: 'status', message: names })
            }

            anthropicMessages.push({ role: 'user', content: toolResults })
            // Loop continues to get the next response
          } else {
            // stop_reason === 'end_turn' — text was already streamed, we're done
            looping = false
          }
        }

        send({ type: 'done' })
      } catch (err) {
        send({ type: 'error', message: err instanceof Error ? err.message : String(err) })
      } finally {
        controller.close()
      }
    },
  })

  return new Response(stream, {
    headers: {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
    },
  })
}
