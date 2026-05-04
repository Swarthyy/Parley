import type { Tool } from '@anthropic-ai/sdk/resources/messages'

const UP_BASE = 'https://api.up.com.au/api/v1'

async function upFetch(path: string, token: string, params?: Record<string, string>) {
  const url = new URL(`${UP_BASE}${path}`)
  if (params) Object.entries(params).forEach(([k, v]) => url.searchParams.set(k, v))

  const res = await fetch(url.toString(), {
    headers: { Authorization: `Bearer ${token}` },
  })

  if (!res.ok) {
    const body = await res.text()
    throw new Error(`Up API ${res.status}: ${body}`)
  }

  return res.json()
}

// Fetch all pages of a paginated Up API endpoint
async function upFetchAll(path: string, token: string, params?: Record<string, string>) {
  const results: unknown[] = []
  let url: string | null = `${UP_BASE}${path}`

  const searchParams = new URLSearchParams(params)
  if (params) url = `${url}?${searchParams.toString()}`

  while (url) {
    // eslint-disable-next-line no-await-in-loop
    const response: Response = await fetch(url, {
      headers: { Authorization: `Bearer ${token}` },
    })
    if (!response.ok) {
      const body = await response.text()
      throw new Error(`Up API ${response.status}: ${body}`)
    }
    // eslint-disable-next-line no-await-in-loop
    const json: { data: unknown[]; links: { next?: string | null } } = await response.json()
    results.push(...(json.data ?? []))
    url = json.links?.next ?? null
  }

  return results
}

export const upBankingTools: Tool[] = [
  {
    name: 'ping',
    description: 'Verify the Up Banking API token is valid and the connection works.',
    input_schema: { type: 'object', properties: {}, required: [] },
  },
  {
    name: 'get_accounts',
    description:
      'Get all Up Banking accounts (spending and savings) with their current balances. Always call this first when the user asks about their balance or wants to know their accounts.',
    input_schema: { type: 'object', properties: {}, required: [] },
  },
  {
    name: 'get_transactions',
    description:
      'Get transactions with optional filters. Use date ranges to answer questions like "this week", "this month", "last month". Negative amounts are spending, positive are income/transfers. Fetch up to 100 at a time.',
    input_schema: {
      type: 'object',
      properties: {
        since: {
          type: 'string',
          description: 'Start date in ISO 8601 format e.g. 2024-01-01T00:00:00+10:00',
        },
        until: {
          type: 'string',
          description: 'End date in ISO 8601 format e.g. 2024-01-31T23:59:59+10:00',
        },
        account_id: {
          type: 'string',
          description: 'Filter by a specific account ID (from get_accounts)',
        },
        category: {
          type: 'string',
          description: 'Filter by category ID (from get_categories)',
        },
        page_size: {
          type: 'number',
          description: 'Number of transactions to return (1-100, default 100)',
        },
      },
      required: [],
    },
  },
  {
    name: 'get_categories',
    description: 'Get all spending categories. Use this to find category IDs for filtering transactions.',
    input_schema: { type: 'object', properties: {}, required: [] },
  },
]

type ToolInput = Record<string, unknown>

export async function executeUpTool(name: string, input: ToolInput, token: string): Promise<unknown> {
  switch (name) {
    case 'ping': {
      const data = await upFetch('/util/ping', token)
      return { ok: true, emoji: data.meta?.statusEmoji }
    }

    case 'get_accounts': {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const items = await upFetchAll('/accounts', token, { 'page[size]': '100' }) as any[]
      return items.map((a) => ({
        id: a.id,
        name: a.attributes.displayName,
        type: a.attributes.accountType,
        balance: a.attributes.balance.value,
        balanceFloat: parseFloat(a.attributes.balance.value),
        currency: a.attributes.balance.currencyCode,
      }))
    }

    case 'get_transactions': {
      const params: Record<string, string> = {
        'page[size]': String(input.page_size ?? 100),
      }
      if (input.since) params['filter[since]'] = String(input.since)
      if (input.until) params['filter[until]'] = String(input.until)
      if (input.account_id) params['filter[account]'] = String(input.account_id)
      if (input.category) params['filter[category]'] = String(input.category)

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const items = await upFetchAll('/transactions', token, params) as any[]
      return items.map((t) => ({
        id: t.id,
        description: t.attributes.description,
        amount: t.attributes.amount.value,
        amountFloat: parseFloat(t.attributes.amount.value),
        currency: t.attributes.amount.currencyCode,
        status: t.attributes.status,
        time: t.attributes.createdAt,
        settledAt: t.attributes.settledAt,
        category: t.relationships?.category?.data?.id ?? null,
        parentCategory: t.relationships?.parentCategory?.data?.id ?? null,
        account: t.relationships?.account?.data?.id ?? null,
        message: t.attributes.message ?? null,
      }))
    }

    case 'get_categories': {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const items = await upFetchAll('/categories', token) as any[]
      return items.map((c) => ({
        id: c.id,
        name: c.attributes.name,
        parent: c.relationships?.parent?.data?.id ?? null,
      }))
    }

    default:
      throw new Error(`Unknown tool: ${name}`)
  }
}

export function toolStatusMessage(toolName: string): string {
  const map: Record<string, string> = {
    ping: 'Checking connection...',
    get_accounts: 'Fetching your accounts...',
    get_transactions: 'Loading transactions...',
    get_categories: 'Loading categories...',
  }
  return map[toolName] ?? `Running ${toolName}...`
}
